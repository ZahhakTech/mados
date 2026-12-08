// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomInt } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, findRecords, invalid, kept, lockKey, notFound, one, placeOf, recordTool, tagsByIds, unseenIds, visibleRecord, type Place } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { firstNames, linksOf, totalsOf, type Deps } from '../deps.ts';
import { Affiliate, AffiliateStatus } from '../schemas.ts';
import {
  AFFILIATE_KIND,
  MODULE,
  REF_TOKEN_KIND,
  addAffiliate,
  affiliateStateOf,
  changeAffiliate,
  listAffiliates,
  loadAffiliate,
  loadProgram,
  newToken,
  takeReferenced,
  wouldLoop,
  type AffiliateRow,
  type AffiliateState,
} from '../store.ts';

const Coupon = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'A coupon code is letters, digits, dashes and underscores.');
const Email = z.string().trim().email().max(320);

async function couponTaken(db: ClientBase, place: Place, code: string, except: string | null): Promise<boolean> {
  await lockKey(db, 'affiliates.coupon', place.subAccountId, code.toLowerCase());
  const row = await one<{ id: string }>(
    db,
    "SELECT id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND lower(coupon) = lower($3) AND status <> 'removed' AND deleted_at IS NULL AND ($4::uuid IS NULL OR id <> $4) LIMIT 1",
    [place.subAccountId, place.accountId, code, except],
  );
  return row !== undefined;
}

async function freeCoupon(db: ClientBase, place: Place, firstName: string | null): Promise<string> {
  const stem = (firstName ?? '').normalize('NFKD').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 8) || 'REF';
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = `${stem}${randomInt(1000, 10_000)}`;
    if (!(await couponTaken(db, place, code, null))) return code;
  }
  for (;;) {
    const code = `${stem}${newToken().replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase()}`;
    if (!(await couponTaken(db, place, code, null))) return code;
  }
}

async function refuseNonAffiliate(db: ClientBase, place: Place, id: string): Promise<void> {
  if ((await findRecords(db, place, [id])).get(id)?.kind !== AFFILIATE_KIND) throw invalid('parentAffiliateId', 'No such affiliate.');
}

async function checkParent(db: ClientBase, place: Place, child: { id: string; programId: string }, parentId: string): Promise<void> {
  await lockKey(db, 'affiliates.chain', place.subAccountId, child.programId);
  if (parentId === child.id) throw invalid('parentAffiliateId', 'An affiliate cannot recruit themselves: the chain would loop.');
  const parent = await loadAffiliate(db, place, parentId);
  if (!parent || parent.deleted_at !== null) throw invalid('parentAffiliateId', 'No such affiliate.');
  if (parent.program_id !== child.programId) throw invalid('parentAffiliateId', 'The recruiter must be an affiliate of the same program.');
  if (await wouldLoop(db, place, child.id, parentId)) throw invalid('parentAffiliateId', 'That recruiter is below this affiliate already: the chain would loop.');
}

export async function affiliatesOut(context: ToolContext, deps: Deps, found: readonly AffiliateRow[]): Promise<z.input<typeof Affiliate>[]> {
  if (found.length === 0) return [];
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const contacts = [...new Set(found.map((a) => a.contact_id))];
  const hidden = await unseenIds(context, place, contacts);
  const names = await firstNames(db, place, contacts.filter((id) => !hidden.has(id)));
  const totals = await totalsOf(db, place, found.map((a) => a.id));
  const records = await findRecords(db, place, found.map((a) => a.id));
  const tags = new Map((await tagsByIds(db, place, [...new Set([...records.values()].flatMap((r) => r.tagIds))])).filter((t) => t.deletedAt === null).map((t) => [t.id, t.name]));
  const out: z.input<typeof Affiliate>[] = [];
  for (const a of found) {
    const links = await linksOf(deps, place, a);
    const t = totals.get(a.id);
    const currency = t?.currency ?? 'USD';
    out.push({
      id: a.id,
      programId: a.program_id,
      contactId: a.contact_id,
      firstName: names.get(a.contact_id) ?? null,
      status: a.status,
      referralUrl: links.referralUrl,
      recruitUrl: links.recruitUrl,
      coupon: a.coupon,
      parentAffiliateId: a.parent_affiliate_id,
      payoutEmail: a.payout_email,
      ownerId: records.get(a.id)?.ownerId ?? null,
      tags: (records.get(a.id)?.tagIds ?? []).flatMap((tag) => tags.get(tag) ?? []),
      sales: t?.sales ?? 0,
      owed: { amountMicros: t?.owedMicros ?? 0, currency },
      paid: { amountMicros: t?.paidMicros ?? 0, currency },
      createdAt: a.created_at.toISOString(),
    });
  }
  return out;
}

