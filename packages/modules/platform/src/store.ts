// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import type { Place, RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import { postgresError } from '@mados/db';
import { dbOf, forbidden, invalid, iso, notFound, omit, one, requestHost, rows, same } from './util.ts';

export interface PlatformObject<D = Record<string, unknown>> {
  id: string;
  kind: string;
  subAccountId: string | null;
  userId: string | null;
  data: D;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface Row {
  id: string;
  kind: string;
  sub_account_id: string | null;
  user_id: string | null;
  data: Record<string, unknown>;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'id, kind, sub_account_id, user_id, data, version, created_at, updated_at, deleted_at';

function toObject<D>(row: Row): PlatformObject<D> {
  return {
    id: row.id,
    kind: row.kind,
    subAccountId: row.sub_account_id,
    userId: row.user_id,
    data: row.data as D,
    version: Number(row.version),
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
    deletedAt: iso(row.deleted_at),
  };
}

export const lineKind = (kind: string): string => `platform.${kind}`;

export async function find<D = Record<string, unknown>>(
  db: ClientBase,
  kind: string,
  id: string,
  options: { lock?: boolean; deleted?: boolean; accountId?: string } = {},
): Promise<PlatformObject<D> | null> {
  const row = await one<Row>(
    db,
    `SELECT ${COLUMNS} FROM platform_objects WHERE account_id = coalesce($3::uuid, tenancy.account_id()) AND id = $1 AND kind = $2 ${options.lock ? 'FOR UPDATE' : ''}`,
    [id, kind, options.accountId ?? null],
  );
  if (!row) return null;
  const object = toObject<D>(row);
  if (object.deletedAt !== null && !options.deleted) return null;
  return object;
}

export async function findHere<D = Record<string, unknown>>(
  context: ToolContext,
  kind: string,
  id: string,
  options: { lock?: boolean; deleted?: boolean } = {},
): Promise<PlatformObject<D> | null> {
  const found = await find<D>(dbOf(context), kind, id, options);
  const here = context.tenant.subAccountId;
  return found && (here === null || found.subAccountId === here) ? found : null;
}

export const IN_LIVE_PLACE = 'o.sub_account_id IS NULL OR tenancy.sub_account_live(o.account_id, o.sub_account_id)';

export async function list<D = Record<string, unknown>>(db: ClientBase, kind: string, where = 'true', values: unknown[] = []): Promise<PlatformObject<D>[]> {
  const found = await rows<Row>(
    db,
    `SELECT ${COLUMNS} FROM platform_objects o WHERE account_id = tenancy.account_id() AND kind = $1 AND deleted_at IS NULL AND (${where})
     ORDER BY created_at, id`,
    [kind, ...values],
  );
  return found.map((row) => toObject<D>(row));
}

const ROW_KEYS: ReadonlySet<string> = new Set(['subAccountId', 'userId', 'deletedAt']);
const ESCAPE = '~';

function snapshot(object: Pick<PlatformObject, 'data' | 'deletedAt' | 'subAccountId' | 'userId'>): JsonObject {
  const data = Object.fromEntries(Object.entries(object.data).map(([key, value]) => [ROW_KEYS.has(key) || key.startsWith(ESCAPE) ? `${ESCAPE}${key}` : key, value]));
  return JSON.parse(JSON.stringify({ ...data, subAccountId: object.subAccountId, userId: object.userId, deletedAt: object.deletedAt })) as JsonObject;
}

export interface NewObject<D> {
  kind: string;
  data: D;
  subAccountId?: string | null;
  userId?: string | null;
  id?: string;
}

const CREDENTIAL_KINDS: ReadonlySet<string> = new Set(['key', 'app']);

const INVITATION_KIND = 'invitation';

const USER_KINDS: ReadonlySet<string> = new Set(['preferences', 'user-profile', 'notification-choices', 'sign-in', 'menu-pins', 'announcement-dismissals']);

const GRANT_KIND = 'grant';

type Put = { id: string; kind: string; subAccountId: string | null; userId: string | null; data: unknown; deleted: boolean; remove: boolean };

const definerWrites = (kind: string, subAccountId: string | null, userId: string | null): boolean =>
  CREDENTIAL_KINDS.has(kind) || kind === INVITATION_KIND || kind === GRANT_KIND || (USER_KINDS.has(kind) && subAccountId === null && userId !== null);

async function byDefiner<T>(run: () => Promise<T>, path = 'id'): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const pg = postgresError(err);
    const message = pg ? `${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.` : '';
    if (pg?.code === '42501') throw forbidden(message);
    if (pg?.code === '22023') throw invalid(path, message);
    throw err;
  }
}

