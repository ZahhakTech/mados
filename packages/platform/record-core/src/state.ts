// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessEventInput, ChangeLine, JsonObject } from '@mados/outbox';
import { ToolError, rightInWords, sameValue, type RecordVisibility, type RoleAction, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { requireStaff, userInSubAccount } from './access.ts';
import { loadFields, reindex, type FieldDef } from './fields.ts';
import { canSee, collectVisibleKind, ownerFollowers, ownerPartners, trashFollowers } from './hooks.ts';
import { KINDS, standardValues } from './kinds.ts';
import { forbidden, json, notFound, rows, type Place } from './util.ts';

export interface SharedState {
  ownerId: string | null;
  followerIds: string[];
  tagIds: string[];
  fields: Record<string, unknown>;
  deletedAt: string | null;
}

export interface StateSnapshot extends SharedState {
  sharedState: true;
}

export function isStateSnapshot(value: unknown): value is StateSnapshot {
  return typeof value === 'object' && value !== null && (value as { sharedState?: unknown }).sharedState === true;
}

export interface RecordInfo extends SharedState {
  id: string;
  kind: string;
  createdAt: string;
  version: number;
}

interface InfoRow {
  id: string;
  kind: string;
  created_at: Date;
  deleted_at: Date | null;
  owner_id: string | null;
  fields: Record<string, unknown> | null;
  version: string;
  follower_ids: string[];
  tag_ids: string[];
}

export async function trashedAmong(db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.query<{ id: string }>('SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NOT NULL', [
    place.subAccountId,
    place.accountId,
    [...new Set(ids)],
  ]);
  return new Set(rows.map((r) => r.id));
}

export async function findRecords(db: ClientBase, place: Place, ids: readonly string[], options: { lock?: boolean } = {}): Promise<Map<string, RecordInfo>> {
  const unique = [...new Set(ids)];
  const out = new Map<string, RecordInfo>();
  if (unique.length === 0) return out;
  if (options.lock) {
    await lockRecords(db, place, unique);
    await db.query(
      `INSERT INTO record_state (sub_account_id, account_id, record_id, kind)
       SELECT r.sub_account_id, r.account_id, r.id, r.kind FROM records r
       WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = ANY ($3::uuid[])
       ON CONFLICT DO NOTHING`,
      [place.subAccountId, place.accountId, unique],
    );
  }
  const found = await rows<InfoRow>(
    db,
    `SELECT r.id, r.kind, r.created_at, r.deleted_at, s.owner_id, s.fields, r.version,
            ARRAY(SELECT f.user_id::text FROM record_followers f
                  WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id ORDER BY f.user_id) AS follower_ids,
            ARRAY(SELECT t.tag_id::text FROM record_tags t
                  WHERE t.sub_account_id = r.sub_account_id AND t.account_id = r.account_id AND t.record_id = r.id ORDER BY t.tag_id) AS tag_ids
     FROM records r
     LEFT JOIN record_state s ON s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id
     WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = ANY ($3::uuid[])`,
    [place.subAccountId, place.accountId, unique],
  );
  for (const row of found) {
    out.set(row.id, {
      id: row.id,
      kind: row.kind,
      createdAt: row.created_at.toISOString(),
      deletedAt: row.deleted_at?.toISOString() ?? null,
      ownerId: row.owner_id,
      followerIds: row.follower_ids,
      tagIds: row.tag_ids,
      fields: row.fields ?? {},
      version: Number(row.version),
    });
  }
  return out;
}

export async function lockRecords(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const locked = await rows<{ id: string; version: string }>(
    db,
    `SELECT id, version FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR NO KEY UPDATE`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of locked) out.set(row.id, Number(row.version));
  return out;
}

export async function holdRecords(db: ClientBase, place: Place, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query(`SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR SHARE`, [place.subAccountId, place.accountId, [...new Set(ids)]]);
}

export async function lockOwnerChange(db: ClientBase, place: Place, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await lockRecords(db, place, [...ids, ...(await ownerPartnersOf(db, place, ids))]);
}

export async function ownerPartnersOf(db: ClientBase, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  for (const hook of ownerPartners()) for (const id of await hook(db, place, ids)) out.add(id);
  return out;
}

export async function takeRecords(db: ClientBase, place: Place, ids: readonly string[], changes: readonly string[] = []): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const kinds = await findRecords(db, place, unique);
  const ofKind = (kind: string): string[] => unique.filter((id) => kinds.get(id)?.kind === kind);
  const companies = ofKind('company');
  const contacts = ofKind('contact');
  const theirContacts = [...(await standardValues(db, place, 'opportunity', ofKind('opportunity'), ['contactId'], { trash: true })).values()].flatMap((v) =>
    typeof v['contactId'] === 'string' ? [v['contactId']] : [],
  );
  const partners = await ownerPartnersOf(db, place, [...new Set([...contacts, ...theirContacts])]);
  const [isCompany, isContact, changed] = [new Set(companies), new Set(contacts), new Set(changes)];
  const withContacts = unique.filter((id) => isContact.has(id) || (partners.has(id) && !isCompany.has(id)));
  const isWithContacts = new Set(withContacts);
  const rest = unique.filter((id) => !isCompany.has(id) && !isWithContacts.has(id));
  for (const step of [companies, withContacts, rest]) {
    if (step.some((id) => changed.has(id))) await lockRecords(db, place, step);
    else await holdRecords(db, place, step);
  }
}

