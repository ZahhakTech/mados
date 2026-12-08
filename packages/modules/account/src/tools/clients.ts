// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow, purgeDeletedSubAccounts } from '@mados/db';
import { AI_FEATURES, AI_FEATURES_SWITCHED, aiSwitchKey, type AiFeaturesSwitched } from '@mados/shared';
import { DueEvent } from '@mados/engine';
import { isNamedTimeZone } from '@mados/shared/local-time';
import { EXAMPLE_ID, PRINCIPALS, dbOf, forbidden, invalid, kept, listParam, notFound, one, toCsv } from '@mados/record-core';
import { settingId as copiedSettingId } from '@mados/copying';
import { COPY_OVERRIDE, linkedCopy, overrideCopyEdited, rightInWords, queryBoolean, sameValue, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  BusinessAddress as ClientAddress,
  StoredAddress,
  plainAddress,
  CONTACT,
  Client,
  CountryCode,
  Currency,
  FeatureSwitch,
  Id,
  Instant,
  LockableSetting,
  MODULES,
  Money,
  PageInput,
  accountTool,
  type ClientOut,
  type FeatureSwitch as FeatureSwitchOut,
} from '../shapes.ts';
import {
  BOOKINGS_CHECK,
  BOOKINGS_FREED,
  allClients,
  attentionByClient,
  BILLING_STATES,
  lastStaffSignIns,
  liveSubscriptions,
  mayDo,
  type ClientBilling,
  DAY_MS,
  PURGE_DAYS,
  accountName,
  changeClient,
  clientOut,
  defaultBrand,
  findClients,
  loadClient,
  logClient,
  raiseClientCreated,
  requireAccountScope,
  requireBrand,
  BILLING_ROOM,
  requirePlanRoom,
  requireRoomForSubAccount,
  requireOwner,
  requireNothingPriced,
  MONEY_HELD,
  WALLET_READ,
  same,
  stateOf,
  writeClient,
  NO_CONTACT,
  type ClientContact,
  type ClientRow,
  type ClientState,
} from '../store.ts';
import { RUNNING_SUBSCRIPTION, loadPlan, logPlan, planState, writePlan } from '../plan-store.ts';
import { NO_LIMITS, clientLimits, contactsOf, limitsInForce, planLimits, appliedPlan, seatUse, type LimitParts } from '../limits.ts';

const EXAMPLE = { id: EXAMPLE_ID };

const LOCK_OF: Record<string, z.output<typeof LockableSetting>> = { name: 'name', address: 'address', country: 'address', logoFileId: 'logo', timeZone: 'timeZone', brandId: 'brand' };

export async function featuresOf(db: ClientBase, client: Pick<ClientRow, 'features' | 'clientPlanId'>): Promise<FeatureSwitchOut[]> {
  const plan = client.clientPlanId === null ? null : await one<{ modules: string[] }>(db, 'SELECT modules FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1', [client.clientPlanId]);
  const modules = MODULES.map((module): FeatureSwitchOut => {
    const own = client.features[module];
    if (own?.setBy === 'account') return { module, on: own.on, setBy: own.setBy, subAccountMayChange: false };
    if (plan && plan.modules.length > 0) return { module, on: plan.modules.includes(module), setBy: 'client-plan', subAccountMayChange: false };
    if (own) return { module, on: own.on, setBy: own.setBy, subAccountMayChange: true };
    return { module, on: true, setBy: 'default', subAccountMayChange: true };
  });
  const ai = AI_SWITCHES.map((module): FeatureSwitchOut => {
    const own = client.features[module];
    if (own) return { module, on: own.on, setBy: own.setBy, subAccountMayChange: own.setBy !== 'account' };
    return { module, on: true, setBy: 'default', subAccountMayChange: true };
  });
  return [...modules, ...ai];
}

const AI_SWITCHES: readonly string[] = AI_FEATURES.map(aiSwitchKey);

function planFeatures(modules: readonly string[]): FeatureSwitchOut[] {
  return MODULES.map((module) => ({ module, on: modules.length === 0 || modules.includes(module), setBy: modules.length === 0 ? 'default' : 'client-plan', subAccountMayChange: false }));
}

type ContactInput = { phone?: string | null | undefined; website?: string | null | undefined; email?: string | null | undefined; contactName?: string | null | undefined };

function withContact(before: ClientContact, input: ContactInput): ClientContact {
  return {
    phone: input.phone === undefined ? before.phone : input.phone,
    website: input.website === undefined ? before.website : input.website,
    email: input.email === undefined ? before.email : input.email,
    name: input.contactName === undefined ? before.name : input.contactName,
  };
}

const LIMIT_PARTS = z.object({ own: z.number().int().nullable(), plan: z.number().int().nullable(), inForce: z.number().int().nullable() });
const LimitIn = z.number().int().min(1).max(100_000_000).nullable().optional();

const contactOut = (c: ClientContact) => ({ phone: c.phone, website: c.website, email: c.email, contactName: c.name });

function addressOf(stored: Record<string, unknown> | null): z.output<typeof StoredAddress> | null {
  const read = StoredAddress.safeParse(stored);
  return read.success ? read.data : null;
}

export function checkModules(features: Record<string, boolean>, path: string, target: 'sub-account' | 'client-plan' = 'sub-account'): void {
  const keys = Object.keys(features);
  if (keys.length === 0) throw invalid(path, 'Choose at least one module to switch on or off.');
  for (const key of keys) {
    if (MODULES.includes(key)) continue;
    if (AI_SWITCHES.includes(key)) {
      if (target === 'client-plan') throw invalid(`${path}.${key}`, `AI features are switched for each Sub-account, not on a Client plan; switch ${key} on the Sub-account.`);
      continue;
    }
    throw invalid(`${path}.${key}`, key.startsWith('ai.') ? `There is no AI feature "${key.slice(3)}"; they are ${AI_FEATURES.join(', ')}.` : `There is no module "${key}".`);
  }
}

