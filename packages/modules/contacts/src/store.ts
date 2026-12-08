// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  bumpVersions,
  contactDisplayName,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  lockRecords,
  lockRoom,
  planRoom,
  PLAN_ROOM_CHECK,
  rows,
  saveStates,
  setAttachments,
  stateOf,
  type SharedState,
  tagOut,
  tagsByIds,
  valuesByKey,
  type Attachments,
  type FieldDef,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type RestoredMany,
  type UndoLine,
  rowSnapshot,
} from '@mados/record-core';
import type { RecordVisibility, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { AttributionValue, Contact as ContactShape } from './schemas.ts';
import { heldMessage, holders, loadSettings, lockValues } from './rules.ts';
import { moveScoreEvents, moveScoreEventsBack, readScore, scoreIn, scoreSnapshot, takeBack } from './score.ts';
import type { ContactValue, PostalAddress, ValueKind } from './values.ts';
import type { EmailStatus } from './verifier.ts';
import { databaseNow } from '@mados/db';
import { withOtherForms } from '@mados/shared';

export const KIND = 'contact';

export interface Typed {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  emails: ContactValue[];
  phones: ContactValue[];
  handles: ContactHandle[];
  type: 'lead' | 'customer';
  city: string | null;
  companyName: string | null;
  dateOfBirth: string | null;
  photoFileId: string | null;
  address: PostalAddress | null;
  timeZone: string | null;
  source: string | null;
  dnd: string[];
}

export interface ContactHandle {
  channel: string;
  value: string;
}

export const handleKey = (h: ContactHandle) => `${h.channel}:${h.value}`;

export interface ContactRow extends Typed {
  id: string;
  erasedAt: string | null;
  lastActivityAt: string | null;
  attribution: AttributionValue | null;
  emailStatus: EmailStatus | null;
  emailCheckedAt: string | null;
  engagementScore: number;
}

export type ContactOut = z.input<typeof ContactShape>;

interface DbRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  emails: ContactValue[];
  phones: ContactValue[];
  handles: ContactHandle[];
  type: 'lead' | 'customer';
  city: string | null;
  company_name: string | null;
  date_of_birth: string | null;
  photo_file_id: string | null;
  address: PostalAddress | null;
  time_zone: string | null;
  source: string | null;
  dnd: string[];
  engagement_score: number;
  erased_at: Date | null;
  last_activity_at: Date | null;
  attribution: AttributionValue | null;
  email_status: EmailStatus | null;
  email_checked_at: Date | null;
}

const COLUMNS = `id, first_name, last_name, email, phone, emails, phones, handles, type, city, company_name, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
  photo_file_id, address, time_zone, source, dnd, erased_at, last_activity_at, attribution, email_status, email_checked_at,
  coalesce((SELECT s.score FROM contact_scores s WHERE s.sub_account_id = contacts.sub_account_id AND s.account_id = contacts.account_id AND s.contact_id = contacts.id), 0) AS engagement_score`;

function toRow(row: DbRow): ContactRow {
  return {
    id: row.id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    emails: row.emails,
    phones: row.phones,
    handles: row.handles,
    type: row.type,
    city: row.city,
    companyName: row.company_name,
    dateOfBirth: row.date_of_birth,
    photoFileId: row.photo_file_id,
    address: row.address,
    timeZone: row.time_zone,
    source: row.source,
    dnd: row.dnd,
    engagementScore: row.engagement_score,
    erasedAt: row.erased_at?.toISOString() ?? null,
    lastActivityAt: row.last_activity_at?.toISOString() ?? null,
    attribution: row.attribution,
    emailStatus: row.email_status,
    emailCheckedAt: row.email_checked_at?.toISOString() ?? null,
  };
}

export function typedOf(row: ContactRow): Typed {
  return {
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
    phone: row.phone,
    emails: row.emails.map((v) => ({ ...v })),
    phones: row.phones.map((v) => ({ ...v })),
    handles: row.handles.map((v) => ({ ...v })),
    type: row.type,
    city: row.city,
    companyName: row.companyName,
    dateOfBirth: row.dateOfBirth,
    photoFileId: row.photoFileId,
    address: row.address,
    timeZone: row.timeZone,
    source: row.source,
    dnd: [...row.dnd],
  };
}

