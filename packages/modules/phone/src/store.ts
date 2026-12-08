// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { invalid, json, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, uuidv7, type OutsideOptions, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Carrier } from './carrier.ts';

export const CARRIER_AGAIN = { again: 'checks-first' } as const satisfies OutsideOptions;

export interface Where {
  accountId: string;
  subAccountId: string | null;
}

export interface Obj<T = Record<string, unknown>> {
  id: string;
  accountId: string;
  kind: string;
  subAccountId: string | null;
  key: string | null;
  data: T;
  version: number;
  createdAt: string;
  deletedAt: string | null;
}

interface Snapshot {
  subAccountId: string | null;
  key: string | null;
  deletedAt: string | null;
  data: Record<string, unknown>;
}

interface Row {
  account_id: string;
  id: string;
  kind: string;
  sub_account_id: string | null;
  key: string | null;
  data: Record<string, unknown>;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'account_id::text, id, kind, sub_account_id, key, data, version, created_at, deleted_at';

function toObj<T>(row: Row): Obj<T> {
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    subAccountId: row.sub_account_id,
    key: row.key,
    data: row.data as T,
    version: Number(row.version),
    createdAt: row.created_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  };
}

export const lineKind = (kind: string) => `phone-${kind}`;

const placeClause = (where: Where, from = 3) =>
  where.subAccountId === null ? { sql: 'sub_account_id IS NULL', values: [] as unknown[] } : { sql: `sub_account_id = $${from}`, values: [where.subAccountId] as unknown[] };

export async function load<T>(db: ClientBase, where: Where, kind: string, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<Obj<T> | null> {
  const place = placeClause(where, 4);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND id = $2 AND kind = $3 AND ${place.sql}
     ${options.trash ? '' : 'AND deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`,
    [where.accountId, id, kind, ...place.values],
  );
  return rows[0] ? toObj<T>(rows[0]) : null;
}

export async function byKey<T>(db: ClientBase, where: Where, kind: string, key: string, options: { lock?: boolean } = {}): Promise<Obj<T> | null> {
  const place = placeClause(where, 4);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND kind = $2 AND key = $3 AND ${place.sql} AND deleted_at IS NULL ${options.lock ? 'FOR UPDATE' : ''}`,
    [where.accountId, kind, key, ...place.values],
  );
  return rows[0] ? toObj<T>(rows[0]) : null;
}

export async function list<T>(db: ClientBase, where: Where, kind: string, options: { trash?: boolean } = {}): Promise<Obj<T>[]> {
  const place = placeClause(where, 3);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND kind = $2 AND ${place.sql} ${options.trash ? '' : 'AND deleted_at IS NULL'} ORDER BY created_at, id`,
    [where.accountId, kind, ...place.values],
  );
  return rows.map((row) => toObj<T>(row));
}

export async function lockContactCalls<T>(db: ClientBase, place: Place, match: { callId: string } | { contactId: string }): Promise<Obj<T>[]> {
  const byId = 'callId' in match;
  try {
    const { rows } = await db.query<Row>(
      `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND sub_account_id = $2 AND kind = 'call'
       AND ${byId ? 'id = $3' : "data ->> 'contactId' = $3"} ORDER BY id FOR UPDATE NOWAIT`,
      [place.accountId, place.subAccountId, byId ? match.callId : match.contactId],
    );
    return rows.map((row) => toObj<T>(row));
  } catch (error) {
    if ((error as { code?: unknown }).code !== '55P03') throw error;
    throw new ToolError({ code: 'operation_in_progress', message: 'A call for this Contact is being updated. Try the merge or its undo again.', retryAfterSeconds: 1 });
  }
}