export function withSwitches(state: ClientState, features: Record<string, boolean>, setBy: 'account' | 'sub-account'): ClientState {
  const next = { ...state.features };
  for (const [module, on] of Object.entries(features)) next[module] = { on, setBy };
  return { ...state, features: next };
}

export function withTags(state: ClientState, add: readonly string[], remove: readonly string[]): ClientState {
  const lower = new Set(remove.map((t) => t.toLowerCase()));
  const tags = state.tags.filter((t) => !lower.has(t.toLowerCase()));
  for (const tag of add) if (!tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  return { ...state, tags };
}

export async function clientsInReach(db: ClientBase, ids: readonly string[]): Promise<Map<string, ClientRow>> {
  const found = await findClients(db, ids);
  for (const id of ids) {
    const c = found.get(id);
    if (!c || c.deletedAt !== null) throw new ToolError({ code: 'not_found', message: `Sub-account ${id} was not found.` });
  }
  return found;
}

const PURGE_BATCH = 5_000;
const PLAN_ASSIGN = 'client-plans.assign';

const SLICE_CLOSE = 'wallet.slices.close';

export const CLIENT_EXPORT_KIND = 'client-export';

export async function clientExportLoggedAs(context: ToolContext, snapshot: unknown): Promise<unknown> {
  const ids = (snapshot as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids)) return snapshot;
  const asked = ids.filter((id): id is string => typeof id === 'string');
  const reached = new Set((await allClients(dbOf(context), 'id', asked)).map((c) => c.id));
  const only = context.visibility.subAccounts;
  const kept = asked.filter((id) => reached.has(id) && (only === undefined || only.includes(id)));
  return { ...(snapshot as object), count: kept.length, ids: kept };
}

const ZONE_READ = 'settings.get';