export async function loadRows(db: ClientBase, place: Place, ids: readonly string[], lock = false): Promise<Map<string, ContactRow>> {
  const out = new Map<string, ContactRow>();
  if (ids.length === 0) return out;
  const found = await rows<DbRow>(
    db,
    `SELECT ${COLUMNS} FROM contacts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of found) out.set(row.id, toRow(row));
  return out;
}

function params(place: Place, id: string, t: Typed): unknown[] {
  return [
    place.subAccountId,
    place.accountId,
    id,
    t.firstName?.trim() ? t.firstName : null,
    t.lastName,
    t.email,
    t.phone,
    JSON.stringify(t.emails),
    JSON.stringify(t.phones),
    t.type,
    t.city,
    t.companyName,
    t.dateOfBirth,
    t.photoFileId,
    t.address === null ? null : JSON.stringify(t.address),
    t.timeZone,
    t.source,
    t.dnd,
    JSON.stringify(t.handles),
  ];
}

export async function insertContact(db: ClientBase, place: Place, id: string, t: Typed): Promise<void> {
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(
    `INSERT INTO contacts (sub_account_id, account_id, id, first_name, last_name, email, phone, emails, phones, type, city, company_name,
       date_of_birth, photo_file_id, address, time_zone, source, dnd, handles)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    params(place, id, t),
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${KIND}')`, [place.subAccountId, place.accountId, id]);
  await syncValues(db, place, [{ id, ...t }]);
}

export async function writeTyped(db: ClientBase, place: Place, id: string, t: Typed): Promise<void> {
  await db.query(
    `UPDATE contacts SET first_name = $4, last_name = $5, email = $6, phone = $7, emails = $8, phones = $9, type = $10, city = $11,
       company_name = $12, date_of_birth = $13, photo_file_id = $14, address = $15, time_zone = $16, source = $17, dnd = $18, handles = $19
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    params(place, id, t),
  );
  await syncValues(db, place, [{ id, ...t }]);
}

export async function syncValues(db: ClientBase, place: Place, contacts: readonly (Pick<Typed, 'emails' | 'phones'> & Partial<Pick<Typed, 'handles'>> & { id: string })[]): Promise<void> {
  if (contacts.length === 0) return;
  await db.query('DELETE FROM contact_values WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    contacts.map((c) => c.id),
  ]);
  const values = contacts.flatMap((c) => [
    ...c.emails.map((v) => ({ kind: 'email', value: v.value, contact_id: c.id })),
    ...c.phones.map((v) => ({ kind: 'phone', value: v.value, contact_id: c.id })),
    ...(c.handles ?? []).map((h) => ({ kind: 'handle', value: handleKey(h), contact_id: c.id })),
  ]);
  if (values.length === 0) return;
  await db.query(
    `INSERT INTO contact_values (sub_account_id, account_id, kind, value, contact_id)
     SELECT $1, $2, x.kind, x.value, x.contact_id FROM jsonb_to_recordset($3::jsonb) AS x(kind text, value text, contact_id uuid)
     ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, JSON.stringify(values)],
  );
}

export interface ContactState {
  typed: Typed;
  shared: SharedState;
  version: number;
  attached?: Attachments;
  score?: number;
}

export function contactSnapshot(state: Omit<ContactState, 'version'>): JsonObject {
  const shared = stateOf(state.shared);
  return rowSnapshot('public.contacts', json({ ...state.typed, ...shared, ...(state.attached ? { attached: state.attached } : {}), ...(state.score === undefined ? {} : scoreSnapshot(state.score)) }));
}

export function logContact(context: ToolContext, id: string, before: ContactState | null, after: ContactState): void {
  context.activity.change({
    recordKind: KIND,
    recordId: id,
    before: before === null ? null : contactSnapshot(before),
    after: contactSnapshot(after),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function emptyState(): SharedState {
  return { ownerId: null, followerIds: [], tagIds: [], fields: {}, deletedAt: null };
}

const KEPT = new Set(['id', 'version', 'ownerId', 'followerIds', 'tags', 'fields', 'createdAt', 'deletedAt', 'lastActivityAt', 'attribution']);

export function hiddenOwn(hidden: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const key of withOtherForms(hidden)) if (!KEPT.has(key)) out.add(key);
  return out;
}

export function refuseHidden(input: object, hidden: ReadonlySet<string>, path = ''): void {
  const unseen = hiddenOwn(hidden);
  for (const [key, value] of Object.entries(input)) if (value !== undefined && unseen.has(key)) throw invalid(`${path}${key}`, `There is no field "${key}".`);
}

export function withoutHidden<T extends object>(value: T, hidden: ReadonlySet<string>): T {
  const gone = hiddenOwn(hidden);
  if (gone.size === 0) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !gone.has(key))) as T;
}