async function putByDefiner(db: ClientBase, input: Put): Promise<Row | undefined> {
  return byDefiner(async () => {
    if (input.kind === INVITATION_KIND) {
      return one<Row>(db, `SELECT ${COLUMNS} FROM platform_invitation_put($1, $2, $3::jsonb, $4, $5)`, [input.id, input.subAccountId, JSON.stringify(input.data), input.deleted, input.remove]);
    }
    if (input.kind === GRANT_KIND) {
      return one<Row>(db, `SELECT ${COLUMNS} FROM platform_grant_put($1, $2, $3, $4::jsonb, $5, $6)`, [input.id, input.subAccountId, input.userId, JSON.stringify(input.data), input.deleted, input.remove]);
    }
    if (!CREDENTIAL_KINDS.has(input.kind)) {
      return one<Row>(db, `SELECT ${COLUMNS} FROM platform_user_object_put($1, $2, $3, $4::jsonb, $5, $6)`, [
        input.id,
        input.kind,
        input.userId,
        JSON.stringify(input.data),
        input.deleted,
        input.remove,
      ]);
    }
    return one<Row>(db, `SELECT ${COLUMNS} FROM platform_credential_put($1, $2, $3, $4, $5::jsonb, $6, $7)`, [
      input.id,
      input.kind,
      input.subAccountId,
      input.userId,
      JSON.stringify(input.data),
      input.deleted,
      input.remove,
    ]);
  });
}

async function putGeneric(db: ClientBase, input: Omit<Put, 'remove'> & { mode: 'put' | 'ensure' | 'remove' }): Promise<Row | undefined> {
  return byDefiner(() =>
    one<Row>(db, `SELECT ${COLUMNS} FROM platform_object_put($1, $2, $3, $4, $5::jsonb, $6, $7)`, [input.id, input.kind, input.subAccountId, input.userId, JSON.stringify(input.data), input.deleted, input.mode]),
  );
}

export async function create<D extends object>(context: ToolContext, input: NewObject<D>): Promise<PlatformObject<D>> {
  const db = dbOf(context);
  const id = input.id ?? uuidv7();
  const subAccountId = input.subAccountId === undefined ? context.tenant.subAccountId : input.subAccountId;
  const row = definerWrites(input.kind, subAccountId, input.userId ?? null)
    ? await putByDefiner(db, { id, kind: input.kind, subAccountId, userId: input.userId ?? null, data: input.data, deleted: false, remove: false })
    : await putGeneric(db, { id, kind: input.kind, subAccountId, userId: input.userId ?? null, data: input.data, deleted: false, mode: 'put' });
  const made = toObject<D>(row as Row);
  context.activity.change({
    recordKind: lineKind(input.kind),
    recordId: made.id,
    subAccountId: made.subAccountId,
    before: null,
    after: snapshot(made as PlatformObject),
    versionBefore: null,
    versionAfter: made.version,
  });
  return made;
}

export async function inviteOperator<D extends object>(context: ToolContext, email: string, linkHash: string): Promise<PlatformObject<D>> {
  const row = await byDefiner(() => one<Row>(dbOf(context), `SELECT ${COLUMNS} FROM platform_operator_invite($1, $2, $3)`, [uuidv7(), email, linkHash]), 'email');
  const made = toObject<D>(row as Row);
  context.activity.change({
    recordKind: lineKind(made.kind),
    recordId: made.id,
    subAccountId: null,
    before: null,
    after: snapshot(made as PlatformObject),
    versionBefore: null,
    versionAfter: made.version,
  });
  return made;
}

