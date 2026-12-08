// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, PRINCIPALS, UNDO_TOOL, invalid, notFound } from '@mados/record-core';
import { bigWholeNumber, defineTool, kept, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import {
  BUSINESS_KIND,
  USE_KIND,
  businessIdOf,
  businessOf,
  businessOut,
  ensureBusiness,
  findBusiness,
  switchUse,
  stateOfBusiness,
  storedBusinessOf,
  usersOf,
  writeBusiness,
  type Business,
  type BusinessState,
  type Users,
} from '../businesses.ts';
import { CountryCode, Id, PageInput, PostalAddress, SendingBusiness } from '../schemas.ts';
import { dbOf, logObject, one, scopeOf, subOf, type Scope } from '../scope.ts';

const SETTINGS = { module: 'conversations', action: 'manage-settings' } as const;
const VIEW = { module: 'conversations', action: 'view' } as const;
const ADDRESS = { lines: ['1 Harbor Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

const Legal = {
  name: z.string().trim().min(1),
  companyNumber: z.string().trim().min(1).optional(),
  taxId: z.string().trim().min(1).optional(),
  country: CountryCode,
  postalAddress: PostalAddress,
};

function noLegalId(): never {
  throw invalid('companyNumber', 'A Sending business needs a company number or a tax id: give one of them.');
}

const PROFILE = 'clients.get';

async function profileAddress(context: ToolContext, subAccountId: string): Promise<PostalAddress | null> {
  const got = await context.tools.call(PROFILE, { id: subAccountId });
  if (!got.ok) return null;
  const address = (got.data as { address?: Record<string, unknown> | null }).address;
  if (!address) return null;
  const read = PostalAddress.safeParse({ ...address, region: address['region'] ?? null, postalCode: address['postalCode'] ?? null });
  return read.success ? read.data : null;
}

async function withProfileAddress(context: ToolContext, b: Business): Promise<Business> {
  if (b.postalAddress !== null) return b;
  const address = await profileAddress(context, b.homeSubAccountId);
  return address === null ? b : { ...b, postalAddress: address, country: b.country ?? address.country };
}

async function users(db: Parameters<typeof usersOf>[0], scope: Scope, id: string): Promise<Users> {
  return (await usersOf(db, scope)).get(id) ?? { subAccountIds: [], trashedSubAccountIds: [] };
}

function same(a: BusinessState, b: BusinessState): boolean {
  return sameValue(stateOfBusiness(a), stateOfBusiness(b));
}

export function businessTools(): AnyTool[] {
  const list = defineTool({
    name: 'sending-businesses.list',
    title: 'Read the Sending businesses',
    description:
      'The Sending business the session’s Sub-account sends under (its own, a draft until it is set up, or one it shares), or at Account scope every one its Sub-accounts send under. One with no postal address of its own (a draft) answers its Sub-account’s Business profile address and country. One of a Sub-account in the trash stays listed until its purge; trashedSubAccountIds names those of its Sub-accounts that are in the trash.',
    input: PageInput,
    output: z.object({ sendingBusinesses: z.array(SendingBusiness), cursor: z.string().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'Reads change nothing.' },
    caps: {},
    spends: false,
    permission: VIEW,
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    includes: [PROFILE],
    examples: [{}, { limit: 20 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context.tenant);
      const using = await usersOf(db, scope);
      const all: { business: Business; subs: Users }[] = [];
      for (const [id, subs] of using) {
        const first = subs.subAccountIds[0];
        if (!first) continue;
        all.push({ business: (await findBusiness(db, scope.accountId, id)) ?? (await businessOf(db, scope.accountId, first)), subs });
      }
      const offset = Number(input.cursor ?? 0) || 0;
      const limit = input.limit ?? 50;
      const page = all.slice(offset, offset + limit);
      const out: ReturnType<typeof businessOut>[] = [];
      for (const b of page) out.push(businessOut(await withProfileAddress(context, b.business), b.subs));
      return { sendingBusinesses: out, cursor: offset + limit < all.length ? String(offset + limit) : null };
    },
  });

  const create = defineTool({
    name: 'sending-businesses.create',
    title: 'Set up the Sending business',
    description:
      'Sets up the session’s Sub-account’s Sending business with its legal details: the legal name, a company number or tax id, the country it is registered in and its postal address. It keeps its id, so consent stays with it. Undo makes it a draft again.',
    input: z.object(Legal),
    output: SendingBusiness,
    scope: 'sub-account',
    tables: ['sending_businesses'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: SETTINGS,
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    examples: [{ name: 'Acme Ltd', companyNumber: 'US-0001', country: 'US', postalAddress: ADDRESS }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = subOf(context.tenant);
      if (input.companyNumber === undefined && input.taxId === undefined) noLegalId();
      const before = await storedBusinessOf(db, place.accountId, place.subAccountId);
      if (before.setUp) {
        throw invalid('name', `This Sub-account's Sending business, ${before.name}, is already set up; change it with sending-businesses.update.`);
      }
      const next: BusinessState = {
        ...stateOfBusiness(before),
        name: input.name,
        setUp: true,
        companyNumber: input.companyNumber ?? null,
        taxId: input.taxId ?? null,
        country: input.country,
        postalAddress: input.postalAddress,
      };
      const version = await writeBusiness(db, place.accountId, before.id, next);
      logObject(context, BUSINESS_KIND, before.id, { value: stateOfBusiness(before), version: before.version }, { value: next, version });
      return businessOut({ ...before, ...next, version }, await users(db, place, before.id));
    },
  });

  const update = defineTool({
    name: 'sending-businesses.update',
    title: 'Change a Sending business',
    description:
      'Changes a Sending business’s legal details. Without an id, the session’s Sub-account’s. Give the version you saw to refuse a newer save. It can be undone.',
    input: z.object({
      id: Id.optional(),
      version: bigWholeNumber().optional(),
      name: Legal.name.optional(),
      companyNumber: z.string().trim().min(1).nullable().optional(),
      taxId: z.string().trim().min(1).nullable().optional(),
      country: CountryCode.optional(),
      postalAddress: PostalAddress.optional(),
    }),
    output: SendingBusiness,
    scope: 'either',
    tables: ['sending_businesses'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: SETTINGS,
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    examples: [{ postalAddress: ADDRESS }, { name: 'Acme Holdings Ltd' }, { country: 'GB' }, { country: 'US' }, { id: EXAMPLE_ID, country: 'GB' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context.tenant);
      let id: string;
      if (input.id !== undefined) {
        id = input.id;
        if (!(await usersOf(db, scope)).has(id)) throw notFound();
      } else {
        if (scope.subAccountId === null) throw invalid('id', 'Name the Sending business to change: at Account scope there is no Sub-account to take it from.');
        id = await businessIdOf(db, scope.accountId, scope.subAccountId);
      }
      await ensureBusiness(db, id);
      const before = await findBusiness(db, scope.accountId, id, true);
      if (!before) throw notFound();
      if (input.version !== undefined && input.version !== before.version) {
        throw invalid('version', `The Sending business changed since version ${input.version} (it is at version ${before.version}); read it again.`);
      }
      const next: BusinessState = {
        ...stateOfBusiness(before),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.companyNumber === undefined ? {} : { companyNumber: input.companyNumber }),
        ...(input.taxId === undefined ? {} : { taxId: input.taxId }),
        ...(input.country === undefined ? {} : { country: input.country }),
        ...(input.postalAddress === undefined ? {} : { postalAddress: input.postalAddress }),
      };
      if (next.setUp && next.companyNumber === null && next.taxId === null) noLegalId();
      if (same(before, next)) return kept(context, businessOut(before, await users(db, scope, id)));
      const version = await writeBusiness(db, scope.accountId, id, next);
      logObject(context, BUSINESS_KIND, id, { value: stateOfBusiness(before), version: before.version }, { value: next, version });
      return businessOut({ ...before, ...next, version }, await users(db, scope, id));
    },
  });

  const share = defineTool({
    name: 'sending-businesses.share',
    title: 'Share a Sending business',
    description:
      'At Account scope: makes a Sub-account send under this Sending business, with its consent and suppression. The Sub-account takes what it kept with the one it sent under along (every opt-out among it), and does again when the share is undone. Only Sub-accounts of the same legal entity share one: the Sub-account’s own Sending business must hold the same company number or tax id. It can be undone.',
    input: z.object({ id: Id, subAccountId: Id }),
    output: SendingBusiness,
    scope: 'account',
    tables: ['sending_business_uses', 'consent_entries'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: SETTINGS,
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context.tenant);
      const using = await usersOf(db, scope);
      if (!using.has(input.id)) throw notFound();
      const sub = await one<{ id: string }>(db, 'SELECT id FROM sub_accounts WHERE id = $1 AND account_id = $2', [input.subAccountId, scope.accountId]);
      if (!sub) throw notFound();
      const target = await findBusiness(db, scope.accountId, input.id);
      const currentId = await businessIdOf(db, scope.accountId, input.subAccountId);
      if (currentId === input.id && target) return kept(context, businessOut(target, await users(db, scope, input.id)));
      const own = await businessOf(db, scope.accountId, input.subAccountId);
      const sameEntity =
        target !== undefined &&
        target.setUp &&
        ((target.companyNumber !== null && target.companyNumber === own.companyNumber) || (target.taxId !== null && target.taxId === own.taxId));
      if (!sameEntity) {
        throw invalid(
          'subAccountId',
          'Sub-accounts share a Sending business only when they are the same legal entity: set up the Sub-account’s own Sending business with the same company number or tax id first.',
        );
      }
      const versionBefore = (await one<{ version: string }>(db, 'SELECT version FROM sending_business_uses WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [input.subAccountId, scope.accountId]))?.version;
      const version = await switchUse(db, scope.accountId, input.subAccountId, input.id);
      logObject(
        context,
        USE_KIND,
        input.subAccountId,
        versionBefore === undefined ? { value: { sendingBusinessId: input.subAccountId }, version: 0 } : { value: { sendingBusinessId: currentId }, version: Number(versionBefore) },
        { value: { sendingBusinessId: input.id }, version },
        input.subAccountId,
      );
      return businessOut(target, await users(db, scope, input.id));
    },
  });

  return [list, create, update, share];
}