export function contactOut(record: RecordInfo, row: ContactRow, defs: readonly FieldDef[], hidden: ReadonlySet<string>, tagNames: Map<string, ReturnType<typeof tagOut>>, columns: readonly string[] = []): ContactOut {
  const fields = valuesByKey(defs, record.fields, hidden);
  const standard: Record<string, unknown> = withoutHidden({ ...typedOf(row), ownerId: record.ownerId, followerIds: record.followerIds, createdAt: record.createdAt, lastActivityAt: row.lastActivityAt, emailStatus: row.emailStatus, emailCheckedAt: row.emailCheckedAt }, hidden);
  for (const column of columns) if (column in standard && !(column in fields)) fields[column] = standard[column] ?? null;
  return withoutHidden<ContactOut>(
    {
      id: record.id,
      version: record.version,
      firstName: row.firstName,
      lastName: row.lastName,
      email: row.email,
      phone: row.phone,
      emails: row.emails,
      phones: row.phones,
      handles: row.handles,
      type: row.type,
      city: row.city,
      companyName: row.companyName,
      dateOfBirth: row.dateOfBirth,
      photoFileId: row.photoFileId,
      address: row.address,
      timeZone: row.timeZone,
      source: row.source,
      dnd: row.dnd as NonNullable<ContactOut['dnd']>,
      engagementScore: row.engagementScore,
      ownerId: record.ownerId,
      followerIds: record.followerIds,
      tags: record.tagIds.flatMap((id) => {
        const tag = tagNames.get(id);
        return tag ? [tag] : [];
      }),
      fields,
      createdAt: record.createdAt,
      deletedAt: record.deletedAt,
      lastActivityAt: row.lastActivityAt,
      attribution: row.attribution,
      emailStatus: row.emailStatus,
      emailCheckedAt: row.emailCheckedAt,
    },
    hidden,
  );
}

export async function readContacts(db: ClientBase, place: Place, ids: readonly string[], visibility: RecordVisibility, columns: readonly string[] = []): Promise<ContactOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const contactRows = await loadRows(db, place, ids);
  const defs = await loadFields(db, place, KIND);
  const hidden = hiddenKeys(defs, visibility);
  const tagIds = [...new Set([...records.values()].flatMap((r) => r.tagIds))];
  const tags = new Map((await tagsByIds(db, place, tagIds)).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
  return ids.flatMap((id) => {
    const record = records.get(id);
    const row = contactRows.get(id);
    return record && row && record.kind === KIND ? [contactOut(record, row, defs, hidden, tags, columns)] : [];
  });
}

export async function readContact(db: ClientBase, place: Place, id: string, visibility: RecordVisibility): Promise<ContactOut> {
  const [out] = await readContacts(db, place, [id], visibility);
  if (!out) throw new Error(`the Contact ${id} has no row`);
  return out;
}

export function nameOf(t: Pick<Typed, 'firstName' | 'lastName'> & Partial<Pick<Typed, 'email' | 'phone'>>): string {
  return contactDisplayName(t);
}

export function describeTyped(typed: Typed, hidden: ReadonlySet<string> = new Set()): string {
  const t: Partial<Typed> = withoutHidden(typed, hidden);
  const parts = [
    nameOf({ firstName: t.firstName ?? null, lastName: t.lastName ?? null, email: t.email ?? null, phone: t.phone ?? null }) || null,
    t.emails?.length ? `emails ${t.emails.map((v) => v.value).join(', ')}` : null,
    t.phones?.length ? `phones ${t.phones.map((v) => v.value).join(', ')}` : null,
    t.handles?.length ? `handles ${t.handles.map(handleKey).join(', ')}` : null,
    t.type ? `type ${t.type}` : null,
    t.city ? `city ${t.city}` : null,
    t.companyName ? `company ${t.companyName}` : null,
    t.dateOfBirth ? `born ${t.dateOfBirth}` : null,
  ];
  return parts.filter((p) => p !== null).join('; ');
}

type Snapshot = Typed & Partial<SharedState> & { attached?: Attachments };

function isSnapshot(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && (typeof (value as { firstName?: unknown }).firstName === 'string' || (value as { firstName?: unknown }).firstName === null) && Array.isArray((value as { emails?: unknown }).emails);
}

async function putShared(db: ClientBase, place: Place, record: RecordInfo, next: SharedState): Promise<number> {
  const defs = await loadFields(db, place, KIND);
  const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs), { owners: false });
  return lines[0]?.versionAfter ?? (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
}

interface RestoredContact {
  version: number;
  score?: { from: number; to: number };
}