export const MOVED_SINCE: unique symbol = Symbol('moved since the unlocked read');

export async function takeAgain<T>(db: ClientBase, busy: string, take: () => Promise<T | typeof MOVED_SINCE>, tries = 4): Promise<T> {
  for (let run = 0; run < tries; run++) {
    await db.query('SAVEPOINT take_again');
    const taken = await take();
    if (taken !== MOVED_SINCE) {
      await db.query('RELEASE SAVEPOINT take_again');
      return taken;
    }
    await db.query('ROLLBACK TO SAVEPOINT take_again');
    await db.query('RELEASE SAVEPOINT take_again');
  }
  throw new ToolError({ code: 'operation_in_progress', message: busy, retryAfterSeconds: 1 });
}

export async function bumpVersions(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const bumped = await rows<{ id: string; version: string }>(
    db,
    `UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) RETURNING id, version`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of bumped) out.set(row.id, Number(row.version));
  return out;
}

export interface RecordUndoTarget {
  includes?: readonly string[];
  lockVersion(db: ClientBase, place: Place, recordId: string): Promise<number | null>;
  historyKinds?: readonly string[];
  judgesItself?: true;
  restore(
    db: ClientBase,
    place: Place,
    recordId: string,
    state: unknown,
    was?: unknown,
    context?: ToolContext,
  ): Promise<{ version: number; alsoChanged?: readonly ChangeLine[] | undefined; put?: { before: ChangeLine['before']; after: ChangeLine['after'] } | undefined }>;
  provider?(db: ClientBase, place: Place, recordId: string, state: unknown, context?: ToolContext): Promise<(() => Promise<void>) | null>;
  describe?(db: ClientBase, place: Place, recordId: string, visibility: RecordVisibility): Promise<string>;
  account?: { module: string; action: RoleAction };
  ownerOf?(state: unknown): string | null;
  after?: readonly string[];
  right?: { module: string; action: RoleAction };
  owner?: true;
  mayUndo?(context: ToolContext, place: Place, recordId: string): Promise<void>;
  afterUndo?(context: ToolContext, place: Place, items: readonly { recordId: string; was: unknown }[]): Promise<void>;
  lockVersions?(db: ClientBase, place: Place, recordIds: readonly string[]): Promise<Map<string, number>>;
  restoreMany?(db: ClientBase, place: Place, items: readonly { recordId: string; state: unknown; was?: unknown }[]): Promise<Map<string, number | RestoredMany>>;
}

export interface RestoredMany {
  version: number;
  put?: { before: ChangeLine['before']; after: ChangeLine['after'] } | undefined;
}

export interface UndoPlace {
  subAccountId: string | null;
  accountId: string;
}

export { canSee };

