// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Driver, Harness, Outcome } from '../src/index.ts';
import { contact, email, fresh, opportunity, pipeline, userId, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { ok, rest, OWNER } from './attack-records.ts';

export interface Owners {
  allowDifferentOwners: boolean;
  ownerFollowsContact: boolean;
  contactOwnerFollows: boolean;
}

export const DEFAULTS: Owners = { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false };
export const IN_STEP: Owners = { ...DEFAULTS, allowDifferentOwners: false };
export const OWNER_FOLLOWS: Owners = { ...DEFAULTS, ownerFollowsContact: true };
export const CONTACT_OWNER_FOLLOWS: Owners = { ...DEFAULTS, contactOwnerFollows: true };
export const ALL_SYNC: Owners = { allowDifferentOwners: false, ownerFollowsContact: true, contactOwnerFollows: true };

export const COMBOS: [string, Owners][] = [
  ['the defaults', DEFAULTS],
  ['different owners not allowed', IN_STEP],
  ['ownerFollowsContact', OWNER_FOLLOWS],
  ['contactOwnerFollows', CONTACT_OWNER_FOLLOWS],
  ['every setting synced', ALL_SYNC],
];

export async function setOwners(h: Harness, s: Owners, subAccount = 'Acme'): Promise<void> {
  ok(await rest(h, OWNER, subAccount).call('opportunities.settings.update', { ...s }), `setting the owner settings to ${JSON.stringify(s)}`);
}

export interface Held {
  ownerId: string | null;
  followerIds: string[];
  version: number;
  deleted: boolean;
}

export async function held(h: Harness, id: string): Promise<Held> {
  const { rows } = await h.pools.admin.query<{ owner_id: string | null; followers: string[] | null; version: string; deleted_at: Date | null }>(
    `SELECT s.owner_id, r.version::text AS version, r.deleted_at,
            (SELECT array_agg(f.user_id::text ORDER BY f.user_id) FROM record_followers f WHERE f.sub_account_id = r.sub_account_id AND f.record_id = r.id) AS followers
     FROM records r LEFT JOIN record_state s ON s.sub_account_id = r.sub_account_id AND s.record_id = r.id WHERE r.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`no Record ${id}`);
  return { ownerId: row.owner_id, followerIds: row.followers ?? [], version: Number(row.version), deleted: row.deleted_at !== null };
}

export async function people(h: Harness, ids: Record<string, string>): Promise<Record<string, { ownerId: string | null; followerIds: string[] }>> {
  const out: Record<string, { ownerId: string | null; followerIds: string[] }> = {};
  for (const [name, id] of Object.entries(ids)) {
    const { ownerId, followerIds } = await held(h, id);
    out[name] = { ownerId, followerIds };
  }
  return out;
}

export async function versions(h: Harness, ids: Record<string, string>): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [name, id] of Object.entries(ids)) out[name] = (await held(h, id)).version;
  return out;
}

export const sorted = (...ids: string[]) => [...ids].sort();

export interface Line {
  kind: string;
  recordId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  versionBefore: number | null;
  versionAfter: number | null;
}

export async function linesOf(h: Harness, entryId: string): Promise<Line[]> {
  const { rows } = await h.pools.admin.query<{ kind: string; record_id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; vb: string | null; va: string | null }>(
    'SELECT record_kind AS kind, record_id, before, after, version_before::text AS vb, version_after::text AS va FROM activity_log_lines WHERE entry_id = $1 ORDER BY line',
    [entryId],
  );
  return rows.map((r) => ({ kind: r.kind, recordId: r.record_id, before: r.before, after: r.after, versionBefore: r.vb === null ? null : Number(r.vb), versionAfter: r.va === null ? null : Number(r.va) }));
}

export function entryOfCall(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = outcome.operation?.entryId;
  if (!id) throw new Error(`${what}: the answer names no entry`);
  return id;
}

export async function entriesIn(h: Harness, subAccount = 'Acme'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id]);
  return Number(rows[0]?.n ?? 0);
}

export async function eventMark(h: Harness): Promise<string> {
  const { rows } = await h.pools.admin.query<{ seq: string }>('SELECT coalesce(max(seq), 0)::text AS seq FROM outbox_events');
  return rows[0]?.seq ?? '0';
}

export interface Raised {
  type: string;
  activityId: string | null;
  recordId: string | null;
  userId: string | null;
  data: Record<string, unknown>;
}

export async function raisedSince(h: Harness, mark: string, type?: string): Promise<Raised[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string; activity_id: string | null; data: Record<string, unknown> | null }>(
    "SELECT event_type, activity_id, data FROM outbox_events WHERE kind = 'business' AND seq > $1::bigint AND ($2::text IS NULL OR event_type = $2) ORDER BY seq",
    [mark, type ?? null],
  );
  return rows.map((r) => {
    const data = r.data ?? {};
    return {
      type: r.event_type,
      activityId: r.activity_id,
      recordId: typeof data['recordId'] === 'string' ? data['recordId'] : null,
      userId: typeof data['userId'] === 'string' ? data['userId'] : null,
      data,
    };
  });
}

export async function followedSince(h: Harness, mark: string): Promise<string[]> {
  return (await raisedSince(h, mark, 'records.follower.added')).map((e) => `${e.userId ?? '?'} follows ${e.recordId ?? '?'}`).sort();
}

export async function summariesSince(h: Harness, mark: string): Promise<{ userId: string | null; title: string }[]> {
  return (await raisedSince(h, mark, 'records.followers.summary')).map((e) => {
    const notify = e.data['notify'] as { title?: string; userIds?: string[] } | undefined;
    return { userId: notify?.userIds?.[0] ?? e.userId, title: notify?.title ?? '' };
  });
}

export function cast(h: Harness) {
  return {
    sam: userId(h, 'Sam'),
    kim: userId(h, 'Kim'),
    admin: userId(h, 'Acme Admin'),
    user: userId(h, 'Acme User'),
    owner: userId(h, OWNER),
    lee: userId(h, 'Lee'),
  };
}

const FIRST = ['Priya', 'Marcus', 'Elena', 'Tomas', 'Grace', 'Diego', 'Hannah', 'Kofi', 'Nadia', 'Oliver'];
const LAST = ['Raman', 'Whitfield', 'Okafor', 'Lindqvist', 'Moreau', 'Castillo', 'Brennan', 'Mensah', 'Haddad', 'Pryce'];
const JOBS = ['roof replacement', 'kitchen remodel', 'annual HVAC plan', 'solar install', 'bathroom refit', 'deck build', 'window package', 'gutter guards'];
let people_ = 0;

export function person(): { firstName: string; lastName: string } {
  const i = people_++;
  return { firstName: FIRST[i % FIRST.length] ?? 'Priya', lastName: LAST[Math.floor(i / FIRST.length) % LAST.length] ?? 'Raman' };
}

export function deal(): string {
  return fresh(`${JOBS[people_ % JOBS.length] ?? 'roof replacement'} for`);
}

export async function customer(h: Harness, ownerId: string | null, d: Driver = rest(h)): Promise<string> {
  return (await contact(h, { ...person(), email: email('homeowner'), ...(ownerId === null ? {} : { ownerId }) }, d)).id;
}

export async function opening(h: Harness, p: PipelineOut, contactId: string, ownerId: string | null, extra: Record<string, unknown> = {}, d: Driver = rest(h)): Promise<OpportunityOut> {
  return opportunity(h, p, { name: deal(), contactId, ...(ownerId === null ? {} : { ownerId }), ...extra }, d);
}

export interface Family {
  c: string;
  o: string;
  w: string;
}

export async function family(h: Harness, p: PipelineOut, ownerId: string, s: Owners = DEFAULTS): Promise<Family> {
  await setOwners(h, DEFAULTS);
  const c = await customer(h, ownerId);
  const o = (await opening(h, p, c, ownerId)).id;
  const w = (await opening(h, p, c, ownerId, { status: 'won' })).id;
  await setOwners(h, s);
  return { c, o, w };
}

export { pipeline };

export function csv(rows: string[][]): string {
  return Buffer.from(rows.map((r) => r.map((cell) => (/[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(',')).join('\n') + '\n').toString('base64');
}

export const emailOf = (h: Harness, name: string) => h.world.user(name).email;

export interface ImportRow {
  row: number;
  outcome: string;
  opportunityId: string | null;
  contactId: string | null;
  reason: string | null;
}

export async function importRows(d: Driver, input: Record<string, unknown>): Promise<{ id: string; added: number; updated: number; rejected: number; results: ImportRow[] }> {
  const job = ok<{ id: string; added: number; updated: number; rejected: number }>(await d.call('opportunities.import.start', input), `importing ${String(input['fileName'])}`);
  const read = ok<{ results?: ImportRow[] }>(await d.call('opportunities.import.get', { id: job.id, results: true }), 'reading the import');
  return { ...job, results: read.results ?? [] };
}

export async function entryAbout(h: Harness, action: string, recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT e.id FROM activity_log e WHERE e.action = $1
       AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2)
     ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [action, recordId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry about ${recordId}`);
  return id;
}