async function restoreOne(db: ClientBase, place: Place, record: RecordInfo, state: unknown, was: unknown): Promise<RestoredContact> {
  if (state === null) return { version: await putShared(db, place, record, { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }) };
  if (!isSnapshot(state)) throw new Error(`a contact line of ${record.id} holds no Contact`);
  const { attached, ownerId, followerIds, tagIds, fields, deletedAt, ...own } = state;
  const typed: Typed = { ...own, handles: (own as Partial<Typed>).handles ?? [] };
  await writeTyped(db, place, record.id, typed);
  if (attached) await setAttachments(db, place, record.id, attached);
  let score: RestoredContact['score'];
  if (scoreIn(state) !== null && (await loadRows(db, place, [record.id])).get(record.id)?.erasedAt === null) {
    const back = await takeBack(db, place, record.id, state, was);
    const now = back === null ? await readScore(db, place, record.id) : null;
    score = back === null ? { from: now ?? 0, to: now ?? 0 } : { from: back.from.score, to: back.to.score };
  }
  const shared: SharedState = {
    ownerId: ownerId === undefined ? record.ownerId : ownerId,
    followerIds: followerIds ?? record.followerIds,
    tagIds: tagIds ?? record.tagIds,
    fields: fields ?? record.fields,
    deletedAt: deletedAt === undefined ? null : deletedAt,
  };
  const version = await putShared(db, place, record, shared);
  return score === undefined ? { version } : { version, score };
}

function putOf(restored: RestoredContact, state: unknown, was: unknown): { before: JsonObject; after: JsonObject } | undefined {
  if (restored.score === undefined || state === null || typeof state !== 'object' || was === null || typeof was !== 'object') return undefined;
  return { before: json({ ...was, ...scoreSnapshot(restored.score.from) }), after: json({ ...state, ...scoreSnapshot(restored.score.to) }) };
}

const inTrash = (state: unknown) => state !== null && typeof state === 'object' && ((state as { deletedAt?: unknown }).deletedAt ?? null) !== null;

function mergePair(items: readonly { recordId: string; state: unknown; was?: unknown }[]): { keptId: string; mergedId: string; undone: boolean } | null {
  const kept = items.filter((i) => isSnapshot(i.state) && scoreIn(i.state) !== null);
  const merged = items.filter((i) => isSnapshot(i.state) && i.state.attached !== undefined && scoreIn(i.state) === null && inTrash(i.state) !== inTrash(i.was ?? null));
  const [keep] = kept;
  const [other] = merged;
  if (kept.length !== 1 || merged.length !== 1 || !keep || !other || keep.recordId === other.recordId) return null;
  return { keptId: keep.recordId, mergedId: other.recordId, undone: !inTrash(other.state) };
}

function valuesIn(state: unknown): Set<string> {
  if (!isSnapshot(state)) return new Set();
  return new Set([...state.emails.map((v) => `email:${v.value}`), ...state.phones.map((v) => `phone:${v.value}`)]);
}

export const VALUES_HOOK = 'contact-values';

export async function lockUndoValues(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  const ours = lines.filter((l) => l.recordKind === KIND && l.before !== null && typeof l.before === 'object' && !inTrash(l.before));
  if (ours.length === 0) return;
  if ((await loadSettings(db, place)).duplicates !== 'allowed') await lockUndoContactValues(db, place, ours);
  if (ours.some((line) => line.after === null || inTrash(line.after))) await lockRoom(db, place.subAccountId, 'contact');
}

async function lockUndoContactValues(db: ClientBase, place: Place, ours: readonly UndoLine[]): Promise<void> {
  const values: { kind: ValueKind; value: string }[] = [];
  const add = (t: Pick<Typed, 'emails' | 'phones'>) => {
    for (const v of t.emails) values.push({ kind: 'email', value: v.value });
    for (const v of t.phones) values.push({ kind: 'phone', value: v.value });
  };
  for (const l of ours) if (isSnapshot(l.before)) add(l.before);
  const now = ours.filter((l) => !isSnapshot(l.before) && inTrash(l.after)).map((l) => l.recordId);
  for (const row of (await loadRows(db, place, [...new Set(now)])).values()) add(row);
  await lockValues(db, place, values);
}