async function affiliateOut(context: ToolContext, deps: Deps, row: AffiliateRow): Promise<z.input<typeof Affiliate>> {
  const [out] = await affiliatesOut(context, deps, [row]);
  if (!out) throw new Error(`affiliate ${row.id} has no answer`);
  return out;
}

export async function liveAffiliate(context: ToolContext, id: string, lock = false): Promise<AffiliateRow> {
  const place = placeOf(context.tenant);
  await visibleRecord(context, place, id);
  const row = await loadAffiliate(dbOf(context), place, id, lock);
  if (!row || row.deleted_at !== null || (await unseenIds(context, place, [row.contact_id])).has(row.contact_id)) throw notFound();
  return row;
}

async function shownAffiliates(context: ToolContext, found: readonly AffiliateRow[]): Promise<AffiliateRow[]> {
  const hidden = await unseenIds(context, placeOf(context.tenant), found.flatMap((a) => [a.id, a.contact_id]));
  return found.filter((a) => !hidden.has(a.id) && !hidden.has(a.contact_id));
}

export function affiliateTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'affiliates.create',
    title: 'Add an affiliate',
    description:
      "Makes a Contact an affiliate in a program: an affiliate Record linked to the Contact, with a referral link, a recruiting link (for sub-affiliates) and a coupon code reserved to them (one is made when none is given; a payment that uses it credits them once Payments has a coupon with that code). parentAffiliateId names the affiliate who recruited them, in the same program. A Contact already in the program is answered as they are.",
    input: z.object({ programId: Id, contactId: Id, coupon: Coupon.optional(), parentAffiliateId: Id.optional(), payoutEmail: Email.optional() }),
    output: Affiliate,
    tables: ['records', 'record_state', 'affiliates', 'link_labels', 'record_links'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ programId: EXAMPLE_ID, contactId: EXAMPLE_ID }, { programId: EXAMPLE_ID, contactId: EXAMPLE_ID, coupon: 'ADA10' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const program = await loadProgram(db, place, input.programId, true);
      if (!program || program.deleted_at !== null) throw notFound();
      if (input.parentAffiliateId !== undefined) await refuseNonAffiliate(db, place, input.parentAffiliateId);
      await takeReferenced(db, place, { contacts: [input.contactId], affiliates: input.parentAffiliateId === undefined ? [] : [input.parentAffiliateId], changes: [input.contactId] });
      if ((await visibleRecord(context, place, input.contactId)).kind !== 'contact') throw notFound();
      const already = (await listAffiliates(db, place, { programId: program.id, contactId: input.contactId })).find((a) => a.status !== 'removed');
      if (already) return kept(context, await affiliateOut(context, deps, already));
      if (input.coupon !== undefined && (await couponTaken(db, place, input.coupon, null))) throw invalid('coupon', `The coupon code ${input.coupon} is taken.`);
      const id = uuidv7();
      if (input.parentAffiliateId !== undefined) await checkParent(db, place, { id, programId: program.id }, input.parentAffiliateId);
      const coupon = input.coupon ?? (await freeCoupon(db, place, (await firstNames(db, place, [input.contactId])).get(input.contactId) ?? null));
      const state: AffiliateState = { programId: program.id, contactId: input.contactId, coupon, parentAffiliateId: input.parentAffiliateId ?? null, status: 'active', payoutEmail: input.payoutEmail ?? null };
      const token = newToken();
      await addPublicToken(db, { kind: REF_TOKEN_KIND, value: token });
      const row = await addAffiliate(context, db, place, id, state, token, new Date(context.now()).toISOString());
      return affiliateOut(context, deps, row);
    },
  });

  const update = recordTool({
    name: 'affiliates.update',
    title: 'Change an affiliate',
    description:
      "Pauses or resumes an affiliate (status), changes their coupon code (null takes it away), the affiliate who recruited them (parentAffiliateId; null for none; never one below them, which would loop) or their payout email. A paused affiliate earns nothing new; what they earned stays owed. Undo puts it back.",
    input: z.object({ id: Id, status: z.enum(['active', 'paused']).optional(), coupon: Coupon.nullable().optional(), parentAffiliateId: Id.nullable().optional(), payoutEmail: Email.nullable().optional() }),
    output: Affiliate,
    tables: ['affiliates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, status: 'paused' }, { id: EXAMPLE_ID, parentAffiliateId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (typeof input.parentAffiliateId === 'string') await refuseNonAffiliate(db, place, input.parentAffiliateId);
      if (typeof input.parentAffiliateId === 'string') await takeReferenced(db, place, { affiliates: [input.id, input.parentAffiliateId], changes: [input.id] });
      const row = await liveAffiliate(context, input.id, true);
      if (row.status === 'removed') throw invalid('id', 'This affiliate was removed; add them to the program again instead.');
      const before = affiliateStateOf(row);
      const next: AffiliateState = {
        ...before,
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.coupon !== undefined ? { coupon: input.coupon } : {}),
        ...(input.parentAffiliateId !== undefined ? { parentAffiliateId: input.parentAffiliateId } : {}),
        ...(input.payoutEmail !== undefined ? { payoutEmail: input.payoutEmail } : {}),
      };
      if (next.coupon !== null && next.coupon.toLowerCase() !== (before.coupon ?? '').toLowerCase() && (await couponTaken(db, place, next.coupon, row.id))) {
        throw invalid('coupon', `The coupon code ${next.coupon} is taken.`);
      }
      if (next.parentAffiliateId !== null && next.parentAffiliateId !== before.parentAffiliateId) await checkParent(db, place, { id: row.id, programId: row.program_id }, next.parentAffiliateId);
      if (sameValue(next, before)) return kept(context, await affiliateOut(context, deps, row));
      await changeAffiliate(context, db, place, row, next, new Date(context.now()).toISOString());
      return affiliateOut(context, deps, await liveAffiliate(context, row.id));
    },
  });

  const remove = recordTool({
    name: 'affiliates.remove',
    title: 'Remove an affiliate',
    description: 'Removes an affiliate from their program: their links and coupon credit nothing new, and the commissions they earned stay owed. Undo brings them back.',
    input: z.object({ id: Id }),
    output: Affiliate,
    tables: ['affiliates'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveAffiliate(context, input.id, true);
      if (row.status === 'removed') return kept(context, await affiliateOut(context, deps, row));
      await changeAffiliate(context, db, place, row, { ...affiliateStateOf(row), status: 'removed' }, new Date(context.now()).toISOString());
      return affiliateOut(context, deps, await liveAffiliate(context, row.id));
    },
  });

  const get = recordTool({
    name: 'affiliates.get',
    title: 'Read an affiliate',
    description: 'An affiliate: their program, links, coupon, recruiter, status, sales, and what they are owed and were paid.',
    input: z.object({ id: Id }),
    output: Affiliate,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => affiliateOut(context, deps, await liveAffiliate(context, input.id)),
  });

  const list = recordTool({
    name: 'affiliates.list',
    title: 'List affiliates',
    description: "The Sub-account's affiliates, newest first: in one program (programId), or one Contact's (contactId), as their record page shows them. status narrows it.",
    input: z.object({ programId: Id.optional(), contactId: Id.optional(), status: AffiliateStatus.optional() }),
    output: z.object({ affiliates: z.array(Affiliate) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { programId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await shownAffiliates(context, await listAffiliates(dbOf(context), placeOf(context.tenant), { programId: input.programId, contactId: input.contactId }));
      return { affiliates: await affiliatesOut(context, deps, input.status === undefined ? found : found.filter((a) => a.status === input.status)) };
    },
  });

  return [create, update, remove, get, list];
}
