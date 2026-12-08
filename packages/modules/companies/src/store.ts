// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  bumpVersions,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  lockRecords,
  rows,
  saveStates,
  setAttachments,
  stateOf,
  tagOut,
  tagsByIds,
  valuesByKey,
  type Attachments,
  type FieldDef,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type SharedState,
  rowSnapshot,
} from '@mados/record-core';
import type { RecordVisibility, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { Company } from './schemas.ts';
import type { CompanyAddress } from './values.ts';
import { databaseNow } from '@mados/db';

export const KIND = 'company';

export interface Typed {
  name: string;
  domain: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  address: CompanyAddress | null;
  autoCreated: boolean;
}

export interface CompanyRow extends Typed {
  id: string;
  trashedWith: string[];
}

export type CompanyOut = z.input<typeof Company>;

interface DbRow {
  id: string;
  name: string;
  domain: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  address: CompanyAddress | null;
  auto_created: boolean;
  trashed_with: string[];
}

const COLUMNS = 'id, name, domain, phone, email, city, address, auto_created, trashed_with';

const toRow = (row: DbRow): CompanyRow => ({
  id: row.id,
  name: row.name,
  domain: row.domain,
  phone: row.phone,
  email: row.email,
  city: row.city,
  address: row.address,
  autoCreated: row.auto_created,
  trashedWith: row.trashed_with,
});

export function typedOf(row: Typed): Typed {
  return {
    name: row.name,
    domain: row.domain,
    phone: row.phone,
    email: row.email,
    city: row.city,
    address: row.address === null ? null : { ...row.address, lines: [...row.address.lines] },
    autoCreated: row.autoCreated,
  };
}

export async function loadRows(db: ClientBase, place: Place, ids: readonly string[], lock = false): Promise<Map<string, CompanyRow>> {
  const out = new Map<string, CompanyRow>();
  if (ids.length === 0) return out;
  const found = await rows<DbRow>(
    db,
    `SELECT ${COLUMNS} FROM companies WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of found) out.set(row.id, toRow(row));
  return out;
}

export async function insertCompanies(db: ClientBase, place: Place, companies: readonly { id: string; typed: Typed }[]): Promise<void> {
  if (companies.length === 0) return;
  const ids = companies.map((c) => c.id);
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) SELECT $1, $2, '${KIND}', unnest($3::uuid[])`, [place.subAccountId, place.accountId, ids]);
  await db.query(
    `INSERT INTO companies (sub_account_id, account_id, id, name, domain, phone, email, city, address, auto_created)
     SELECT $1, $2, x.id, x.name, x.domain, x.phone, x.email, x.city, x.address, x.auto_created
     FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, name text, domain text, phone text, email text, city text, address jsonb, auto_created boolean)`,
    [
      place.subAccountId,
      place.accountId,
      JSON.stringify(
        companies.map(({ id, typed: t }) => ({ id, name: t.name, domain: t.domain, phone: t.phone, email: t.email, city: t.city, address: t.address, auto_created: t.autoCreated })),
      ),
    ],
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) SELECT $1, $2, unnest($3::uuid[]), '${KIND}'`, [place.subAccountId, place.accountId, ids]);
}

export async function writeTyped(db: ClientBase, place: Place, id: string, t: Typed): Promise<void> {
  await db.query(
    `UPDATE companies SET name = $4, domain = $5, phone = $6, email = $7, city = $8, address = $9, auto_created = $10
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, id, t.name, t.domain, t.phone, t.email, t.city, t.address === null ? null : JSON.stringify(t.address), t.autoCreated],
  );
}

export interface CompanyState {
  typed: Typed;
  shared: SharedState;
  version: number;
  attached?: Attachments;
}

export function companySnapshot(state: Omit<CompanyState, 'version'>): JsonObject {
  return rowSnapshot('public.companies', json({ ...state.typed, ...stateOf(state.shared), ...(state.attached ? { attached: state.attached } : {}) }));
}

