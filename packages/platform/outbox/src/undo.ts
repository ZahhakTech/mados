// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase, Pool, PoolClient } from 'pg';
import { WORK_REFERENCE, appendAction } from './actions.ts';
import type { TenantContext } from './shared-shapes.ts';
import { inTransaction } from './transaction.ts';
import type { ActionClass, BusinessEventInput, ChangeLine, JsonObject } from './types.ts';

export const UNDO_ACTION = 'activity-log.undo';

export interface RecordRef {
  subAccountId: string | null;
  recordKind: string;
  recordId: string;
}

export interface UndoTarget {
  lockVersion(tx: PoolClient, ref: RecordRef): Promise<number | null>;
  restore(tx: PoolClient, ref: RecordRef, state: JsonObject | null): Promise<{ version: number; events?: BusinessEventInput[] }>;
}

export interface VersionConflict {
  recordKind: string;
  recordId: string;
  expectedVersion: number;
  actualVersion: number | null;
}

export type UndoResult =
  | { ok: true; entryId: string; eventIds: string[] }
  | { ok: false; reason: 'not-found' | 'not-reversible' | 'already-undone' }
  | { ok: false; reason: 'conflict'; conflicts: VersionConflict[] };

class Refused extends Error {
  readonly result: Exclude<UndoResult, { ok: true }>;
  constructor(result: Exclude<UndoResult, { ok: true }>) {
    super(result.reason);
    this.result = result;
  }
}

interface EntryRow {
  action: string;
  action_class: ActionClass;
}

interface LineRow {
  sub_account_id: string | null;
  record_kind: string;
  record_id: string;
  before: JsonObject | null;
  after: JsonObject | null;
  version_after: string;
}

export async function unchangedSince(
  db: ClientBase,
  line: { sub_account_id?: string | null; record_kind: string; record_id: string; version_after: string | number; after?: unknown },
  version: number | null | undefined,
  historyKinds: readonly string[] = [],
): Promise<boolean> {
  if (version === null || version === undefined) return line.after === null;
  const left = Number(line.version_after);
  if (version === left) return true;
  if (version < left) return false;
  const sub = line.sub_account_id ?? null;
  const kinds = historyKinds.length ? [line.record_kind, ...historyKinds] : line.record_kind;
  const { rows } = await db.query<{ entry_id: string; undo_of: string | null; version_after: string }>(
    `SELECT l.entry_id::text, e.undo_of::text, l.version_after::text
       FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
      WHERE l.account_id = tenancy.account_id() AND ${sub === null ? 'l.sub_account_id IS NULL' : 'l.sub_account_id = $4'}
        AND ${Array.isArray(kinds) ? 'l.record_kind = ANY($1::text[])' : 'l.record_kind = $1'} AND l.record_id = $2 AND l.version_after > $3
      ORDER BY l.version_after, l.line`,
    sub === null ? [kinds, line.record_id, left] : [kinds, line.record_id, left, sub],
  );
  const open: string[] = [];
  let last: string | null = null;
  for (const row of rows) {
    if (row.entry_id === last) continue;
    last = row.entry_id;
    if (row.undo_of !== null && row.undo_of === open.at(-1)) open.pop();
    else open.push(row.entry_id);
  }
  return open.length === 0 && Number(rows.at(-1)?.version_after) === version;
}

export async function undoAction(
  pool: Pool,
  ctx: TenantContext,
  entryId: string,
  target: UndoTarget,
  options: { reason?: string } = {},
): Promise<UndoResult> {
  try {
    return await inTransaction(pool, async (tx) => {
      try {
        await tx.query('SELECT tenancy.enter($1::uuid, $2::uuid, $3, $4, $5, $6::uuid)', [
          ctx.accountId,
          ctx.subAccountId,
          ctx.principal.kind,
          ctx.principal.id,
          ctx.principal.onBehalfOf ?? null,
          ctx.brandId ?? null,
        ]);
      } catch (error) {
        if (sqlState(error) === REFUSED) throw new Refused({ ok: false, reason: 'not-found' });
        throw error;
      }
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('activity-log.undo:' || $1 || ':' || $2, 0))`, [ctx.accountId, entryId]);
      const entries = await tx.query<EntryRow>(
        `SELECT action, action_class FROM activity_log
         WHERE account_id = tenancy.account_id() AND id = $1 AND ${IN_SCOPE}`,
        [entryId],
      );
      const entry = entries.rows[0];
      if (!entry) throw new Refused({ ok: false, reason: 'not-found' });
      if (entry.action_class !== 'reversible') throw new Refused({ ok: false, reason: 'not-reversible' });
      const undone = await tx.query('SELECT 1 FROM activity_log WHERE account_id = tenancy.account_id() AND undo_of = $1', [entryId]);
      if (undone.rowCount !== 0) throw new Refused({ ok: false, reason: 'already-undone' });

      const lines = await tx.query<LineRow>(
        `SELECT sub_account_id, record_kind, record_id, before, after, version_after::text AS version_after
         FROM activity_log_lines WHERE account_id = tenancy.account_id() AND entry_id = $1 AND ${IN_SCOPE} AND record_kind <> $2
         ORDER BY sub_account_id NULLS FIRST, record_kind, record_id, line`,
        [entryId, WORK_REFERENCE],
      );

      const current: number[] = [];
      const conflicts: VersionConflict[] = [];
      for (const line of lines.rows) {
        const actual = await target.lockVersion(tx, refOf(line));
        const expected = Number(line.version_after);
        if (!(await unchangedSince(tx, line, actual))) {
          conflicts.push({ recordKind: line.record_kind, recordId: line.record_id, expectedVersion: expected, actualVersion: actual });
        }
        current.push(actual ?? 0);
      }
      if (conflicts.length > 0) throw new Refused({ ok: false, reason: 'conflict', conflicts });

      const reverse: ChangeLine[] = [];
      const events: BusinessEventInput[] = [];
      for (const [i, line] of lines.rows.entries()) {
        const restored = await target.restore(tx, refOf(line), line.before);
        reverse.push({
          recordKind: line.record_kind,
          recordId: line.record_id,
          subAccountId: line.sub_account_id,
          before: line.after,
          after: line.before,
          versionBefore: current[i] ?? null,
          versionAfter: restored.version,
        });
        for (const item of (restored.events ?? [])) events.push(item);
      }

      const recorded = await appendAction(tx, ctx, {
        action: UNDO_ACTION,
        actionClass: 'reversible',
        lines: reverse,
        events,
        undoOf: entryId,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      });
      return { ok: true as const, entryId: recorded.entryId, eventIds: recorded.eventIds };
    });
  } catch (error) {
    if (error instanceof Refused) return error.result;
    if (sqlState(error) === UNIQUE_VIOLATION && constraintOf(error) === 'activity_log_undone_once') {
      return { ok: false, reason: 'already-undone' };
    }
    throw error;
  }
}

const IN_SCOPE = '(sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) OR (sub_account_id IS NULL AND (SELECT tenancy.sub_account_id()) IS NULL))';
const REFUSED = '42501';
const UNIQUE_VIOLATION = '23505';

function sqlState(error: unknown): string | null {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' ? code : null;
}

function constraintOf(error: unknown): string | null {
  const { constraint } = (error ?? {}) as { constraint?: unknown };
  return typeof constraint === 'string' ? constraint : null;
}

function refOf(line: LineRow): RecordRef {
  return { subAccountId: line.sub_account_id, recordKind: line.record_kind, recordId: line.record_id };
}
