// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { invalid, json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';

export const KINDS = {
  calendar: 'calendar',
  resource: 'calendar-resource',
  schedule: 'calendar-schedule',
  status: 'booking-status',
  group: 'calendar-group',
  menu: 'calendar-menu',
  link: 'calendar-link',
  connection: 'calendar-connection',
  clash: 'calendar-clash',
  export: 'booking-export',
  block: 'calendar-block',
} as const;
export type ObjectKind = (typeof KINDS)[keyof typeof KINDS];

export const SLUG_PREFIX: Partial<Record<ObjectKind, string>> = { calendar: 'c', 'calendar-group': 'g', 'calendar-menu': 'm', 'calendar-link': 'l' };

export interface Obj<T> {
  id: string;
  kind: ObjectKind;
  slug: string | null;
  data: T;
  version: number;
  createdAt: Date;
  deletedAt: Date | null;
}

interface Row {
  id: string;
  kind: ObjectKind;
  slug: string | null;
  data: unknown;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'id, kind, slug, data, version, created_at, deleted_at';

function toObj<T>(row: Row): Obj<T> {
  return { id: row.id, kind: row.kind, slug: row.slug, data: row.data as T, version: Number(row.version), createdAt: row.created_at, deletedAt: row.deleted_at };
}

export function newSlug(kind: ObjectKind): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(24);
  let text = '';
  for (const byte of bytes) text += alphabet[byte % alphabet.length];
  return `${SLUG_PREFIX[kind] ?? 'x'}-${text}`;
}

export async function findObject<T>(db: ClientBase, place: Place, kind: ObjectKind, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Obj<T> | null> {
  const row = await one<Row>(
    db,
    `SELECT ${COLUMNS} FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = $4 ${options.lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, kind, id],
  );
  if (!row) return null;
  const obj = toObj<T>(row);
  if (obj.deletedAt !== null && !options.trash) return null;
  return obj;
}

export async function getObject<T>(db: ClientBase, place: Place, kind: ObjectKind, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Obj<T>> {
  const obj = await findObject<T>(db, place, kind, id, options);
  if (!obj) throw notFound();
  return obj;
}

export async function findBySlug<T>(db: ClientBase, place: Place, slug: string): Promise<Obj<T> | null> {
  const row = await one<Row>(db, `SELECT ${COLUMNS} FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3`, [
    place.subAccountId,
    place.accountId,
    slug,
  ]);
  return row ? toObj<T>(row) : null;
}

export async function listObjects<T>(db: ClientBase, place: Place, kind: ObjectKind, options: { trash?: boolean; ids?: readonly string[] } = {}): Promise<Obj<T>[]> {
  const found = await rows<Row>(
    db,
    `SELECT ${COLUMNS} FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3
       AND ${options.trash === undefined ? 'true' : options.trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'}
       AND ($4::uuid[] IS NULL OR id = ANY ($4::uuid[]))
     ORDER BY created_at, id`,
    [place.subAccountId, place.accountId, kind, options.ids === undefined ? null : [...options.ids]],
  );
  return found.map((row) => toObj<T>(row));
}

export async function insertObject<T>(db: ClientBase, place: Place, kind: ObjectKind, id: string, data: T, slug: string | null = null): Promise<Obj<T>> {
  const row = await one<Row>(
    db,
    `INSERT INTO calendar_objects (sub_account_id, account_id, kind, id, slug, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, kind, id, slug, JSON.stringify(data)],
  );
  if (!row) throw new Error('a new calendar object came back empty');
  if (slug !== null) await addPublicToken(db, { kind: PAGE_TOKEN, value: slug });
  if (kind === KINDS.calendar) await addPublicToken(db, { kind: CALENDAR_TOKEN, value: id });
  return toObj<T>(row);
}

export const PAGE_TOKEN = 'calendars.page';
export const CALENDAR_TOKEN = 'calendars.calendar';

export async function saveObject<T>(db: ClientBase, place: Place, obj: Obj<T>, data: T, deletedAt: Date | null = obj.deletedAt): Promise<Obj<T>> {
  const row = await one<Row>(
    db,
    `UPDATE calendar_objects SET data = $4::jsonb, deleted_at = $5, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
    [place.subAccountId, place.accountId, obj.id, JSON.stringify(data), deletedAt],
  );
  if (!row) throw notFound();
  return toObj<T>(row);
}

export function stateOf(obj: Obj<unknown>): Record<string, unknown> {
  return { ...(obj.data as Record<string, unknown>), deletedAt: obj.deletedAt === null ? null : obj.deletedAt.toISOString() };
}

export function logObject(context: ToolContext, before: Obj<unknown> | null, after: Obj<unknown>): void {
  context.activity.change({
    recordKind: after.kind,
    recordId: after.id,
    before: before === null ? null : json(stateOf(before)),
    after: json(stateOf(after)),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export const objectUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    if (state === null || state === undefined) {
      const row = await one<{ version: string }>(
        db,
        `UPDATE calendar_objects SET deleted_at = coalesce(deleted_at, now()), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
        [place.subAccountId, place.accountId, id],
      );
      return { version: Number(row?.version ?? 0) };
    }
    const { deletedAt, ...data } = state as Record<string, unknown>;
    const row = await one<{ version: string; kind: string }>(
      db,
      `UPDATE calendar_objects SET data = $4::jsonb, deleted_at = $5, version = version + 1
       WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version, kind`,
      [place.subAccountId, place.accountId, id, JSON.stringify(data), typeof deletedAt === 'string' ? deletedAt : null],
    );
    if (row?.kind === KINDS.calendar) await restorePageSlug(db, place, id, typeof data['customSlug'] === 'string' ? data['customSlug'] : null);
    return { version: Number(row?.version ?? 0) };
  },
  async describe(db, place, id) {
    const row = await one<{ name: string | null }>(db, "SELECT data->>'name' AS name FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
      place.subAccountId,
      place.accountId,
      id,
    ]);
    return row?.name ? `it is now "${row.name}"` : '';
  },
};

export async function claimPageSlug(db: ClientBase, calendarId: string, slug: string | null): Promise<{ taken: boolean; suggestion: string | null }> {
  const row = await one<{ taken: boolean; suggestion: string | null }>(db, 'SELECT taken, suggestion FROM calendars_page_slug_claim($1, $2)', [calendarId, slug]);
  return { taken: row?.taken === true, suggestion: row?.suggestion ?? null };
}

async function restorePageSlug(db: ClientBase, place: Place, calendarId: string, slug: string | null): Promise<void> {
  const now = await one<{ slug: string }>(db, 'SELECT slug FROM calendar_page_slugs WHERE sub_account_id = $1 AND account_id = $2 AND calendar_id = $3 AND current', [
    place.subAccountId,
    place.accountId,
    calendarId,
  ]);
  if ((now?.slug ?? null) === slug) return;
  const claim = await claimPageSlug(db, calendarId, slug);
  if (claim.taken) throw invalid('customSlug', `The custom link ${slug ?? ''} was taken in this Brand since, so it cannot be put back.`);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export async function lockKeys(db: ClientBase, keys: readonly string[]): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('calendars:' || $1, 0))`, [key]);
  }
}