export async function save<D extends object>(
  context: ToolContext,
  before: PlatformObject<D>,
  data: D,
  options: { deleted?: boolean } = {},
): Promise<PlatformObject<D>> {
  const deleted = options.deleted ?? before.deletedAt !== null;
  if (same(data, before.data) && deleted === (before.deletedAt !== null)) return before;
  const row = definerWrites(before.kind, before.subAccountId, before.userId)
    ? await putByDefiner(dbOf(context), { id: before.id, kind: before.kind, subAccountId: before.subAccountId, userId: before.userId, data, deleted, remove: false })
    : await putGeneric(dbOf(context), { id: before.id, kind: before.kind, subAccountId: before.subAccountId, userId: before.userId, data, deleted, mode: 'put' });
  return logSaved(context, before, toObject<D>(row as Row));
}

export async function deleteOnMigrator(context: ToolContext, migrator: Pool, kind: string, where: string, values: unknown[]): Promise<number> {
  const accountId = context.tenant.accountId;
  const found = (await migrator.query<Row>(`SELECT ${COLUMNS} FROM platform_objects o WHERE o.account_id = $1 AND o.kind = $2 AND o.deleted_at IS NULL AND (${where})`, [accountId, kind, ...values])).rows;
  for (const row of found) {
    const before = toObject<Record<string, unknown>>(row);
    const gone = (await migrator.query<Row>(`UPDATE platform_objects SET deleted_at = now(), version = version + 1, updated_at = now() WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING ${COLUMNS}`, [accountId, before.id])).rows[0];
    if (gone) logSaved(context, before, toObject<Record<string, unknown>>(gone));
  }
  return found.length;
}

export async function saveScheduledProviderHealth<D>(
  context: ToolContext,
  before: PlatformObject<D>,
  status: 'healthy' | 'failing',
  problem: string | null,
): Promise<PlatformObject<D>> {
  const row = await one<Row>(dbOf(context),
    `SELECT ${COLUMNS} FROM platform_own_provider_report($1, $2, $3)`,
    [before.id, status, problem]);
  if (!row) throw notFound();
  return logSaved(context, before, toObject<D>(row));
}

function logSaved<D>(context: ToolContext, before: PlatformObject<D>, after: PlatformObject<D>): PlatformObject<D> {
  context.activity.change({
    recordKind: lineKind(before.kind),
    recordId: before.id,
    subAccountId: after.subAccountId,
    before: snapshot(before as PlatformObject),
    after: snapshot(after as PlatformObject),
    versionBefore: before.version,
    versionAfter: after.version,
  });
  return after;
}

export async function decideOperatorAccess<D extends object>(
  context: ToolContext,
  before: PlatformObject<D>,
  status: 'approved' | 'declined' | 'revoked',
): Promise<PlatformObject<D>> {
  const row = await byDefiner(() => one<Row>(dbOf(context), `SELECT ${COLUMNS} FROM platform_operator_access_decide($1, $2)`, [before.id, status]));
  const after = toObject<D>(row as Row);
  return after.version === before.version ? after : logSaved(context, before, after);
}

export async function acceptOwnerInvitation<D extends object>(context: ToolContext, before: PlatformObject<D>, subject: string, name: string | null): Promise<PlatformObject<D>> {
  const row = await byDefiner(() => one<Row>(dbOf(context), `SELECT ${COLUMNS} FROM platform_owner_accept($1, $2, $3)`, [before.id, subject, name]));
  return logSaved(context, before, toObject<D>(row as Row));
}

export async function acceptInvitation<D extends object>(context: ToolContext, before: PlatformObject<D>, secret: string, subject: string): Promise<PlatformObject<D>> {
  try {
    const row = await one<Row>(dbOf(context), `SELECT ${COLUMNS} FROM platform_invitation_accept($1, $2, $3)`, [before.id, secret, subject]);
    const after = toObject<D>(row as Row);
    context.activity.change({
      recordKind: lineKind(before.kind),
      recordId: before.id,
      subAccountId: null,
      before: snapshot(before as PlatformObject),
      after: snapshot(after as PlatformObject),
      versionBefore: before.version,
      versionAfter: after.version,
    });
    return after;
  } catch (err) {
    const pg = postgresError(err);
    if (pg?.code === 'P0002' || pg?.code === '42501') throw notFound();
    if (pg?.code === '22023') throw invalid('token', `${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.`);
    throw err;
  }
}