export function logCompany(context: ToolContext, id: string, before: CompanyState | null, after: CompanyState): void {
  context.activity.change({
    recordKind: KIND,
    recordId: id,
    before: before === null ? null : companySnapshot(before),
    after: companySnapshot(after),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function emptyState(): SharedState {
  return { ownerId: null, followerIds: [], tagIds: [], fields: {}, deletedAt: null };
}

async function contactCounts(db: ClientBase, place: Place, ids: readonly string[], visibility: RecordVisibility): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  if (visibility.onlyAssigned && visibility.viewerId === null) return out;
  const seen = visibility.onlyAssigned
    ? `AND (EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = o.sub_account_id AND s.account_id = o.account_id AND s.record_id = o.id AND s.owner_id = $4::uuid)
            OR EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = o.sub_account_id AND f.account_id = o.account_id AND f.record_id = o.id AND f.user_id = $4::uuid))`
    : 'AND $4::uuid IS NULL';
  const found = await rows<{ id: string; n: string }>(
    db,
    `SELECT c.id, count(DISTINCT o.id) AS n FROM unnest($3::uuid[]) AS c(id)
     JOIN record_links l ON l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL AND (l.from_id = c.id OR l.to_id = c.id)
     JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id
       AND o.id = CASE WHEN l.from_id = c.id THEN l.to_id ELSE l.from_id END AND o.kind = 'contact' AND o.deleted_at IS NULL ${seen}
     GROUP BY c.id`,
    [place.subAccountId, place.accountId, [...ids], visibility.onlyAssigned ? visibility.viewerId : null],
  );
  for (const row of found) out.set(row.id, Number(row.n));
  return out;
}

const STANDARD_COLUMNS = ['name', 'domain', 'phone', 'email', 'city', 'ownerId', 'followerIds', 'createdAt', 'contactCount'] as const;

const KEPT = new Set(['id', 'version', 'ownerId', 'followerIds', 'tags', 'fields', 'autoCreated', 'contactCount', 'createdAt', 'deletedAt']);

export function hiddenOwn(hidden: ReadonlySet<string>): Set<string> {
  return new Set([...hidden].filter((key) => !KEPT.has(key)));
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

export function companyOut(
  record: RecordInfo,
  row: CompanyRow,
  defs: readonly FieldDef[],
  hidden: ReadonlySet<string>,
  tags: Map<string, ReturnType<typeof tagOut>>,
  contactCount: number,
  extra: Record<string, unknown> = {},
  columns: readonly string[] = [],
): CompanyOut {
  const fields = valuesByKey(defs, record.fields, hidden);
  const standard: Record<string, unknown> = withoutHidden({ ...typedOf(row), ownerId: record.ownerId, followerIds: record.followerIds, createdAt: record.createdAt, contactCount }, hidden);
  for (const column of columns) if ((STANDARD_COLUMNS as readonly string[]).includes(column) && column in standard && !(column in fields)) fields[column] = standard[column] ?? null;
  Object.assign(fields, extra);
  return withoutHidden<CompanyOut>(
    {
      id: record.id,
      version: record.version,
      name: row.name,
      domain: row.domain,
      phone: row.phone,
      email: row.email,
      city: row.city,
      address: row.address,
      ownerId: record.ownerId,
      followerIds: record.followerIds,
      tags: record.tagIds.flatMap((id) => {
        const tag = tags.get(id);
        return tag ? [tag] : [];
      }),
      fields,
      autoCreated: row.autoCreated,
      contactCount,
      createdAt: record.createdAt,
      deletedAt: record.deletedAt,
    },
    hidden,
  );
}

export async function readCompanies(
  db: ClientBase,
  place: Place,
  ids: readonly string[],
  visibility: RecordVisibility,
  options: { columns?: readonly string[]; extra?: Map<string, Record<string, unknown>> } = {},
): Promise<CompanyOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const companyRows = await loadRows(db, place, ids);
  const defs = await loadFields(db, place, KIND);
  const hidden = hiddenKeys(defs, visibility);
  const tagIds = [...new Set([...records.values()].flatMap((r) => r.tagIds))];
  const tags = new Map((await tagsByIds(db, place, tagIds)).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
  const counts = await contactCounts(db, place, ids, visibility);
  return ids.flatMap((id) => {
    const record = records.get(id);
    const row = companyRows.get(id);
    return record && row && record.kind === KIND
      ? [companyOut(record, row, defs, hidden, tags, counts.get(id) ?? 0, options.extra?.get(id) ?? {}, options.columns ?? [])]
      : [];
  });
}

export async function readCompany(db: ClientBase, place: Place, id: string, visibility: RecordVisibility): Promise<CompanyOut> {
  const [out] = await readCompanies(db, place, [id], visibility);
  if (!out) throw new Error(`the Company ${id} has no row`);
  return out;
}

export function describeTyped(typed: Typed, hidden: ReadonlySet<string> = new Set()): string {
  const t: Partial<Typed> = withoutHidden(typed, hidden);
  const parts = [
    t.name ?? null,
    t.domain ? `domain ${t.domain}` : null,
    t.phone ? `phone ${t.phone}` : null,
    t.email ? `email ${t.email}` : null,
    t.city ? `city ${t.city}` : null,
    t.address ? `address ${[...t.address.lines, t.address.postalCode, t.address.region, t.address.country].filter((p) => p).join(', ')}` : null,
  ];
  return parts.filter((p) => p !== null).join('; ');
}

type Snapshot = Typed & Partial<SharedState> & { attached?: Attachments };

function isSnapshot(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && typeof (value as { name?: unknown }).name === 'string' && 'domain' in value;
}

async function putShared(db: ClientBase, place: Place, record: RecordInfo, next: SharedState): Promise<number> {
  const defs = await loadFields(db, place, KIND);
  const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs), { owners: false });
  return lines[0]?.versionAfter ?? (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
}

export const companyUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, recordId) {
    return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
  },
  async restore(db, place, recordId, state) {
    const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
    if (!record) throw new Error(`the Company ${recordId} is gone`);
    if (state === null) return { version: await putShared(db, place, record, { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }) };
    if (!isSnapshot(state)) throw new Error(`a company line of ${recordId} holds no Company`);
    const { attached, ownerId, followerIds, tagIds, fields, deletedAt, ...rest } = state;
    await writeTyped(db, place, recordId, typedOf(rest));
    if (attached) await setAttachments(db, place, recordId, attached);
    const shared: SharedState = {
      ownerId: ownerId === undefined ? record.ownerId : ownerId,
      followerIds: followerIds ?? record.followerIds,
      tagIds: tagIds ?? record.tagIds,
      fields: fields ?? record.fields,
      deletedAt: deletedAt === undefined ? null : deletedAt,
    };
    return { version: await putShared(db, place, record, shared) };
  },
  async describe(db, place, recordId, visibility) {
    const row = (await loadRows(db, place, [recordId])).get(recordId);
    return row ? `it is now ${describeTyped(row, hiddenKeys(await loadFields(db, place, KIND), visibility))}` : 'it is gone';
  },
};