export async function visibleRecord(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<RecordInfo> {
  const record = (await findRecords(context.db as ClientBase, place, [id], options)).get(id);
  if (!record || (record.deletedAt !== null && !options.trash)) throw notFound();
  const seen = new Set<string>();
  const hidden = await collectVisibleKind(context, place, record.kind, [record], seen);
  if (hidden !== null) throw forbidden(`Your Role does not allow you to ${rightInWords(hidden, 'view')}.`);
  if (!seen.has(id)) throw notFound();
  return record;
}

export function stateOf(record: SharedState): SharedState {
  return {
    ownerId: record.ownerId,
    followerIds: [...record.followerIds].sort(),
    tagIds: [...record.tagIds].sort(),
    fields: { ...record.fields },
    deletedAt: record.deletedAt,
  };
}

export function snapshot(state: SharedState): JsonObject {
  return json({ sharedState: true, ...stateOf(state) });
}

export interface StateChange {
  record: RecordInfo;
  next: SharedState;
}

async function checkTeamMembers(db: ClientBase, place: Place, changes: readonly StateChange[], defsOf: (kind: string) => Promise<readonly FieldDef[]>): Promise<void> {
  for (const change of changes) {
    const defs = (await defsOf(change.record.kind)).filter((d) => d.type === 'users');
    for (const def of defs) {
      const was = change.record.fields[def.id];
      const now = change.next.fields[def.id];
      if (!Array.isArray(now)) continue;
      const before = new Set(Array.isArray(was) ? was : []);
      for (const id of now) if (typeof id === 'string' && !before.has(id)) await requireStaff(db, place, id, `fields.${def.key}`);
    }
  }
}

export async function saveStates(
  db: ClientBase,
  place: Place,
  changes: readonly StateChange[],
  defsOf: (kind: string) => Promise<readonly FieldDef[]>,
  options: { follow?: boolean; owners?: boolean } = {},
): Promise<ChangeLine[]> {
  const real = changes.filter((c) => !sameValue(stateOf(c.record), stateOf(c.next)));
  if (real.length === 0) return [];
  await checkTeamMembers(db, place, real, defsOf);
  const followed = options.follow === false || options.owners === false ? new Map<string, FollowOn>() : await withOwnerFollowOns(db, place, real);
  const moves = options.follow === false ? real.some((c) => (c.record.deletedAt === null) !== (c.next.deletedAt === null)) : await withFollowers(db, place, real);
  const versions = new Map<string, number>();
  const bumped = await rows<{ id: string; version: string }>(
    db,
    `UPDATE records r SET version = r.version + 1, deleted_at = x.deleted_at
     FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, deleted_at timestamptz)
     WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = x.id
     RETURNING r.id, r.version`,
    [place.subAccountId, place.accountId, JSON.stringify(real.map((c) => ({ id: c.record.id, deleted_at: c.next.deletedAt })))],
  );
  for (const row of bumped) versions.set(row.id, Number(row.version));
  if (moves) {
    const now = await rows<{ id: string; version: string }>(db, 'SELECT id, version FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
      place.subAccountId,
      place.accountId,
      real.map((c) => c.record.id),
    ]);
    for (const row of now) versions.set(row.id, Number(row.version));
  }
  const owned = real.filter((c) => c.record.ownerId !== c.next.ownerId || !sameValue(c.record.fields, c.next.fields));
  if (owned.length) {
    await db.query(
      `UPDATE record_state s SET owner_id = x.owner_id, fields = x.fields, updated_at = now()
       FROM jsonb_to_recordset($3::jsonb) AS x(record_id uuid, owner_id uuid, fields jsonb)
       WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.record_id = x.record_id`,
      [place.subAccountId, place.accountId, JSON.stringify(owned.map((c) => ({ record_id: c.record.id, owner_id: c.next.ownerId, fields: c.next.fields })))],
    );
  }

  const pairs = (pick: (s: SharedState) => string[], from: (c: StateChange) => SharedState, to: (c: StateChange) => SharedState) =>
    real.flatMap((c) => pick(from(c)).filter((v) => !pick(to(c)).includes(v)).map((v) => ({ record_id: c.record.id, other: v })));
  const sync = async (table: 'record_followers' | 'record_tags', column: 'user_id' | 'tag_id', pick: (s: SharedState) => string[]) => {
    const removed = pairs(pick, (c) => c.record, (c) => c.next);
    const added = pairs(pick, (c) => c.next, (c) => c.record);
    if (removed.length) {
      await db.query(
        `DELETE FROM ${table} t USING jsonb_to_recordset($3::jsonb) AS x(record_id uuid, other uuid)
         WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.record_id = x.record_id AND t.${column} = x.other`,
        [place.subAccountId, place.accountId, JSON.stringify(removed)],
      );
    }
    if (added.length) {
      await db.query(
        `INSERT INTO ${table} (sub_account_id, account_id, record_id, ${column})
         SELECT $1, $2, x.record_id, x.other FROM jsonb_to_recordset($3::jsonb) AS x(record_id uuid, other uuid)
         ON CONFLICT DO NOTHING`,
        [place.subAccountId, place.accountId, JSON.stringify(added)],
      );
    }
  };
  await sync('record_followers', 'user_id', (s) => s.followerIds);
  await sync('record_tags', 'tag_id', (s) => s.tagIds);

  const valued = real.filter((c) => !sameValue(c.record.fields, c.next.fields));
  const byKind = new Map<string, StateChange[]>();
  for (const c of valued) byKind.set(c.record.kind, [...(byKind.get(c.record.kind) ?? []), c]);
  for (const [kind, list] of byKind) {
    await reindex(db, place, kind, list.map((c) => ({ id: c.record.id, fields: c.next.fields })), await defsOf(kind));
  }

  const lines: ChangeLine[] = real.map((c) => ({
    recordKind: c.record.kind,
    recordId: c.record.id,
    before: snapshot(c.record),
    after: snapshot(c.next),
    versionBefore: c.record.version,
    versionAfter: versions.get(c.record.id) ?? c.record.version + 1,
  }));
  for (const line of lines) {
    const added = followed.get(line.recordId);
    if (added) FOLLOW_ONS.set(line, added);
  }
  return lines;
}

