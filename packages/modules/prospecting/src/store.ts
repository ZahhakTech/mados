// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow } from '@mados/db';
import {
  defaultOwner,
  findRecords,
  json,
  loadFields,
  lockRecords,
  one,
  requireStaff,
  restoreState,
  rows,
  saveStates,
  stateOf,
  tagsByIds,
  type Place,
  type RecordUndoTarget,
  type SharedState,
  rowSnapshot,
} from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { JsonObject } from '@mados/outbox';
import type { ClientBase } from 'pg';

export const KIND = 'prospect';
export const MODULE = 'marketing';

export interface Typed {
  name: string;
  category: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  rating: number | null;
  reviewCount: number | null;
  source: { kind: 'manual' | 'provider'; provider: string | null; ref: string | null };
}

interface DbRow {
  id: string;
  name: string;
  category: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  rating: string | null;
  review_count: number | null;
  source_kind: 'manual' | 'provider';
  source_provider: string | null;
  source_ref: string | null;
  created_at: Date;
}

const COLUMNS = 'id, name, category, address, city, phone, email, website, rating::text AS rating, review_count, source_kind, source_provider, source_ref, created_at';

function typedOf(row: DbRow): Typed {
  return {
    name: row.name,
    category: row.category,
    address: row.address,
    city: row.city,
    phone: row.phone,
    email: row.email,
    website: row.website,
    rating: row.rating === null ? null : Number(row.rating),
    reviewCount: row.review_count,
    source: { kind: row.source_kind, provider: row.source_provider, ref: row.source_ref },
  };
}

export async function loadTyped(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, Typed & { createdAt: string }>> {
  const out = new Map<string, Typed & { createdAt: string }>();
  if (ids.length === 0) return out;
  const found = await rows<DbRow>(db, `SELECT ${COLUMNS} FROM prospects WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])`, [place.subAccountId, place.accountId, [...new Set(ids)]]);
  for (const row of found) out.set(row.id, { ...typedOf(row), createdAt: row.created_at.toISOString() });
  return out;
}

async function writeTyped(db: ClientBase, place: Place, id: string, t: Typed): Promise<void> {
  await db.query(
    `UPDATE prospects SET name = $4, category = $5, address = $6, city = $7, phone = $8, email = $9, website = $10, rating = $11, review_count = $12,
       source_kind = $13, source_provider = $14, source_ref = $15, updated_at = now()
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, id, t.name, t.category, t.address, t.city, t.phone, t.email, t.website, t.rating, t.reviewCount, t.source.kind, t.source.provider, t.source.ref],
  );
}

function snapshot(typed: Typed, shared: SharedState): JsonObject {
  return rowSnapshot('public.prospects', json({ ...typed, ...stateOf(shared) }));
}

function emptyState(): SharedState {
  return { ownerId: null, followerIds: [], tagIds: [], fields: {}, deletedAt: null };
}

export async function prospectWithRef(db: ClientBase, place: Place, provider: string, ref: string): Promise<{ id: string; name: string } | null> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`prospects.ref:${place.subAccountId}:${provider}:${ref}`]);
  const found = await one<{ id: string; name: string }>(
    db,
    `SELECT p.id, p.name FROM prospects p JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.source_provider = $3 AND p.source_ref = $4 AND r.deleted_at IS NULL LIMIT 1`,
    [place.subAccountId, place.accountId, provider, ref],
  );
  return found ?? null;
}

export async function prospectNamed(db: ClientBase, place: Place, name: string, city: string | null): Promise<{ id: string; name: string } | null> {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`prospects.name:${place.subAccountId}:${name.trim().toLowerCase()}:${(city ?? '').trim().toLowerCase()}`]);
  const found = await one<{ id: string; name: string }>(
    db,
    `SELECT p.id, p.name FROM prospects p JOIN records r ON r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.id
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.name_folded = lower($3) AND coalesce(p.city_folded, '') = lower(coalesce($4, '')) AND r.deleted_at IS NULL LIMIT 1`,
    [place.subAccountId, place.accountId, name.trim(), city === null ? null : city.trim()],
  );
  return found ?? null;
}

export async function addProspect(context: ToolContext, db: ClientBase, place: Place, typed: Typed, ownerId: string | undefined): Promise<string> {
  if (ownerId !== undefined) await requireStaff(db, place, ownerId, 'ownerId');
  const id = uuidv7();
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(
    `INSERT INTO prospects (sub_account_id, account_id, id, name, category, address, city, phone, email, website, rating, review_count, source_kind, source_provider, source_ref)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [place.subAccountId, place.accountId, id, typed.name, typed.category, typed.address, typed.city, typed.phone, typed.email, typed.website, typed.rating, typed.reviewCount, typed.source.kind, typed.source.provider, typed.source.ref],
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${KIND}')`, [place.subAccountId, place.accountId, id]);
  const shared = emptyState();
  shared.ownerId = ownerId ?? defaultOwner(context);
  let version = 1;
  if (shared.ownerId !== null) {
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error('a new prospect has no identity row');
    const defs = await loadFields(db, place, KIND);
    const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
    version = lines[0]?.versionAfter ?? version;
  }
  context.activity.change({ recordKind: KIND, recordId: id, before: null, after: snapshot(typed, shared), versionBefore: null, versionAfter: version });
  context.activity.event({ type: 'prospects.created', schemaVersion: 1, recordKind: KIND, recordId: id, data: { prospectId: id, source: typed.source.kind } });
  return id;
}

export interface ProspectOut {
  id: string;
  name: string;
  category: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  rating: number | null;
  reviewCount: number | null;
  source: { kind: 'manual' | 'provider'; provider: string | null; ref: string | null };
  ownerId: string | null;
  tags: string[];
  version: number;
  createdAt: string;
}

export async function readProspects(db: ClientBase, place: Place, ids: readonly string[]): Promise<ProspectOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const typed = await loadTyped(db, place, ids);
  const tagIds = [...new Set([...records.values()].flatMap((r) => r.tagIds))];
  const tags = new Map((await tagsByIds(db, place, tagIds)).filter((t) => t.deletedAt === null).map((t) => [t.id, t.name]));
  return ids.flatMap((id) => {
    const record = records.get(id);
    const t = typed.get(id);
    if (!record || !t || record.kind !== KIND) return [];
    const { createdAt, ...own } = t;
    return [{ id, ...own, ownerId: record.ownerId, tags: record.tagIds.flatMap((tag) => tags.get(tag) ?? []), version: record.version, createdAt }];
  });
}

type Snapshot = Typed & Partial<SharedState>;

function isSnapshot(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && typeof (value as { name?: unknown }).name === 'string' && 'source' in value;
}

export const prospectUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, recordId) {
    return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
  },
  async restore(db, place, recordId, state) {
    const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
    if (!record) throw new Error(`the prospect ${recordId} is gone`);
    if (state === null) return { version: await restoreState(db, place, record, { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }) };
    if (!isSnapshot(state)) throw new Error(`a prospect line of ${recordId} holds no prospect`);
    const { ownerId, followerIds, tagIds, fields, deletedAt, ...typed } = state;
    await writeTyped(db, place, recordId, typed);
    const shared: SharedState = {
      ownerId: ownerId === undefined ? record.ownerId : ownerId,
      followerIds: followerIds ?? record.followerIds,
      tagIds: tagIds ?? record.tagIds,
      fields: fields ?? record.fields,
      deletedAt: deletedAt === undefined ? null : deletedAt,
    };
    return { version: await restoreState(db, place, record, shared) };
  },
};