async function accountZone(context: ToolContext): Promise<string> {
  const read = await context.tools.call(ZONE_READ, { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && isNamedTimeZone(value) ? value : 'UTC';
}

export function clientTools(): AnyTool[] {
  const openBusiness = accountTool({
    name: 'accounts.operating-business.open',
    title: 'Open the agency’s own business',
    owner: true,
    description: 'Use this to open the operating workspace for an empty agency on Free. Its Account Owner can safely reopen the same workspace. Existing client businesses keep their identity.',
    input: z.object({}),
    output: z.object({ subAccountId: Id }),
    tables: ['accounts', 'sub_accounts', 'client_settings'],
    actionClass: 'irreversible',
    undo: { none: 'The agency’s own business stays with its Account.' },
    permission: { module: 'clients', action: 'create' },
    examples: [{}],
    handler: async (_input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      await requireOwner(db, context.tenant, 'open the agency’s own business');
      const row = await one<{ business_id: string | null; made: boolean }>(db, 'SELECT business_id, made FROM account_open_operating_business()');
      if (!row?.business_id) throw invalid('account', 'Only an empty agency on Free can open its operating workspace here.');
      const answer = { subAccountId: row.business_id };
      if (!row.made) return kept(context, answer);
      raiseClientCreated(context, row.business_id);
      return answer;
    },
  });

  const create = accountTool({
    name: 'clients.create',
    calls: ['snapshots.apply', PLAN_ASSIGN],
    title: 'Create a Sub-account',
    description:
      "Creates a Sub-account for a client, in a Brand of the Account (absent: the default Brand), with its time zone (absent: the Account's default, Settings' general.time-zone at Account scope, else UTC), country and currency (absent: the one the Account's sign-up chose, else US dollars; clients.update changes it only while nothing is priced or paid in it), and optionally its address and contact details (phone, website, email, the name to ask for; nobody is invited or emailed). Given a Client plan (clientPlanId) it starts on it as client-plans.assign does and answers the payment request's page (paymentRequestUrl); when the plan cannot be started, nothing is created. It can start from one of the Account's Snapshots (snapshotId) or a starter Snapshot for its kind of business (starterId, from snapshots.starters.list). The Account's Plan limits how many Sub-accounts it may have.",
    input: z.object({
      name: z.string().trim().min(1),
      brandId: Id.optional(),
      timeZone: z.string().optional(),
      country: CountryCode.optional(),
      currency: Currency.optional(),
      address: ClientAddress.optional(),
      phone: CONTACT.phone.optional(),
      website: CONTACT.website.optional(),
      email: CONTACT.email.optional(),
      contactName: CONTACT.contactName.optional(),
      clientPlanId: Id.optional(),
      snapshotId: Id.optional(),
      starterId: z.string().trim().min(1).optional(),
    }),
    output: Client.extend({ paymentRequestUrl: z.url().nullable() }),
    tables: ['sub_accounts', 'client_settings', 'user_reach'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'create' },
    includes: [BILLING_ROOM, ZONE_READ],
    examples: [{ name: 'Dunmore', timeZone: 'Europe/Paris', currency: 'EUR' }],
    handler: async (input, context) => {
      requireAccountScope(context, 'Sub-accounts are created by the Account');
      const db = dbOf(context);
      if (input.timeZone !== undefined && !isNamedTimeZone(input.timeZone)) throw invalid('timeZone', `${input.timeZone} is not a named time zone, such as Europe/London.`);
      const timeZone = input.timeZone ?? (await accountZone(context));
      await requireRoomForSubAccount(context, 'name');
      const brandId = input.brandId ?? (await defaultBrand(db));
      if (input.brandId !== undefined) await requireBrand(context, input.brandId, 'brandId');
      if (input.clientPlanId !== undefined) {
        const plan = await one<{ brand_id: string }>(db, 'SELECT brand_id FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL', [input.clientPlanId]);
        if (!plan || plan.brand_id !== brandId) throw invalid('clientPlanId', "That Client plan is not one of the Brand's.");
      }
      const id = uuidv7();
      const now = new Date(context.now());
      const currency = input.currency ?? (await one<{ currency: string | null }>(db, 'SELECT currency FROM accounts WHERE id = tenancy.account_id()'))?.currency ?? 'USD';
      await db.query('SELECT account_create_sub_account($1, $2, $3, $4, $5, $6)', [id, brandId, input.name, timeZone, input.country ?? null, currency]);
      const state: ClientState = {
        name: input.name,
        brandId,
        timeZone,
        country: input.country ?? null,
        currency,
        address: input.address ?? null,
        contact: withContact(NO_CONTACT, input),
        limits: NO_LIMITS,
        logoFileId: null,
        clientPlanId: input.clientPlanId ?? null,
        tags: [],
        locked: [],
        features: {},
        pausedAt: null,
        deletedAt: null,
      };
      if (input.snapshotId !== undefined && input.starterId !== undefined) throw invalid('starterId', 'Start from one Snapshot: an own Snapshot (snapshotId) or a starter (starterId), not both.');
      const source = input.snapshotId !== undefined ? { field: 'snapshotId', id: input.snapshotId } : input.starterId !== undefined ? { field: 'starterId', starterId: input.starterId } : null;
      if (source) {
        const { field, ...from } = source;
        const applied = await context.tools.call('snapshots.apply', { ...from, subAccountIds: [id] });
        if (!applied.ok) {
          if (applied.error.code === 'approval_required') throw new ToolError(applied.error);
          throw invalid(field, `The Snapshot could not be applied: ${applied.error.message}`);
        }
      }
      if (state.address !== null || !sameValue(state.contact, NO_CONTACT)) {
        await db.query('UPDATE client_settings SET address = $2, contact = $3 WHERE sub_account_id = $1 AND account_id = tenancy.account_id()', [id, state.address === null ? null : JSON.stringify(state.address), JSON.stringify(state.contact)]);
      }
      logClient(context, id, null, { state, version: 1 }, false);
      raiseClientCreated(context, id);
      let paymentRequestUrl: string | null = null;
      if (input.clientPlanId !== undefined) {
        const assigned = await context.tools.call(PLAN_ASSIGN, { subAccountId: id, clientPlanId: input.clientPlanId });
        if (!assigned.ok) {
          if (assigned.error.code === 'approval_required' || assigned.error.code === 'forbidden') throw new ToolError(assigned.error);
          throw invalid('clientPlanId', `The Sub-account could not start on the Client plan, so it was not created: ${assigned.error.message}`);
        }
        paymentRequestUrl = (assigned.data as { paymentRequestUrl: string }).paymentRequestUrl;
      }
      return { id, name: state.name, brandId, timeZone: state.timeZone, country: state.country, currency: state.currency, clientPlanId: state.clientPlanId, tags: [], pausedAt: null, deletedAt: null, createdAt: now.toISOString(), paymentRequestUrl };
    },
  });

  const update = accountTool({
    name: 'clients.update',
    title: "Change a Sub-account's details",
    description:
      "Changes a Sub-account's name, Brand, time zone, country, currency, address, logo or contact details (phone, website, email, contactName; null clears one). Its currency changes only while nothing in it holds an amount (no price, invoice, estimate, order, payment, subscription, payment link, amount-off coupon, gift card, shipping rate or invoice schedule, no late fee or tips of an amount, no Calendar price, deposit or rate, no priced Offer, no Opportunity with a value, trashed ones included) and it has no Sub-account Wallet of its own (a rebilled one has); after that it stays. From the Sub-account's own Settings its Admins change what the Account has not locked; a locked setting is refused, saying the Account manages it.",
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      brandId: Id.optional(),
      timeZone: z.string().optional(),
      country: CountryCode.optional(),
      currency: Currency.optional(),
      address: ClientAddress.optional(),
      logoFileId: Id.nullable().optional(),
      phone: CONTACT.phone.nullable().optional(),
      website: CONTACT.website.nullable().optional(),
      email: CONTACT.email.nullable().optional(),
      contactName: CONTACT.contactName.nullable().optional(),
    }),
    output: Client,
    scope: 'either',
    principals: PRINCIPALS,
    tables: ['sub_accounts', 'client_settings'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'edit' },
    includes: [COPY_OVERRIDE, ...MONEY_HELD, WALLET_READ],
    calls: ['media.files.public-link'],
    examples: [{ id: EXAMPLE_ID, name: 'Acme Dental' }, { id: EXAMPLE_ID, timeZone: 'Europe/Paris' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const inSession = context.tenant.subAccountId !== null;
      if (inSession && context.tenant.subAccountId !== input.id) throw notFound();
      if (input.timeZone !== undefined && !isNamedTimeZone(input.timeZone)) throw invalid('timeZone', `${input.timeZone} is not a named time zone, such as Europe/London.`);
      if (input.brandId !== undefined) {
        if (inSession) throw new ToolError({ code: 'forbidden', message: `${await accountName(db)} manages which Brand this Sub-account is in.` });
        await requireBrand(context, input.brandId, 'brandId');
      }
      const shown = input.currency === undefined ? null : await loadClient(db, input.id);
      if (shown && input.currency !== undefined && input.currency !== shown.currency) await requireNothingPriced(context, input.id, shown.currency, 'currency');
      const before = await loadClient(db, input.id, { lock: true });
      if (inSession) {
        const touched = Object.keys(LOCK_OF).filter((field) => (input as Record<string, unknown>)[field] !== undefined);
        const locked = touched.filter((field) => before.locked.includes(LOCK_OF[field] as z.output<typeof LockableSetting>));
        if (locked.length) throw new ToolError({ code: 'forbidden', message: `${await accountName(db)} manages this Sub-account's ${locked.join(', ')}; ask them to change it.` });
      }
      const zoneCopy = inSession && input.timeZone !== undefined && input.timeZone !== before.timeZone ? await linkedCopy(context, copiedSettingId(input.id, 'general.time-zone')) : null;
      if (zoneCopy && !zoneCopy.mayEdit) throw forbidden('The Account set this time zone as a locked Shared item, so it cannot be changed here.');
      if (input.logoFileId != null && input.logoFileId !== before.logoFileId) {
        const image = await context.tools.call('media.files.public-link', { id: input.logoFileId }, { subAccountId: input.id });
        if (!image.ok) {
          if (image.error.code === 'not_found') throw invalid('logoFileId', "Choose an image from this Sub-account's media library.");
          throw new ToolError(image.error);
        }
      }
      const after = await changeClient(
        context,
        db,
        input.id,
        (c) => ({
          ...stateOf(c),
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.brandId === undefined ? {} : { brandId: input.brandId }),
          ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
          ...(input.country === undefined ? {} : { country: input.country }),
          ...(input.currency === undefined ? {} : { currency: input.currency }),
          ...(input.address === undefined || same(plainAddress(input.address), plainAddress(addressOf(c.address))) ? {} : { address: input.address }),
          ...(input.logoFileId === undefined ? {} : { logoFileId: input.logoFileId }),
          contact: withContact(c.contact, input),
        }),
      );
      if (zoneCopy) await overrideCopyEdited(context, zoneCopy);
      return clientOut(after);
    },
  });

  const get = accountTool({
    name: 'clients.get',
    title: "Read a Sub-account's details",
    description:
      "A Sub-account's name, Brand, time zone, country, currency, address, contact details (phone, website, email, contactName), logo (its file id), Client plan and tags, which of its settings the Account locked, and its User and Contact limits (limits: its own, its Client plan's and the one in force, null meaning none). From the Sub-account's own session, only its own: its Settings read its time zone here, the one every module's dates follow, and its business profile. In Account scope, includeTrash also returns a trashed Sub-account's directory information. Its address, contact, logo, locks and limits stay empty.",
    input: z.object({ id: Id, includeTrash: queryBoolean().optional() }),
    output: Client.extend({
      operatingBusiness: z.literal(true).optional(),
      address: StoredAddress.nullable(),
      phone: z.string().nullable(),
      website: z.string().nullable(),
      email: z.string().nullable(),
      contactName: z.string().nullable(),
      logoFileId: Id.nullable(),
      locked: z.array(LockableSetting),
      limits: z.object({ users: LIMIT_PARTS, contacts: LIMIT_PARTS }),
    }),
    scope: 'either',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (context.tenant.subAccountId !== null && context.tenant.subAccountId !== input.id) throw notFound();
      if (context.visibility.subAccounts && !context.visibility.subAccounts.includes(input.id)) throw notFound();
      const db = dbOf(context);
      const client = await loadClient(db, input.id, { trash: context.tenant.subAccountId === null && input.includeTrash === true });
      if (client.deletedAt !== null) {
        return { ...clientOut(client), address: null, ...contactOut(NO_CONTACT), logoFileId: null, locked: [], limits: limitsInForce(NO_LIMITS, NO_LIMITS) };
      }
      return { ...clientOut(client), ...(client.operatingBusiness ? { operatingBusiness: true as const } : {}), address: addressOf(client.address), ...contactOut(client.contact), logoFileId: client.logoFileId, locked: client.locked, limits: await clientLimits(db, client) };
    },
  });

  const BillingStateIn = z.enum(BILLING_STATES as unknown as [string, ...string[]]);
  const Billing = z.object({
    state: z.enum(['paused', 'past-due', 'awaiting-payment', 'cancelling', 'trialing', 'active', 'none']),
    clientPlanId: Id.nullable(),
    planName: z.string().nullable(),
    nextChargeAt: Instant.nullable(),
    nextCharge: Money.nullable(),
  });
  const SORTS = ['name', 'createdAt', 'lastStaffSignInAt', 'billingState', 'nextChargeAt'] as const;

  const ListFilters = z.object({
    q: z.string().optional(),
    brandId: Id.optional(),
    clientPlanId: Id.optional(),
    tag: z.string().optional(),
    paused: queryBoolean().optional(),
    trash: queryBoolean().optional(),
    billingState: listParam(BillingStateIn).optional(),
    signedInSince: Instant.optional(),
    notSignedInSince: Instant.optional().describe('Keeps those whose staff have not signed in since then, ones never signed in included.'),
    sort: z.enum(SORTS).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
  });

  async function matchingClients(input: z.output<typeof ListFilters>, context: ToolContext) {
    const db = dbOf(context);
    if (input.clientPlanId !== undefined && !(await one(db, 'SELECT 1 FROM client_plans WHERE account_id = tenancy.account_id() AND id = $1 AND deleted_at IS NULL', [input.clientPlanId]))) {
      throw invalid('clientPlanId', `There is no Client plan ${input.clientPlanId}.`);
    }
    const seesBilling = context.mayDo ? await context.mayDo('client-plans', 'view') : await mayDo(context, db, 'client-plans', 'view');
    if (!seesBilling && (input.billingState !== undefined || input.sort === 'billingState' || input.sort === 'nextChargeAt')) {
      throw forbidden(`Your Role does not allow you to ${rightInWords('client-plans', 'view')}, which billing needs.`);
    }
    const only = context.visibility.subAccounts;
    const all = (await allClients(db, 'name')).filter((c) => only === undefined || only.includes(c.id));
    const signIns = await lastStaffSignIns(db);
    const subscriptions = seesBilling ? await liveSubscriptions(db) : null;
    const billingOf = (c: (typeof all)[number]): ClientBilling | null => {
      if (subscriptions === null) return null;
      const sub = subscriptions.get(c.id);
      const state = sub === undefined ? 'none' : c.pausedAt !== null ? 'paused' : sub.status;
      return { state, clientPlanId: sub?.clientPlanId ?? null, planName: sub?.planName ?? null, nextChargeAt: sub?.nextChargeAt ?? null, nextCharge: sub?.nextCharge ?? null };
    };
    const q = input.q?.trim().toLowerCase();
    const tag = input.tag?.trim().toLowerCase();
    const states = input.billingState === undefined ? null : new Set(input.billingState);
    const since = input.signedInSince === undefined ? null : Date.parse(input.signedInSince);
    const notSince = input.notSignedInSince === undefined ? null : Date.parse(input.notSignedInSince);
    const matching = all
      .map((c) => ({ c, signedIn: signIns.get(c.id) ?? null, billing: billingOf(c) }))
      .filter(
        ({ c, signedIn, billing }) =>
          (input.trash ? c.deletedAt !== null : c.deletedAt === null) &&
          (q === undefined || q === '' || c.name.toLowerCase().includes(q)) &&
          (input.brandId === undefined || c.brandId === input.brandId) &&
          (input.clientPlanId === undefined || c.clientPlanId === input.clientPlanId) &&
          (tag === undefined || c.tags.some((t) => t.toLowerCase() === tag)) &&
          (input.paused === undefined || (c.pausedAt !== null) === input.paused) &&
          (states === null || (billing !== null && states.has(billing.state))) &&
          (since === null || (signedIn !== null && Date.parse(signedIn) >= since)) &&
          (notSince === null || signedIn === null || Date.parse(signedIn) < notSince),
      );
    if (input.sort !== undefined && input.sort !== 'name') {
      const key = (row: (typeof matching)[number]): number | null => {
        switch (input.sort) {
          case 'createdAt':
            return row.c.createdAt.getTime();
          case 'lastStaffSignInAt':
            return row.signedIn === null ? null : Date.parse(row.signedIn);
          case 'billingState':
            return row.billing === null ? null : BILLING_STATES.indexOf(row.billing.state);
          default:
            return row.billing?.nextChargeAt ? Date.parse(row.billing.nextChargeAt) : null;
        }
      };
      const sign = input.direction === 'desc' ? -1 : 1;
      matching.sort((a, b) => {
        const x = key(a);
        const y = key(b);
        if (x === y) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        return (x - y) * sign;
      });
    } else if (input.direction === 'desc') matching.reverse();
    return matching;
  }

  const trashNames = accountTool({
    name: 'clients.trash.names',
    title: 'List names of Sub-accounts in the trash',
    description: 'Use this to identify historical Sub-accounts in the trash by their current name and id, for example in Wallet usage. It lists only those you can reach.',
    input: z.object({}),
    output: z.object({ clients: z.array(z.object({ id: Id, name: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const result = await dbOf(context).query<{ id: string; name: string }>(
        `SELECT s.id, s.name FROM client_settings c JOIN sub_accounts s ON (s.account_id, s.id) = (c.account_id, c.sub_account_id)
          WHERE c.account_id = (SELECT tenancy.account_id()) AND c.deleted_at IS NOT NULL
            AND ($1::uuid[] IS NULL OR s.id = ANY($1::uuid[])) ORDER BY lower(s.name), s.id`,
        [context.visibility.subAccounts ?? null],
      );
      return { clients: result.rows };
    },
  });

  const list = accountTool({
    name: 'clients.list',
    title: 'List Sub-accounts',
    mcp: { core: true },
    listsPlaces: true,
    description:
      "Use this to list the Sub-accounts you can reach, searchable by name (q) and filtered by Brand, Client plan, tag or paused, with each one's id, contact phone and email, and Needs attention count. Their ids or names are what sub_account takes.",
    input: PageInput.extend(ListFilters.shape),
    output: z.object({
      clients: z.array(Client.extend({ operatingBusiness: z.literal(true).optional(), needsAttention: z.number().int(), lastStaffSignInAt: Instant.nullable(), billing: Billing.nullable(), phone: z.string().nullable(), email: z.string().nullable() })),
      cursor: z.string().nullable(),
      count: z.number().int(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'clients', action: 'view' },
    examples: [{}, { q: 'Acme' }, { trash: true }, { billingState: ['past-due', 'paused'], sort: 'lastStaffSignInAt', direction: 'asc' }],
    handler: async (input, context) => {
      const matching = await matchingClients(input, context);
      const offset = Math.max(0, Number.parseInt(input.cursor ?? '0', 10) || 0);
      const limit = input.limit ?? 50;
      const page = matching.slice(offset, offset + limit);
      const attention = page.length > 0 ? await attentionByClient(context) : new Map<string, number>();
      return {
        clients: page.map(({ c, signedIn, billing }) => ({ ...clientOut(c), ...(c.operatingBusiness ? { operatingBusiness: true as const } : {}), needsAttention: attention.get(c.id) ?? 0, lastStaffSignInAt: signedIn, billing, phone: c.contact.phone, email: c.contact.email })),
        cursor: offset + limit < matching.length ? String(offset + limit) : null,
        count: matching.length,
      };
    },
  });

  const exportList = accountTool({
    name: 'clients.export',
    title: 'Export Sub-accounts',
    description:
      "Exports the Sub-accounts you can reach as a CSV, with clients.list's filters and sort (every match, not one page): name, status, billing state, Client plan, tags, contact name, email, phone, website, created and last staff sign-in. Billing state and Client plan stay empty to a caller who may not view Client plans. It is a bulk export, so an internal agent waits for a person's approval.",
    input: ListFilters,
    output: z.object({ fileName: z.string(), csv: z.string(), count: z.number().int() }),
    tables: ['client_settings'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; it cannot be taken back.' },
    sensitive: { kind: 'bulk-export' },
    permission: { module: 'clients', action: 'export' },
    examples: [{}, { paused: false, tag: 'dental' }, { trash: true }],
    handler: async (input, context) => {
      const matching = await matchingClients(input, context);
      const status = (c: ClientRow) => (c.deletedAt !== null ? 'trash' : c.pausedAt !== null ? 'paused' : 'active');
      const csv = toCsv([
        ['Name', 'Status', 'Billing state', 'Client plan', 'Tags', 'Contact name', 'Email', 'Phone', 'Website', 'Created', 'Last staff sign-in'],
        ...matching.map(({ c, signedIn, billing }) => [
          c.name,
          status(c),
          billing?.state ?? '',
          billing?.planName ?? '',
          c.tags,
          c.contact.name ?? '',
          c.contact.email ?? '',
          c.contact.phone ?? '',
          c.contact.website ?? '',
          c.createdAt.toISOString(),
          signedIn ?? '',
        ]),
      ]);
      context.activity.change({ recordKind: CLIENT_EXPORT_KIND, recordId: uuidv7(), before: null, after: { count: matching.length, ids: matching.map(({ c }) => c.id) }, versionBefore: null, versionAfter: 1 });
      return { fileName: `sub-accounts-${new Date(context.now()).toISOString().slice(0, 10)}.csv`, csv, count: matching.length };
    },
  });


  const lock = accountTool({
    name: 'clients.settings.lock',
    title: "Lock a Sub-account's settings",
    description: "Locks (or unlocks) settings of a Sub-account so its own Admins cannot change them: name, address, logo, time zone and Brand. Account staff still can.",
    input: z.object({ id: Id, settings: z.array(LockableSetting).min(1), locked: z.boolean() }),
    output: z.object({ id: Id, locked: z.array(LockableSetting) }),
    tables: ['client_settings'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, settings: ['name'], locked: true }],
    handler: async (input, context) => {
      const after = await changeClient(
        context,
        dbOf(context),
        input.id,
        (c) => {
          const set = new Set(c.locked);
          for (const s of input.settings) {
            if (input.locked) set.add(s);
            else set.delete(s);
          }
          return { ...stateOf(c), locked: [...set].sort() };
        },
      );
      return { id: input.id, locked: after.locked };
    },
  });

  const tagTool = (name: 'clients.tags.add' | 'clients.tags.remove') =>
    accountTool({
      name,
      title: name === 'clients.tags.add' ? 'Tag Sub-accounts' : 'Untag Sub-accounts',
      description: name === 'clients.tags.add' ? 'Adds tags to Sub-accounts, to find and filter them in the client list.' : 'Takes tags off Sub-accounts.',
      input: z.object({ ids: z.array(Id).min(1), tags: z.array(z.string().trim().min(1)).min(1) }),
      output: z.object({ clients: z.array(Client) }),
      tables: ['client_settings'],
      actionClass: 'reversible',
      permission: { module: 'clients', action: 'edit' },
      examples: [{ ids: [EXAMPLE_ID], tags: ['dental'] }],
      handler: async (input, context) => {
        const db = dbOf(context);
        await clientsInReach(db, input.ids);
        const out: ClientOut[] = [];
        for (const id of [...new Set(input.ids)]) {
          const before = await loadClient(db, id, { lock: true });
          const next = name === 'clients.tags.add' ? withTags(stateOf(before), input.tags, []) : withTags(stateOf(before), [], input.tags);
          if (same(stateOf(before), next)) {
            out.push(clientOut(before));
            continue;
          }
          const version = await writeClient(db, id, next);
          logClient(context, id, { state: stateOf(before), version: before.version }, { state: next, version });
          out.push(clientOut({ ...before, ...next, version }));
        }
        if (!context.activity.recorded) return kept(context, { clients: out });
        return { clients: out };
      },
    });

  const features = accountTool({
    name: 'clients.features.set',
    title: 'Switch modules for a Sub-account',
    description:
      "Switches modules on or off for a Sub-account or a Client plan, by the key the menu names them (contacts, conversations, opportunities, calendars, projects, payments and so on), and a Sub-account's AI features by `ai.<feature>` (ai.drafting, ai.routines and so on). A switch on a Sub-account wins over its Client plan's. From a Sub-account session its own Admins change only what the Account left to them. The output lists every module's switch for the target.",
    input: z.object({ target: z.union([z.object({ subAccountId: Id }), z.object({ clientPlanId: Id })]), features: z.record(z.string(), z.boolean()) }),
    output: z.object({ features: z.array(FeatureSwitch) }),
    scope: 'either',
    principals: PRINCIPALS,
    tables: ['client_settings', 'client_plans'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'edit' },
    examples: [{ target: { subAccountId: EXAMPLE_ID }, features: { opportunities: false } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      checkModules(input.features, 'features', 'clientPlanId' in input.target ? 'client-plan' : 'sub-account');
      if ('clientPlanId' in input.target) {
        requireAccountScope(context, "A Client plan's modules are managed by the Account");
        const plan = await loadPlan(db, input.target.clientPlanId, true);
        const start = plan.modules.length ? plan.modules : [...MODULES];
        const modules = MODULES.filter((m) => (input.features[m] === undefined ? start.includes(m) : input.features[m]));
        if (same([...start].sort(), [...modules].sort())) return kept(context, { features: planFeatures(modules) });
        const next = { ...planState(plan), modules };
        const version = await writePlan(db, plan.id, next);
        logPlan(context, plan.id, { state: planState(plan), version: plan.version }, { state: next, version });
        return { features: planFeatures(modules) };
      }
      const id = input.target.subAccountId;
      const inSession = context.tenant.subAccountId !== null;
      if (inSession && context.tenant.subAccountId !== id) throw notFound();
      const before = await loadClient(db, id, { lock: true });
      if (inSession) {
        const current = await featuresOf(db, before);
        const managed = Object.keys(input.features).filter((m) => current.find((f) => f.module === m)?.subAccountMayChange === false);
        if (managed.length) throw new ToolError({ code: 'forbidden', message: `${await accountName(db)} manages ${managed.join(', ')} for this Sub-account; ask them to change it.` });
      }
      const after = await changeClient(context, db, id, (c) => withSwitches(stateOf(c), input.features, inSession ? 'sub-account' : 'account'));
      const switches: AiFeaturesSwitched['switches'] = AI_FEATURES.flatMap((feature) => {
        const was = before.features[aiSwitchKey(feature)];
        const now = after.features[aiSwitchKey(feature)];
        return now !== undefined && (was?.on !== now.on || was.setBy !== now.setBy) ? [{ feature, on: now.on, setBy: now.setBy }] : [];
      });
      if (switches.length > 0) {
        const data: AiFeaturesSwitched = { subAccountId: id, switches };
        context.activity.event({ type: AI_FEATURES_SWITCHED, schemaVersion: 1, subAccountId: id, data: { ...data } });
      }
      return { features: await featuresOf(db, after) };
    },
  });

  const limitsSet = accountTool({
    name: 'clients.limits.set',
    forAgencies: true,
    title: "Set a Sub-account's User and Contact limits",
    description:
      "Sets a Sub-account's own User limit and Contact limit, each a whole number from 1. Its own limit wins over its Client plan's, higher or lower, and holds with no plan too; null removes it, so the Sub-account follows its Client plan again (or has no limit). A field left out stays as it is. A limit below what it holds now is set all the same: its Users and Contacts stay and new ones are refused, and the output says so (overLimit, message). Users count with the invitations still waiting. Undo puts the limits back.",
    input: z.object({ id: Id, users: LimitIn, contacts: LimitIn }),
    output: z.object({
      id: Id,
      limits: z.object({ users: LIMIT_PARTS, contacts: LIMIT_PARTS }),
      used: z.object({ users: z.number().int(), invitations: z.number().int(), contacts: z.number().int() }),
      overLimit: z.array(z.enum(['users', 'contacts'])),
      message: z.string().nullable(),
    }),
    principals: PRINCIPALS,
    tables: ['client_settings'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, users: 5 }, { id: EXAMPLE_ID, contacts: 10_000, users: null }],
    handler: async (input, context) => {
      requireAccountScope(context, "A Sub-account's limits are set by the Account");
      if (input.users === undefined && input.contacts === undefined) throw invalid('users', 'Give a User limit (users), a Contact limit (contacts) or both; null removes one.');
      const db = dbOf(context);
      const after = await changeClient(context, db, input.id, (c) => ({
        ...stateOf(c),
        limits: { users: input.users === undefined ? c.limits.users : input.users, contacts: input.contacts === undefined ? c.limits.contacts : input.contacts },
      }));
      const limits = limitsInForce(after.limits, planLimits(await appliedPlan(db, after.id)));
      const seats = await seatUse(db, after.id);
      const contacts = await contactsOf(db, after.id);
      const held = { users: seats.users + seats.waiting, contacts };
      const over = (['users', 'contacts'] as const).filter((kind) => {
        const limit: LimitParts = limits[kind];
        return limit.inForce !== null && held[kind] > limit.inForce;
      });
      const words = over.map((kind) =>
        kind === 'users'
          ? `${after.name} has ${held.users.toLocaleString('en')} Users and waiting invitations, more than its limit of ${(limits.users.inForce ?? 0).toLocaleString('en')}`
          : `${after.name} has ${held.contacts.toLocaleString('en')} Contacts, more than its limit of ${(limits.contacts.inForce ?? 0).toLocaleString('en')}`,
      );
      return {
        id: after.id,
        limits,
        used: { users: seats.users, invitations: seats.waiting, contacts },
        overLimit: over,
        message: words.length === 0 ? null : `${words.join('; ')}. The ones it has stay; new ones are refused until it is under the limit.`,
      };
    },
  });

  const pause = accountTool({
    name: 'clients.pause',
    title: 'Pause a Sub-account',
    description: "Pauses a Sub-account: its own staff are signed out and its sends stop, while Account staff can still open it. Nothing is deleted. clients.resume starts it again.",
    input: z.object({ id: Id }),
    output: Client,
    tables: ['client_settings'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'edit' },
    examples: [EXAMPLE],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await loadClient(db, input.id, { lock: true });
      if (before.pausedAt !== null) return kept(context, clientOut(before));
      return clientOut(await changeClient(context, db, input.id, (c) => ({ ...stateOf(c), pausedAt: new Date(context.now()).toISOString() })));
    },
  });

  const resume = accountTool({
    name: 'clients.resume',
    title: 'Resume a paused Sub-account',
    description: "Starts a paused Sub-account again: its staff can sign in and its sends run. Refused when the Account's Plan has no room for one more open Sub-account.",
    input: z.object({ id: Id }),
    output: Client,
    tables: ['client_settings'],
    includes: [BILLING_ROOM],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'edit' },
    examples: [EXAMPLE],
    handler: async (input, context) => {
      const db = dbOf(context);
      const closed = await one(db, 'SELECT 1 FROM accounts WHERE id = tenancy.account_id() AND closed_at IS NOT NULL');
      if (closed) throw invalid('id', 'The Account is closed; reopen it before resuming its Sub-accounts.');
      const before = await loadClient(db, input.id, { lock: true });
      if (before.pausedAt === null) return kept(context, clientOut(before));
      await requirePlanRoom(context, 'id');
      return clientOut(await changeClient(context, db, input.id, (c) => ({ ...stateOf(c), pausedAt: null })));
    },
  });

  const remove = accountTool({
    name: 'clients.delete',
    title: 'Delete a Sub-account to the trash',
    description: `Moves a Sub-account to the Account's trash and pauses it; it is purged ${PURGE_DAYS} days later unless restored. confirmName must be its name. A Sub-account with an active Client plan subscription is refused until it is cancelled.`,
    input: z.object({ id: Id, confirmName: z.string() }),
    output: Client.extend({ purgeAt: Instant.nullable() }),
    tables: ['client_settings'],
    actionClass: 'reversible',
    sensitive: { kind: 'bulk-delete' },
    permission: { module: 'clients', action: 'delete' },
    includes: [BOOKINGS_FREED],
    nestedAuthority: true,
    examples: [{ id: EXAMPLE_ID, confirmName: 'Cedar' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await loadClient(db, input.id, { lock: true, trash: true });
      if (before.deletedAt !== null) return kept(context, { ...clientOut(before), purgeAt: new Date(Date.parse(before.deletedAt) + PURGE_DAYS * DAY_MS).toISOString() });
      if (input.confirmName.trim() !== before.name) throw invalid('confirmName', `Type the Sub-account's name, ${before.name}, to delete it.`);
      const paying = await one(
        db,
        'SELECT 1 FROM plan_subscriptions WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND status = ANY ($2::text[])',
        [input.id, RUNNING_SUBSCRIPTION],
      );
      if (paying) throw invalid('id', `${before.name} has an active Client plan subscription; cancel the subscription first.`);
      await context.tools.call(BOOKINGS_FREED, {}, { subAccountId: input.id, key: 'bookings-freed' });
      const now = (await databaseNow(db)).toISOString();
      const after = await changeClient(context, db, input.id, (c) => ({ ...stateOf(c), deletedAt: now, pausedAt: c.pausedAt ?? now }), { trash: true });
      return { ...clientOut(after), purgeAt: new Date(Date.parse(now) + PURGE_DAYS * DAY_MS).toISOString() };
    },
  });

  const restore = accountTool({
    name: 'clients.restore',
    title: 'Restore a Sub-account from the trash',
    description:
      "Brings a trashed Sub-account back whole, still paused; resume it to start it again. Its appointments hold their Users' time again: where one now overlaps an appointment another Sub-account made meanwhile, the restore still goes through and the Sub-account gets one Needs attention item naming each such appointment.",
    input: z.object({ id: Id }),
    output: Client,
    tables: ['client_settings'],
    actionClass: 'reversible',
    permission: { module: 'clients', action: 'delete' },
    includes: [BOOKINGS_CHECK],
    nestedAuthority: true,
    examples: [EXAMPLE],
    handler: async (input, context) => {
      const db = dbOf(context);
      const before = await loadClient(db, input.id, { lock: true, trash: true });
      if (before.deletedAt === null) return kept(context, clientOut(before));
      if (Date.parse(before.deletedAt) + PURGE_DAYS * DAY_MS < (await databaseNow(db)).getTime()) throw notFound();
      const restored = await changeClient(context, db, input.id, (c) => ({ ...stateOf(c), deletedAt: null, pausedAt: c.pausedAt ?? new Date(context.now()).toISOString() }), { trash: true });
      await context.tools.call(BOOKINGS_CHECK, { restored: true }, { subAccountId: input.id, key: 'bookings-check' });
      return clientOut(restored);
    },
  });

  const purge = accountTool({
    name: 'clients.trash.purge',
    title: "Purge the Account's trashed Sub-accounts",
    description: `For the platform's timers only: the Sub-accounts ${PURGE_DAYS} days or more in this Account's trash, by the database's clock, are purged for good with all their data in every module, ${PURGE_BATCH} rows a run; only the financial records and opt-outs the law requires stay. Nothing purged can be restored.`,
    input: DueEvent,
    output: z.object({ purged: z.number().int().nonnegative() }),
    tables: ['sub_accounts', 'client_settings'],
    actionClass: 'irreversible',
    principals: ['system'],
    purges: true,
    permission: { module: 'clients', action: 'delete' },
    includes: [SLICE_CLOSE],
    examples: [{ eventId: EXAMPLE_ID, type: 'clients.trash-purge', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-01-04T09:00:00.000Z' }],
    handler: async (_input, context) => {
      const closed = await context.tools.call(SLICE_CLOSE, { inTrashDays: PURGE_DAYS });
      if (!closed.ok && closed.error.code !== 'unknown_tool') throw new ToolError(closed.error);
      const purged = await purgeDeletedSubAccounts(dbOf(context), PURGE_BATCH);
      if (purged === 0) return kept(context, { purged: 0 });
      context.activity.event({ type: 'clients.trash.purged', schemaVersion: 1, data: { rows: purged } });
      return { purged };
    },
  });

  return [openBusiness, create, update, get, list, trashNames, exportList, lock, tagTool('clients.tags.add'), tagTool('clients.tags.remove'), features, limitsSet, pause, resume, remove, restore, purge];
}

export { planFeatures };