export async function listWhere<T>(db: ClientBase, where: Where, kind: string, field: string, value: string): Promise<Obj<T>[]> {
  const place = placeClause(where, 5);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND kind = $2 AND data ->> $3 = $4 AND ${place.sql} AND deleted_at IS NULL ORDER BY created_at, id`,
    [where.accountId, kind, field, value, ...place.values],
  );
  return rows.map((row) => toObj<T>(row));
}

export async function newest<T>(db: ClientBase, where: Where, kind: string, page: { limit: number; offset: number; field?: string; value?: string }): Promise<Obj<T>[]> {
  const place = placeClause(where, 3);
  const values: unknown[] = [where.accountId, kind, ...place.values];
  let match = '';
  if (page.field !== undefined && page.value !== undefined) {
    values.push(page.field, page.value);
    match = `AND data ->> $${values.length - 1} = $${values.length}`;
  }
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND kind = $2 AND ${place.sql} AND deleted_at IS NULL ${match}
     ORDER BY created_at DESC, id DESC LIMIT ${Math.trunc(page.limit)} OFFSET ${Math.trunc(page.offset)}`,
    values,
  );
  return rows.map((row) => toObj<T>(row));
}

function pageOf(input: { cursor?: string | undefined; limit?: number | undefined }): { limit: number; offset: number } {
  const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
  if (!Number.isInteger(offset) || offset < 0 || (input.cursor !== undefined && String(offset) !== input.cursor)) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
  return { limit: input.limit ?? 50, offset };
}

function pageFrom<T>(found: Obj<T>[], page: { limit: number; offset: number }): { items: Obj<T>[]; cursor: string | null } {
  return { items: found.slice(0, page.limit), cursor: found.length > page.limit ? String(page.offset + page.limit) : null };
}

export async function newestPage<T>(
  db: ClientBase,
  where: Where,
  kind: string,
  input: { cursor?: string | undefined; limit?: number | undefined },
  match?: { field: string; value: string },
): Promise<{ items: Obj<T>[]; cursor: string | null }> {
  const page = pageOf(input);
  return pageFrom(await newest<T>(db, where, kind, { limit: page.limit + 1, offset: page.offset, ...(match ?? {}) }), page);
}

export async function newestAcross<T>(
  db: ClientBase,
  accountId: string,
  subAccountIds: readonly string[],
  kinds: readonly string[],
  input: { cursor?: string | undefined; limit?: number | undefined },
  match?: { field: string; value: string },
): Promise<{ items: Obj<T>[]; cursor: string | null }> {
  const page = pageOf(input);
  if (subAccountIds.length === 0 || kinds.length === 0) return { items: [], cursor: null };
  const values: unknown[] = [accountId, subAccountIds, kinds];
  if (match) values.push(match.field, match.value);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM phone.objects WHERE account_id = $1 AND sub_account_id = ANY ($2::uuid[]) AND kind = ANY ($3::text[]) AND deleted_at IS NULL ${match ? 'AND data ->> $4 = $5' : ''}
     ORDER BY created_at DESC, id DESC LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    values,
  );
  return pageFrom(
    rows.map((row) => toObj<T>(row)),
    page,
  );
}

function snapshot(obj: { subAccountId: string | null; key: string | null; deletedAt: string | null; data: unknown }): Snapshot {
  return { subAccountId: obj.subAccountId, key: obj.key, deletedAt: obj.deletedAt, data: json(unmarked(obj.data)) };
}

const ASK_FIELDS = new Set(['asking', 'asked']);

const SAVED_DATA = `$3::jsonb || COALESCE((
  SELECT jsonb_object_agg(k, data -> k) FROM unnest($6::text[]) AS fields(k) WHERE data ? k
), '{}'::jsonb)`;

function unmarked<T>(data: T): T {
  if (data === null || typeof data !== 'object' || !Object.keys(data).some((name) => ASK_FIELDS.has(name))) return data;
  return Object.fromEntries(Object.entries(data as Record<string, unknown>).filter(([name]) => !ASK_FIELDS.has(name))) as T;
}

export async function markAsking(db: ClientBase, obj: Obj<object>, key: string | null): Promise<void> {
  if (key === null) return;
  await db.query(`UPDATE phone.objects SET data = jsonb_set(data - 'asked', '{asking}', to_jsonb($3::text)) WHERE account_id = $1 AND id = $2`, [obj.accountId, obj.id, key]);
}

export function markedBy(obj: Obj<object>, key: string | null): boolean {
  return key !== null && (obj.data as { asking?: unknown }).asking === key;
}