interface FollowOn {
  followers: readonly string[];
  ownerId: string | null;
}

const FOLLOW_ONS = new WeakMap<ChangeLine, FollowOn>();

async function withOwnerFollowOns(db: ClientBase, place: Place, real: StateChange[]): Promise<Map<string, FollowOn>> {
  const added = new Map<string, FollowOn>();
  const changes = real
    .filter((c) => c.record.deletedAt === null && c.next.deletedAt === null && c.record.ownerId !== c.next.ownerId)
    .map((c) => ({ id: c.record.id, kind: c.record.kind, was: c.record.ownerId, ownerId: c.next.ownerId }));
  const hooks = ownerFollowers();
  if (changes.length === 0 || hooks.length === 0) return added;
  const have = new Set(real.map((c) => c.record.id));
  const wanted = new Map<string, { ownerId?: string | null; followers: Set<string> }>();
  for (const hook of hooks) {
    for (const f of await hook(db, place, changes)) {
      if (have.has(f.id)) continue;
      const want = wanted.get(f.id) ?? { followers: new Set<string>() };
      if (f.ownerId !== undefined) want.ownerId = f.ownerId;
      for (const userId of f.addFollowers ?? []) want.followers.add(userId);
      wanted.set(f.id, want);
    }
  }
  if (wanted.size === 0) return added;
  const asked = new Set([...wanted.values()].flatMap((w) => [...w.followers, ...(typeof w.ownerId === 'string' ? [w.ownerId] : [])]));
  const works = new Set<string>();
  for (const userId of asked) if ((await userInSubAccount(db, place, userId)).ok) works.add(userId);
  const found = await findRecords(db, place, [...wanted.keys()], { lock: true });
  for (const [id, want] of wanted) {
    const record = found.get(id);
    if (!record || record.deletedAt !== null) continue;
    const next = stateOf(record);
    if (want.ownerId === null || (want.ownerId !== undefined && works.has(want.ownerId))) next.ownerId = want.ownerId;
    const fresh = [...want.followers].filter((userId) => works.has(userId) && userId !== next.ownerId && !next.followerIds.includes(userId)).sort();
    next.followerIds = [...next.followerIds, ...fresh].sort();
    if (sameValue(stateOf(record), next)) continue;
    real.push({ record, next });
    const ownerId = next.ownerId !== null && next.ownerId !== record.ownerId ? next.ownerId : null;
    if (fresh.length || ownerId !== null) added.set(id, { followers: fresh, ownerId });
  }
  return added;
}

export function followOnFollowers(lines: readonly ChangeLine[]): { recordKind: string; recordId: string; userId: string }[] {
  return lines.flatMap((line) => (FOLLOW_ONS.get(line)?.followers ?? []).map((userId) => ({ recordKind: line.recordKind, recordId: line.recordId, userId })));
}

export function followOnOwners(lines: readonly ChangeLine[]): { recordKind: string; recordId: string; userId: string }[] {
  return lines.flatMap((line) => {
    const userId = FOLLOW_ONS.get(line)?.ownerId ?? null;
    return userId === null ? [] : [{ recordKind: line.recordKind, recordId: line.recordId, userId }];
  });
}

export type FollowTally = Map<string, Map<string, number>>;

const OWNED = 'owner:';

function ownedKey(kind: string): string {
  return `${OWNED}${kind}`;
}

