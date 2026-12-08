// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { databaseNow } from '@mados/db';
import {
  addLinks,
  bumpVersions,
  changed,
  defaultOwner,
  findRecords,
  holdRecords,
  json,
  linkSnapshot,
  loadFields,
  lockRecords,
  one,
  restoreState,
  rows,
  saveStates,
  standardLinkLabel,
  stateOf,
  type Place,
  type RecordUndoTarget,
  type SharedState,
  type UndoLine,
  rowSnapshot,
} from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const MODULE = 'marketing';
export const PROGRAM_KIND = 'affiliate-program';
export const AFFILIATE_KIND = 'affiliate';
export const COMMISSION_KIND = 'affiliate-commission';
export const PAYOUT_KIND = 'affiliate-payout';

export const REF_PATH = '/ref/';
export const JOIN_PATH = '/join/';

export type StoredCommission = { type: 'percent'; bps: number; per: 'sale' | 'contact' } | { type: 'fixed'; amountMicros: number; currency: string; per: 'sale' | 'contact' };
export type StoredDuration = { kind: 'first' | 'lifetime' } | { kind: 'months'; months: number };

export interface ProgramState {
  name: string;
  productIds: string[];
  offerIds: string[];
  commission: StoredCommission;
  duration: StoredDuration;
  referralWindowDays: number;
  landingUrl: string | null;
  waitingDays: number;
  levels: { bps: number }[];
  rateSteps: { afterSales: number; bps: number }[];
  deletedAt: string | null;
}