export const contactUndoTarget: RecordUndoTarget = {
  includes: [PLAN_ROOM_CHECK],
  async lockVersion(db, place, recordId) {
    return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
  },
  async restore(db, place, recordId, state, was) {
    const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
    if (!record) throw new Error(`the Contact ${recordId} is gone`);
    const restored = await restoreOne(db, place, record, state, was);
    return { version: restored.version, put: putOf(restored, state, was) };
  },
  lockVersions(db, place, recordIds) {
    return lockRecords(db, place, recordIds);
  },
  async restoreMany(db, place, items) {
    const found = await findRecords(db, place, items.map((i) => i.recordId), { lock: true });
    const out = new Map<string, number | RestoredMany>();
    const made = items.filter((i) => i.state === null).flatMap((i) => {
      const record = found.get(i.recordId);
      return record ? [record] : [];
    });
    if (made.length) {
      const defs = await loadFields(db, place, KIND);
      const now = (await databaseNow(db)).toISOString();
      const lines = await saveStates(db, place, made.map((record) => ({ record, next: { ...stateOf(record), deletedAt: record.deletedAt ?? now } })), () => Promise.resolve(defs), { owners: false });
      for (const line of lines) out.set(line.recordId, line.versionAfter);
      const unchanged = made.filter((r) => !out.has(r.id)).map((r) => r.id);
      for (const [id, version] of await bumpVersions(db, place, unchanged)) out.set(id, version);
    }
    for (const item of items) {
      if (item.state === null) continue;
      const record = found.get(item.recordId);
      if (!record) throw new Error(`the Contact ${item.recordId} is gone`);
      const restored = await restoreOne(db, place, record, item.state, item.was);
      const put = putOf(restored, item.state, item.was ?? null);
      out.set(item.recordId, put === undefined ? restored.version : { version: restored.version, put });
    }
    const pair = mergePair(items);
    if (pair !== null) {
      const live = await loadRows(db, place, [pair.keptId, pair.mergedId]);
      if ([pair.keptId, pair.mergedId].every((id) => live.get(id)?.erasedAt === null)) {
        if (pair.undone) await moveScoreEventsBack(db, place, pair.keptId, pair.mergedId);
        else await moveScoreEvents(db, place, pair.mergedId, pair.keptId);
      }
    }
    return out;
  },
  async afterUndo(context, place, items) {
    const db = context.db as ClientBase;
    const ids = items.map((i) => i.recordId);
    const checkDuplicates = (await loadSettings(db, place)).duplicates !== 'allowed';
    const wasGone = (was: unknown) => was === null || inTrash(was);
    if (!checkDuplicates && !items.some((item) => wasGone(item.was))) return;
    const records = await findRecords(db, place, ids);
    let added = 0;
    for (const { recordId, was } of items) {
      const record = records.get(recordId);
      if (record) added += Number(record.deletedAt === null) - Number(!wasGone(was));
    }
    if (added > 0) {
      const room = await planRoom(context, 'contact', place.subAccountId);
      if (room.overLimit) throw invalid('entryId', `${room.message} Nothing was undone.`);
    }
    if (!checkDuplicates) return;
    const contactRows = await loadRows(db, place, ids);
    const fresh: { id: string; kind: ValueKind; value: string }[] = [];
    for (const item of items) {
      const record = records.get(item.recordId);
      const row = contactRows.get(item.recordId);
      if (!record || !row || record.deletedAt !== null || row.erasedAt !== null) continue;
      const was = item.was as { deletedAt?: unknown } | null;
      const wasLive = was !== null && typeof was === 'object' && (was.deletedAt ?? null) === null;
      const before = wasLive ? (isSnapshot(was) ? valuesIn(was) : null) : new Set<string>();
      if (before === null) continue;
      for (const v of row.emails) if (!before.has(`email:${v.value}`)) fresh.push({ id: row.id, kind: 'email', value: v.value });
      for (const v of row.phones) if (!before.has(`phone:${v.value}`)) fresh.push({ id: row.id, kind: 'phone', value: v.value });
    }
    if (fresh.length === 0) return;
    await lockValues(db, place, fresh);
    const held = await holders(db, place, fresh);
    for (const v of fresh) {
      const other = (held.get(`${v.kind}:${v.value}`) ?? []).find((id) => id !== v.id);
      if (other) {
        const row = contactRows.get(v.id);
        throw invalid('entryId', `${row ? nameOf(row) : 'A Contact'} cannot get the ${v.kind} ${v.value} back: ${await heldMessage(context, db, place, v.kind, v.value, other)} Merge the two instead.`);
      }
    }
  },
  async describe(db, place, recordId, visibility) {
    const row = (await loadRows(db, place, [recordId])).get(recordId);
    return row ? `it is now ${describeTyped(typedOf(row), hiddenKeys(await loadFields(db, place, KIND), visibility))}` : 'it is gone';
  },
};