export function keepAnswer(context: ToolContext, where: Where, id: string, key: string | null, answer: (db: ClientBase) => Promise<object>): void {
  if (key === null) return;
  context.keep(async (db) => {
    const { rows } = await db.query(`SELECT 1 FROM phone.objects WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL AND data ->> 'asking' = $3 FOR UPDATE`, [where.accountId, id, key]);
    if (rows.length === 0) return;
    const asked = await answer(db);
    await db.query(`UPDATE phone.objects SET data = jsonb_set(data, '{asked}', $3::jsonb) WHERE account_id = $1 AND id = $2`, [where.accountId, id, JSON.stringify(asked)]);
  });
}

export function answerKept<A>(obj: Obj<object>): A | null {
  return (obj.data as { asked?: A }).asked ?? null;
}

export async function settleAsk(db: ClientBase, where: Where, id: string, key: string | null): Promise<void> {
  if (key === null) return;
  await db.query(`UPDATE phone.objects SET data = data - 'asking' - 'asked' WHERE account_id = $1 AND id = $2 AND data ->> 'asking' = $3`, [where.accountId, id, key]);
}

export function forgetAsk(context: ToolContext, where: Where, id: string, how: 'trash' | { mark: string | null }): void {
  context.keep(async (db) => {
    if (how === 'trash') await db.query('UPDATE phone.objects SET deleted_at = now() WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL', [where.accountId, id]);
    else await settleAsk(db, where, id, how.mark);
  });
}

function taken(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

export async function insert<T extends object>(
  context: ToolContext,
  db: ClientBase,
  where: Where,
  kind: string,
  data: T,
  options: { id?: string; key?: string | null; taken?: () => ToolError; log?: boolean } = {},
): Promise<Obj<T>> {
  const id = options.id ?? uuidv7();
  let row: Row | undefined;
  await db.query('SAVEPOINT phone_insert');
  try {
    ({ rows: [row] } = await db.query<Row>(
      `INSERT INTO phone.objects (account_id, id, sub_account_id, kind, key, data) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
      [where.accountId, id, where.subAccountId, kind, options.key ?? null, JSON.stringify(data)],
    ));
    await db.query('RELEASE SAVEPOINT phone_insert');
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT phone_insert');
    if (taken(error) && options.taken) throw options.taken();
    throw error;
  }
  if (!row) throw new Error('the insert answered no row');
  const made = toObj<T>(row);
  if (options.log !== false) context.activity.change({ recordKind: lineKind(kind), recordId: id, subAccountId: where.subAccountId, before: null, after: json(snapshot(made)), versionBefore: null, versionAfter: made.version });
  await afterWrites.get(kind)?.(context, db, null, made);
  return made;
}

export type AfterWrite = (context: ToolContext, db: ClientBase, before: Obj<object> | null, after: Obj<object>) => Promise<void>;

const afterWrites = new Map<string, AfterWrite>();

export function afterWrite(kind: string, fn: AfterWrite): void {
  afterWrites.set(kind, fn);
}

export async function save<T extends object>(
  context: ToolContext,
  db: ClientBase,
  obj: Obj<T>,
  data: NoInfer<T>,
  options: { key?: string | null; deletedAt?: string | null; taken?: () => ToolError; made?: boolean } = {},
): Promise<Obj<T>> {
  const key = options.key === undefined ? obj.key : options.key;
  const deletedAt = options.deletedAt === undefined ? obj.deletedAt : options.deletedAt;
  let row: Row | undefined;
  await db.query('SAVEPOINT phone_save');
  try {
    ({ rows: [row] } = await db.query<Row>(
      `UPDATE phone.objects SET data = ${SAVED_DATA}, key = $4, deleted_at = $5, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [obj.accountId, obj.id, JSON.stringify(unmarked(data)), key, deletedAt, [...ASK_FIELDS]],
    ));
    await db.query('RELEASE SAVEPOINT phone_save');
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT phone_save');
    if (taken(error) && options.taken) throw options.taken();
    throw error;
  }
  if (!row) throw new Error(`${obj.kind} ${obj.id} was not found to save`);
  const after = toObj<T>(row);
  context.activity.change({
    recordKind: lineKind(obj.kind),
    recordId: obj.id,
    subAccountId: obj.subAccountId,
    before: options.made === true ? null : json(snapshot(obj)),
    after: json(snapshot(after)),
    versionBefore: options.made === true ? null : obj.version,
    versionAfter: after.version,
  });
  await afterWrites.get(obj.kind)?.(context, db, obj, after);
  return after;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonical(v)]),
  );
}