export async function checkInvitation<D extends object>(context: ToolContext, before: PlatformObject<D>, secret: string): Promise<void> {
  try {
    await one(dbOf(context), 'SELECT id FROM platform_invitation_check($1, $2)', [before.id, secret]);
  } catch (err) {
    const pg = postgresError(err);
    if (pg?.code === 'P0002' || pg?.code === '42501') throw notFound();
    if (pg?.code === '22023') throw invalid('token', `${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.`);
    throw err;
  }
}

function ownerOfState(state: unknown): string | null {
  if (state === null || typeof state !== 'object') return null;
  const userId = (state as { userId?: unknown }).userId;
  return typeof userId === 'string' ? userId : null;
}

export function objectUndoTarget(kind: string): RecordUndoTarget {
  return {
    account: { module: 'settings', action: 'manage-settings' },
    ...(USER_KINDS.has(kind) ? { ownerOf: ownerOfState } : {}),
    ...(kind === INVITATION_KIND ? { afterUndo: invitationLinkAgain } : {}),
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version FROM platform_objects WHERE account_id = $1 AND id = $2 FOR UPDATE', [place.accountId, id]);
      return row ? Number(row.version) : 0;
    },
    async restore(db, place, id, state) {
      const s = (state ?? null) as Record<string, unknown> | null;
      if (s === null && kind === INVITATION_KIND) {
        const found = await find<Record<string, unknown>>(db, kind, id, { deleted: true, accountId: place.accountId });
        if (!found) return { version: 0 };
        const put = await putByDefiner(db, { id, kind, subAccountId: found.subAccountId, userId: null, data: found.data, deleted: true, remove: false });
        return { version: Number(put?.version ?? 0) };
      }
      if (s === null) {
        const owned = USER_KINDS.has(kind)
          ? await one<{ sub_account_id: string | null; user_id: string | null }>(db, 'SELECT sub_account_id, user_id FROM platform_objects WHERE account_id = $1 AND id = $2', [place.accountId, id])
          : undefined;
        if (CREDENTIAL_KINDS.has(kind) || kind === GRANT_KIND || (owned && definerWrites(kind, owned.sub_account_id, owned.user_id))) {
          await putByDefiner(db, { id, kind, subAccountId: null, userId: owned?.user_id ?? null, data: {}, deleted: false, remove: true });
        } else await putGeneric(db, { id, kind, subAccountId: null, userId: null, data: {}, deleted: false, mode: 'remove' });
        return { version: 0 };
      }
      const subAccountId = typeof s['subAccountId'] === 'string' ? s['subAccountId'] : null;
      const userId = typeof s['userId'] === 'string' ? s['userId'] : null;
      if (definerWrites(kind, subAccountId, userId)) {
        const put = await putByDefiner(db, {
          id,
          kind,
          subAccountId,
          userId,
          data: dataOf(s),
          deleted: typeof s['deletedAt'] === 'string',
          remove: false,
        });
        return { version: Number(put?.version ?? 0) };
      }
      const row = await putGeneric(db, { id, kind, subAccountId, userId, data: dataOf(s), deleted: typeof s['deletedAt'] === 'string', mode: 'put' });
      return { version: Number(row?.version ?? 0) };
    },
  };
}

async function invitationLinkAgain(context: ToolContext, place: Place, items: readonly { recordId: string; was: unknown }[]): Promise<void> {
  for (const { recordId } of items) {
    const row = await one<{ data: Record<string, unknown> }>(dbOf(context), "SELECT data FROM platform_objects WHERE account_id = $1 AND id = $2 AND kind = 'invitation' AND deleted_at IS NULL", [place.accountId, recordId]);
    const data = row?.data;
    if (!data || data['status'] !== 'waiting' || data['operator'] === true || typeof data['linkHash'] === 'string') continue;
    const text = (key: string): string | null => (typeof data[key] === 'string' ? data[key] : null);
    context.activity.event({ type: 'users.invited', schemaVersion: 1, data: { invitationId: recordId, email: text('email'), brandId: text('brandId'), host: await requestHost(context) } });
  }
}

function dataOf(state: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(omit(state, ...ROW_KEYS)).map(([key, value]) => [key.startsWith(ESCAPE) ? key.slice(ESCAPE.length) : key, value]));
}

export function undoTargetsFor(kinds: readonly string[]): Record<string, RecordUndoTarget> {
  return Object.fromEntries(kinds.map((kind) => [lineKind(kind), objectUndoTarget(kind)]));
}