export function tallyFollowOns(tally: FollowTally, lines: readonly ChangeLine[]): void {
  const count = (userId: string, key: string) => {
    const kinds = tally.get(userId) ?? new Map<string, number>();
    kinds.set(key, (kinds.get(key) ?? 0) + 1);
    tally.set(userId, kinds);
  };
  for (const { recordKind, userId } of followOnFollowers(lines)) count(userId, recordKind);
  for (const { recordKind, userId } of followOnOwners(lines)) count(userId, ownedKey(recordKind));
}

function countedWords(kind: string, n: number): string {
  const spec = KINDS[kind];
  const word = n === 1 ? (spec?.word ?? 'Record') : (spec?.words ?? 'Records');
  return `${n} ${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

export function followSummaries(tally: FollowTally): BusinessEventInput[] {
  const listed = (parts: readonly string[]) => (parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);
  return [...tally].flatMap(([userId, kinds]) => {
    const counted = [...kinds].filter(([, n]) => n > 0);
    const followed = listed(counted.filter(([key]) => !key.startsWith(OWNED)).map(([kind, n]) => countedWords(kind, n)));
    const owned = listed(counted.filter(([key]) => key.startsWith(OWNED)).map(([key, n]) => countedWords(key.slice(OWNED.length), n)));
    if (followed === '' && owned === '') return [];
    const title = owned === '' ? `You now follow ${followed}` : followed === '' ? `You are now the owner of ${owned}` : `You are now the owner of ${owned} and follow ${followed}`;
    const made = owned === '' ? 'made you their follower' : followed === '' ? 'made you their owner' : 'made you the owner of some and a follower of others';
    return [{ type: 'records.followers.summary', schemaVersion: 1, data: { userId, notify: { userIds: [userId], kind: 'record.assigned', title, body: `A change to many Records at once (a bulk change or an import) ${made}. You will hear about changes to them.` } } }];
  });
}

async function withFollowers(db: ClientBase, place: Place, real: StateChange[]): Promise<boolean> {
  const moving = (c: StateChange) => (c.record.deletedAt === null) !== (c.next.deletedAt === null);
  let frontier = real.filter(moving);
  if (frontier.length === 0) return false;
  const hooks = trashFollowers();
  const have = new Set(real.map((c) => c.record.id));
  while (frontier.length && hooks.length) {
    const moved = frontier.map((c) => ({ id: c.record.id, kind: c.record.kind, was: c.record.deletedAt, deletedAt: c.next.deletedAt }));
    const wanted = new Map<string, string | null>();
    for (const hook of hooks) for (const f of (await hook?.(db, place, moved)) ?? []) if (!have.has(f.id)) wanted.set(f.id, f.deletedAt);
    if (wanted.size === 0) break;
    const found = await findRecords(db, place, [...wanted.keys()], { lock: true });
    const added: StateChange[] = [];
    for (const [id, deletedAt] of wanted) {
      const record = found.get(id);
      have.add(id);
      if (!record || (record.deletedAt === null) === (deletedAt === null)) continue;
      added.push({ record, next: { ...stateOf(record), deletedAt } });
    }
    for (const item of added) real.push(item);
    frontier = added;
  }
  return true;
}

export async function restoreState(db: ClientBase, place: Place, record: RecordInfo, next: SharedState): Promise<number> {
  const defs = await loadFields(db, place, record.kind);
  const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs), { follow: false });
  return lines[0]?.versionAfter ?? (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
}

export function recordLines(context: ToolContext, lines: readonly ChangeLine[], tally?: FollowTally): void {
  for (const line of lines) context.activity.change(line);
  if (tally) {
    tallyFollowOns(tally, lines);
    return;
  }
  const tell = (type: string, to: { recordKind: string; recordId: string; userId: string }) =>
    context.activity.event({ type, schemaVersion: 1, recordKind: to.recordKind, recordId: to.recordId, data: { userId: to.userId, recordId: to.recordId, kind: to.recordKind } });
  for (const to of followOnOwners(lines)) tell('records.owner.assigned', to);
  for (const to of followOnFollowers(lines)) tell('records.follower.added', to);
}

export function recordFollowOns(context: ToolContext, lines: readonly ChangeLine[], own: Iterable<string>, tally?: FollowTally): void {
  const mine = new Set(own);
  recordLines(context, lines.filter((line) => !mine.has(line.recordId)), tally);
}