export interface ProgramRow {
  id: string;
  name: string;
  product_ids: string[];
  offer_ids: string[];
  commission: StoredCommission;
  duration: StoredDuration;
  referral_window_days: number;
  landing_url: string | null;
  waiting_days: number;
  levels: { bps: number }[];
  rate_steps: { afterSales: number; bps: number }[];
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const PROGRAM = 'SELECT id, name, product_ids, offer_ids, commission, duration, referral_window_days, landing_url, waiting_days, levels, rate_steps, version::text AS version, created_at, deleted_at FROM affiliate_programs';

export async function loadProgram(db: ClientBase, place: Place, id: string, lock = false): Promise<ProgramRow | null> {
  return (await one<ProgramRow>(db, `${PROGRAM} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export async function listPrograms(db: ClientBase, place: Place): Promise<ProgramRow[]> {
  return rows<ProgramRow>(db, `${PROGRAM} WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 500`, [place.subAccountId, place.accountId]);
}

export function programStateOf(row: ProgramRow): ProgramState {
  return {
    name: row.name,
    productIds: row.product_ids,
    offerIds: row.offer_ids,
    commission: row.commission,
    duration: row.duration,
    referralWindowDays: row.referral_window_days,
    landingUrl: row.landing_url,
    waitingDays: row.waiting_days,
    levels: row.levels,
    rateSteps: row.rate_steps,
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

export async function insertProgram(db: ClientBase, place: Place, id: string, s: ProgramState, now: string): Promise<ProgramRow> {
  await db.query(
    `INSERT INTO affiliate_programs (sub_account_id, account_id, id, name, product_ids, offer_ids, commission, duration, referral_window_days, landing_url, waiting_days, levels, rate_steps, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
    [place.subAccountId, place.accountId, id, s.name, s.productIds, s.offerIds, JSON.stringify(s.commission), JSON.stringify(s.duration), s.referralWindowDays, s.landingUrl, s.waitingDays, JSON.stringify(s.levels), JSON.stringify(s.rateSteps), now],
  );
  const made = await loadProgram(db, place, id);
  if (!made) throw new Error(`program ${id} vanished as it was made`);
  return made;
}

export async function saveProgram(db: ClientBase, place: Place, id: string, s: ProgramState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE affiliate_programs SET name = $4, product_ids = $5, offer_ids = $6, commission = $7, duration = $8, referral_window_days = $9, landing_url = $10, waiting_days = $11,
       levels = $12, rate_steps = $13, deleted_at = $14, updated_at = greatest($15::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, s.name, s.productIds, s.offerIds, JSON.stringify(s.commission), JSON.stringify(s.duration), s.referralWindowDays, s.landingUrl, s.waitingDays, JSON.stringify(s.levels), JSON.stringify(s.rateSteps), s.deletedAt, now],
  );
  if (!row) throw new Error(`program ${id} vanished during the call`);
  return Number(row.version);
}

export async function changeProgram(context: ToolContext, db: ClientBase, place: Place, row: ProgramRow, next: ProgramState, now: string): Promise<void> {
  const version = await saveProgram(db, place, row.id, next, now);
  changed(context, PROGRAM_KIND, row.id, { value: programStateOf(row), version: Number(row.version) }, { value: next, version });
}

export interface AffiliateState {
  programId: string;
  contactId: string;
  coupon: string | null;
  parentAffiliateId: string | null;
  status: 'active' | 'paused' | 'removed';
  payoutEmail: string | null;
}

export interface AffiliateRow {
  id: string;
  program_id: string;
  contact_id: string;
  ref_token: string;
  coupon: string | null;
  parent_affiliate_id: string | null;
  status: 'active' | 'paused' | 'removed';
  payout_email: string | null;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const AFFILIATE = `SELECT a.id, a.program_id, a.contact_id, a.ref_token, a.coupon, a.parent_affiliate_id, a.status, a.payout_email, r.version::text AS version, a.created_at, a.deleted_at
  FROM affiliates a JOIN records r ON r.sub_account_id = a.sub_account_id AND r.account_id = a.account_id AND r.id = a.id`;

export async function loadAffiliate(db: ClientBase, place: Place, id: string, lock = false): Promise<AffiliateRow | null> {
  if (lock) await lockRecords(db, place, [id]);
  return (await one<AffiliateRow>(db, `${AFFILIATE} WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.id = $3 ${lock ? 'FOR UPDATE OF a' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export async function affiliateByToken(db: ClientBase, place: Place, token: string): Promise<AffiliateRow | null> {
  return (await one<AffiliateRow>(db, `${AFFILIATE} WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.ref_token = $3 AND a.deleted_at IS NULL`, [place.subAccountId, place.accountId, token])) ?? null;
}

export async function listAffiliates(db: ClientBase, place: Place, filter: { programId?: string | undefined; contactId?: string | undefined; ids?: readonly string[] }): Promise<AffiliateRow[]> {
  return rows<AffiliateRow>(
    db,
    `${AFFILIATE} WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.deleted_at IS NULL AND ($3::uuid IS NULL OR a.program_id = $3) AND ($4::uuid IS NULL OR a.contact_id = $4) AND ($5::uuid[] IS NULL OR a.id = ANY ($5::uuid[]))
     ORDER BY a.created_at DESC, a.id DESC LIMIT 1000`,
    [place.subAccountId, place.accountId, filter.programId ?? null, filter.contactId ?? null, filter.ids ? [...filter.ids] : null],
  );
}

export async function takeReferenced(db: ClientBase, place: Place, take: { contacts?: readonly string[]; affiliates?: readonly string[]; changes?: readonly string[] }): Promise<void> {
  const changes = take.changes ?? [];
  const steps: [string, readonly string[]][] = [
    ['contact', take.contacts ?? []],
    [AFFILIATE_KIND, take.affiliates ?? []],
  ];
  const kinds = await findRecords(db, place, steps.flatMap(([, ids]) => ids));
  for (const [kind, ids] of steps) {
    const step = ids.filter((id) => kinds.get(id)?.kind === kind);
    if (step.length === 0) continue;
    if (step.some((id) => changes.includes(id))) await lockRecords(db, place, step);
    else await holdRecords(db, place, step);
  }
}

export async function keptContact(db: ClientBase, place: Place, mergedId: string): Promise<string | null> {
  let id = mergedId;
  for (let hop = 0; hop < 5; hop++) {
    const next = await one<{ kept_id: string }>(db, 'SELECT kept_id FROM affiliate_contact_merges WHERE sub_account_id = $1 AND account_id = $2 AND merged_id = $3', [place.subAccountId, place.accountId, id]);
    if (!next) return null;
    id = next.kept_id;
    const record = (await findRecords(db, place, [id])).get(id);
    if (record?.kind === 'contact' && record.deletedAt === null) return id;
  }
  return null;
}

export async function mergedWithEmail(db: ClientBase, place: Place, hash: string, since: Date): Promise<string[]> {
  const found = await rows<{ merged_id: string }>(
    db,
    'SELECT merged_id FROM affiliate_contact_merges WHERE sub_account_id = $1 AND account_id = $2 AND email_hash = $3 AND merged_made_at >= $4 ORDER BY merged_made_at DESC, merged_id',
    [place.subAccountId, place.accountId, hash, since],
  );
  return found.map((r) => r.merged_id);
}

export async function holdUndoPrograms(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  const ids = new Set<string>();
  const affiliateIds: string[] = [];
  for (const line of lines) {
    if (line.recordKind === PROGRAM_KIND) ids.add(line.recordId);
    if (line.recordKind !== AFFILIATE_KIND) continue;
    affiliateIds.push(line.recordId);
    for (const state of [line.before, line.after]) {
      const programId = state !== null && typeof state === 'object' ? (state as Record<string, unknown>)['programId'] : undefined;
      if (typeof programId === 'string') ids.add(programId);
    }
  }
  if (affiliateIds.length > 0) {
    for (const r of await rows<{ program_id: string }>(db, 'SELECT DISTINCT program_id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, affiliateIds])) ids.add(r.program_id);
  }
  if (ids.size === 0) return;
  await rows(db, 'SELECT id FROM affiliate_programs WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, [...ids].map((i) => i.toLowerCase())]);
}

export function affiliateStateOf(row: AffiliateRow): AffiliateState {
  return { programId: row.program_id, contactId: row.contact_id, coupon: row.coupon, parentAffiliateId: row.parent_affiliate_id, status: row.status, payoutEmail: row.payout_email };
}

export const newToken = () => randomBytes(18).toString('base64url');

export const REF_TOKEN_KIND = 'affiliates.ref';

type Snapshot = AffiliateState & Partial<SharedState>;

const CONTACT_LABEL = { name: 'Affiliate', otherName: 'Contact', fromKind: AFFILIATE_KIND, toKind: 'contact' } as const;

export const AFFILIATE_ENROLLED = 'affiliates.affiliate.enrolled';

export async function addAffiliate(context: ToolContext, db: ClientBase, place: Place, id: string, s: AffiliateState, token: string, now: string): Promise<AffiliateRow> {
  const before = await one<{ id: string }>(db, 'SELECT id FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 LIMIT 1', [place.subAccountId, place.accountId, s.contactId]);
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${AFFILIATE_KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(
    `INSERT INTO affiliates (sub_account_id, account_id, id, program_id, contact_id, ref_token, coupon, parent_affiliate_id, status, payout_email, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
    [place.subAccountId, place.accountId, id, s.programId, s.contactId, token, s.coupon, s.parentAffiliateId, s.status, s.payoutEmail, now],
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${AFFILIATE_KIND}')`, [place.subAccountId, place.accountId, id]);
  const shared: SharedState = { ownerId: defaultOwner(context), followerIds: [], tagIds: [], fields: {}, deletedAt: null };
  let version = 1;
  if (shared.ownerId !== null) {
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error(`affiliate ${id} has no identity row`);
    const defs = await loadFields(db, place, AFFILIATE_KIND);
    version = (await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs)))[0]?.versionAfter ?? version;
  }
  context.activity.change({ recordKind: AFFILIATE_KIND, recordId: id, before: null, after: rowSnapshot('public.affiliates', json({ ...s, ...stateOf(shared) })), versionBefore: null, versionAfter: version });
  const label = await standardLinkLabel(context, db, place, CONTACT_LABEL);
  const ends = label.fromKind === AFFILIATE_KIND ? { fromId: id, toId: s.contactId } : { fromId: s.contactId, toId: id };
  for (const link of await addLinks(db, place, [{ ...ends, labelId: label.id }])) changed(context, 'link', link.id, null, { value: linkSnapshot(link), version: link.version });
  const made = await loadAffiliate(db, place, id);
  if (!made) throw new Error(`affiliate ${id} vanished as they were made`);
  context.activity.event({ type: AFFILIATE_ENROLLED, schemaVersion: 1, recordKind: 'contact', recordId: s.contactId, data: { affiliateId: id, contactId: s.contactId, programId: s.programId, first: before === undefined } });
  return made;
}

async function writeAffiliate(db: ClientBase, place: Place, id: string, s: AffiliateState, now: string): Promise<void> {
  const row = await one<{ id: string }>(
    db,
    `UPDATE affiliates SET contact_id = $9, coupon = $4, parent_affiliate_id = $5, status = $6, payout_email = $7, updated_at = greatest($8::timestamptz, updated_at + interval '1 millisecond')
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id`,
    [place.subAccountId, place.accountId, id, s.coupon, s.parentAffiliateId, s.status, s.payoutEmail, now, s.contactId],
  );
  if (!row) throw new Error(`affiliate ${id} vanished during the call`);
}

export async function changeAffiliate(context: ToolContext, db: ClientBase, place: Place, row: AffiliateRow, next: AffiliateState, now: string): Promise<void> {
  await writeAffiliate(db, place, row.id, next, now);
  const version = (await bumpVersions(db, place, [row.id])).get(row.id);
  if (version === undefined) throw new Error(`affiliate ${row.id} has no identity row`);
  changed(context, AFFILIATE_KIND, row.id, { value: affiliateStateOf(row), version: Number(row.version) }, { value: next, version });
}

export async function wouldLoop(db: ClientBase, place: Place, childId: string, parentId: string): Promise<boolean> {
  const row = await one<{ loops: boolean }>(
    db,
    `WITH RECURSIVE up(id, depth) AS (
       SELECT $3::uuid, 0
       UNION ALL
       SELECT a.parent_affiliate_id, up.depth + 1 FROM affiliates a JOIN up ON a.id = up.id
        WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.parent_affiliate_id IS NOT NULL AND up.depth < 100
     ) SELECT EXISTS (SELECT 1 FROM up WHERE id = $4::uuid) AS loops`,
    [place.subAccountId, place.accountId, parentId, childId],
  );
  return row?.loops ?? false;
}

export function undoTargets(now: () => number): Readonly<Record<string, RecordUndoTarget>> {
  const at = () => new Date(now()).toISOString();
  const versionOf = async (db: ClientBase, table: string, place: Place, id: string): Promise<number | null> => {
    const row = await one<{ version: string }>(db, `SELECT version::text AS version FROM ${table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  };
  return {
    [PROGRAM_KIND]: {
      lockVersion: (db, place, id) => versionOf(db, 'affiliate_programs', place, id),
      async restore(db, place, id, state) {
        const current = await loadProgram(db, place, id, true);
        if (!current) throw new Error(`program ${id} is gone`);
        const next = state === null ? { ...programStateOf(current), deletedAt: current.deleted_at?.toISOString() ?? at() } : (state as ProgramState);
        return { version: await saveProgram(db, place, id, next, at()) };
      },
    },
    [AFFILIATE_KIND]: {
      async lockVersion(db, place, id) {
        return (await lockRecords(db, place, [id])).get(id) ?? null;
      },
      async restore(db, place, id, state) {
        const record = (await findRecords(db, place, [id], { lock: true })).get(id);
        const current = await loadAffiliate(db, place, id, true);
        if (!record || !current) throw new Error(`affiliate ${id} is gone`);
        if (state === null) {
          const earned = await one<{ n: number }>(db, 'SELECT count(*)::int AS n FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = $3', [place.subAccountId, place.accountId, id]);
          await writeAffiliate(db, place, id, { ...affiliateStateOf(current), status: 'removed' }, at());
          const deletedAt = (earned?.n ?? 0) > 0 ? record.deletedAt : (record.deletedAt ?? (await databaseNow(db)).toISOString());
          return { version: await restoreState(db, place, record, { ...stateOf(record), deletedAt }) };
        }
        const { ownerId, followerIds, tagIds, fields, deletedAt, ...own } = state as Snapshot;
        await writeAffiliate(db, place, id, own, at());
        const shared: SharedState = {
          ownerId: ownerId === undefined ? record.ownerId : ownerId,
          followerIds: followerIds ?? record.followerIds,
          tagIds: tagIds ?? record.tagIds,
          fields: fields ?? record.fields,
          deletedAt: deletedAt === undefined ? record.deletedAt : deletedAt,
        };
        return { version: await restoreState(db, place, record, shared) };
      },
    },
  };
}