export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(json(a))) === JSON.stringify(canonical(json(b)));
}

export async function reachNumber<T>(db: ClientBase, accountId: string, id: string): Promise<Obj<T> | null> {
  const { rows } = await db.query<{ sub_account_id: string; version: string; key: string | null; data: T; deleted_at: Date | null }>(
    'SELECT sub_account_id::text, version, key, data, deleted_at FROM phone.reach_number($1)',
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return { id, accountId, kind: 'number', subAccountId: row.sub_account_id, key: row.key, data: row.data, version: Number(row.version), createdAt: '', deletedAt: row.deleted_at?.toISOString() ?? null };
}

export async function moveNumber(db: ClientBase, id: string, to: string, data: unknown): Promise<number | null> {
  const { rows } = await db.query<{ version: string | null }>('SELECT phone.move_number($1, $2, $3) AS version', [id, to, JSON.stringify(data)]);
  const version = rows[0]?.version;
  return version === null || version === undefined ? null : Number(version);
}

export async function withinNumberCap(db: ClientBase, adding: number): Promise<void> {
  const { rows } = await db.query<{ cap: number; held: number; lifts_at: Date }>('SELECT cap, held, lifts_at FROM phone.number_cap()');
  const state = rows[0];
  if (!state || state.held + adding <= state.cap) return;
  const lifts = state.lifts_at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const asked = adding === 1 ? 'one more' : `${adding} more`;
  throw new ToolError({
    code: 'quota_exceeded',
    message:
      `This Account is new, so it may hold at most ${state.cap} numbers bought from us during its first 30 days, and it holds ${state.held}, so it cannot buy ${asked}. ` +
      `The cap lifts on ${lifts}, when the Account is 30 days old. Until then, release a number you no longer use to make room, or port in a number you already have.`,
  });
}

export async function numberService(db: ClientBase, id: string, inService: boolean): Promise<void> {
  await db.query('SELECT phone.number_service($1, $2)', [id, inService]);
}

async function carrierAccountOf(db: ClientBase, carrier: Pick<Carrier, 'provider'>, to: string): Promise<string> {
  const { rows } = await db.query<{ account: string | null }>('SELECT phone.carrier_account($1, $2) AS account', [to, carrier.provider]);
  const account = rows[0]?.account ?? null;
  if (account === null) throw new ToolError({ code: 'invalid_input', message: 'That Sub-account has no carrier account yet, so the carrier has nowhere to move the number. Buy its first number there, then move this one.' });
  return account;
}

export async function bundleRefOf(db: ClientBase, where: Where, bundleId: unknown): Promise<string | null> {
  if (typeof bundleId !== 'string') return null;
  const bundle = await load<{ ref?: string | null }>(db, where, 'bundle', bundleId, { trash: true });
  return typeof bundle?.data.ref === 'string' ? bundle.data.ref : null;
}

/** @outside */
function carrierUndo(carrier: Pick<Carrier, 'move' | 'release' | 'restore'>, ref: string, ask: { moveTo: string } | 'release' | { restoreUnder: string | null }): () => Promise<void> {
  return async () => {
    if (ask === 'release') {
      await carrier.release(ref);
      return;
    }
    if ('restoreUnder' in ask) {
      if (!(await carrier.restore(ref, { bundleRef: ask.restoreUnder }))) throw new ToolError({ code: 'invalid_input', message: 'The carrier no longer holds this number for us, so it cannot be put back in service.' });
      return;
    }
    const moved = await carrier.move(ref, ask.moveTo);
    if (!moved.ok) throw new ToolError({ code: 'invalid_input', message: `The carrier could not move the number: ${moved.reason}` });
  };
}

async function senderNameUndo(db: ClientBase, carrier: Pick<Carrier, 'provider' | 'senderName'>, place: Place, id: string, before: Partial<Snapshot> | null): Promise<(() => Promise<void>) | null> {
  const { rows } = await db.query<{ name: string | null; status: string | null; deleted_at: Date | null }>(
    "SELECT data ->> 'name' AS name, data ->> 'status' AS status, deleted_at FROM phone.objects WHERE account_id = $1 AND id = $2",
    [place.accountId, id],
  );
  const row = rows[0];
  const now = row !== undefined && row.status === 'active' && row.deleted_at === null ? row.name : null;
  const name = before?.data?.['name'];
  const back = before !== null && before.data?.['status'] === 'active' && (before.deletedAt ?? null) === null && typeof name === 'string' ? name : null;
  const ask = carrier.senderName?.bind(carrier);
  if (now === back || ask === undefined) return null;
  const account = await carrierAccountOf(db, carrier, place.subAccountId);
  return async () => {
    const done = await ask(account, back, { ref: `sender-name:${id}` });
    if (!done.ok) throw new ToolError({ code: 'invalid_input', message: `The carrier did not take the sender name back: ${done.reason}` });
  };
}

async function undoRow(db: ClientBase, place: Place, id: string) {
  const { rows } = await db.query<{ sub_account_id: string | null; kind: string; status: string | null; ref: string | null; deleted_at: Date | null; filing: string | null; resubmissions: string | null }>(
    `SELECT sub_account_id::text, kind, data ->> 'status' AS status, data ->> 'carrierRef' AS ref, deleted_at,
            data ->> 'ref' AS filing, data -> 'asks' ->> 'resubmissions' AS resubmissions
       FROM phone.objects WHERE account_id = $1 AND id = $2`,
    [place.accountId, id],
  );
  return rows[0];
}

function refiledSince(here: NonNullable<Awaited<ReturnType<typeof undoRow>>>, before: Partial<Snapshot>): boolean {
  if (here.kind !== 'brand') return false;
  const was = before.data ?? {};
  const asks = (was['asks'] ?? {}) as { resubmissions?: unknown };
  return (here.filing ?? null) !== ((was['ref'] as string | null | undefined) ?? null) || Number(here.resubmissions ?? 0) > Number(asks.resubmissions ?? 0);
}

const movedAwayFrom = (here: Awaited<ReturnType<typeof undoRow>>, before: Partial<Snapshot> | null): boolean =>
  here === undefined || (here.kind === 'number' && typeof before?.subAccountId === 'string' && here.sub_account_id !== before.subAccountId);

export interface BoughtBack {
  moveBack(context: ToolContext, id: string, data: Record<string, unknown>, subAccountId: string, version: number): () => Promise<void>;
  movedBack(context: ToolContext, id: string, data: Record<string, unknown>): Record<string, unknown>;
  hold(context: ToolContext, id: string, data: Record<string, unknown>, subAccountId: string | null): Promise<void>;
  repurchased(context: ToolContext, db: ClientBase, id: string, data: Record<string, unknown>, subAccountId: string | null): Promise<Record<string, unknown>>;
}

export function resetCarrierState<T extends object>(data: T): T {
  const out: Record<string, unknown> = { ...(data as Record<string, unknown>), campaignId: null, tollFree: null, displayName: null };
  delete out['registration'];
  const address = out['emergencyAddress'];
  if (address !== null && typeof address === 'object') out['emergencyAddress'] = { ...address, status: 'draft', rejectionReason: null };
  return out as unknown as T;
}

const oursBilled = (data: Record<string, unknown> | undefined): data is Record<string, unknown> =>
  data !== undefined && (data['source'] === 'bought' || data['source'] === 'ported') && data['channel'] !== 'whatsapp';

export const objectUndoTarget = (carrier: Pick<Carrier, 'provider' | 'move' | 'release' | 'restore' | 'senderName'>, boughtBack?: BoughtBack): RecordUndoTarget => ({
  async provider(db, place, id, state, context) {
    const before = state as Partial<Snapshot> | null;
    const here = await undoRow(db, place, id);
    if (here?.kind === 'sender-name') return senderNameUndo(db, carrier, place, id, before);
    if (movedAwayFrom(here, before)) {
      const ref = before?.data?.['carrierRef'];
      if (typeof ref !== 'string') return null;
      const back = before?.subAccountId ?? place.subAccountId;
      const move = carrierUndo(carrier, ref, { moveTo: await carrierAccountOf(db, carrier, back) });
      if (!boughtBack || !context || back === null || here?.status !== 'active' || !oursBilled(before?.data)) return move;
      const version = (await db.query<{ version: string }>('SELECT version::text FROM phone.objects WHERE account_id = $1 AND id = $2', [place.accountId, id])).rows[0]?.version ?? '0';
      const after = boughtBack.moveBack(context, id, before.data, back, Number(version));
      return async () => {
        await move();
        await after();
      };
    }
    if (here === undefined || here.kind !== 'number' || here.ref === null) return null;
    const ref = here.ref;
    const now = here.status === 'active' && here.deleted_at === null;
    const next = before !== null && before.data?.['status'] === 'active' && (before.deletedAt ?? null) === null;
    if (now && !next) return carrierUndo(carrier, ref, 'release');
    if (!now && next) {
      if (before.data?.['source'] === 'bought') await withinNumberCap(db, 1);
      if (boughtBack && context && oursBilled(before.data)) await boughtBack.hold(context, id, before.data, place.subAccountId);
      return carrierUndo(carrier, ref, { restoreUnder: await bundleRefOf(db, whereOf(place), before.data?.['bundleId']) });
    }
    return null;
  },
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>(
      'SELECT version FROM phone.objects WHERE account_id = $1 AND id = $2 AND (sub_account_id = $3 OR sub_account_id IS NULL) FOR UPDATE',
      [place.accountId, id, place.subAccountId],
    );
    if (rows[0]) return Number(rows[0].version);
    const moved = await reachNumber(db, place.accountId, id);
    return moved ? moved.version : null;
  },
  async restore(db, place, id, state, _was, context) {
    const before = state as Partial<Snapshot> | null;
    const here = await undoRow(db, place, id);
    if (!here || movedAwayFrom(here, before)) {
      const back = before?.subAccountId ?? place.subAccountId;
      const moved = boughtBack && context && oursBilled(before?.data) ? boughtBack.movedBack(context, id, before.data) : (before?.data ?? {});
      const data = before?.data === undefined ? moved : resetCarrierState(moved);
      const version = await moveNumber(db, id, back, data);
      if (version === null) throw new ToolError({ code: 'not_found', message: 'The number is out of your reach.' });
      return { version };
    }
    if (before !== null && refiledSince(here, before)) throw new ToolError({ code: 'invalid_input', message: 'This brand was filed with the carriers again, and a filing cannot be taken back: the carriers review it as it was filed.' });
    if (here.kind === 'number' && here.ref !== null) {
      const now = here.status === 'active' && here.deleted_at === null;
      const next = before !== null && before.data?.['status'] === 'active' && (before.deletedAt ?? null) === null;
      if (!now && next && before.data?.['source'] === 'bought') await withinNumberCap(db, 1);
    }
    const inService = here.status === 'active' && here.deleted_at === null;
    const backInService = before !== null && before.data?.['status'] === 'active' && (before.deletedAt ?? null) === null;
    if (here.kind === 'number' && !inService && backInService) await numberService(db, id, true);
    const data = here.kind === 'number' && here.ref !== null && !inService && backInService && boughtBack && context && oursBilled(before.data) ? await boughtBack.repurchased(context, db, id, before.data, place.subAccountId) : before?.data;
    const leaves = here.kind === 'number' && inService && !backInService;
    if (before === null) {
      const { rows: done } = await db.query<{ version: string }>(
        'UPDATE phone.objects SET deleted_at = now(), version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version',
        [place.accountId, id],
      );
      if (leaves) await numberService(db, id, false);
      return { version: Number(done[0]?.version ?? 0) };
    }
    await db.query('SAVEPOINT phone_undo');
    try {
      const { rows: done } = await db.query<{ version: string }>(
        `UPDATE phone.objects SET data = ${SAVED_DATA}, key = $4, deleted_at = $5, version = version + 1
         WHERE account_id = $1 AND id = $2 RETURNING version`,
        [place.accountId, id, JSON.stringify(unmarked(data ?? {})), before.key ?? null, before.deletedAt ?? null, [...ASK_FIELDS]],
      );
      await db.query('RELEASE SAVEPOINT phone_undo');
      if (leaves) await numberService(db, id, false);
      return { version: Number(done[0]?.version ?? 0) };
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT phone_undo');
      if (taken(error)) throw new ToolError({ code: 'invalid_input', message: 'Another one now holds what this held, so it cannot be put back.' });
      throw error;
    }
  },
});

export const whereOf = (place: Place): Where => ({ accountId: place.accountId, subAccountId: place.subAccountId });
