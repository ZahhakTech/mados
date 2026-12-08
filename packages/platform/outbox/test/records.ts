// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase, PoolClient } from 'pg';
import type { ChangeLine, JsonObject, RecordRef, TenantContext, UndoTarget } from '../src/index.ts';
import { uuidv7 } from '../src/index.ts';

const KIND = 'contact';

function subAccountOf(ctx: TenantContext): string {
  if (ctx.subAccountId === null) throw new Error('test records live in a Sub-account');
  return ctx.subAccountId;
}

export async function createRecord(tx: ClientBase, ctx: TenantContext, state: JsonObject, id: string = uuidv7()): Promise<ChangeLine> {
  await tx.query(`INSERT INTO test_records (account_id, sub_account_id, kind, id, version, state) VALUES ($1, $2, $3, $4, 1, $5)`, [
    ctx.accountId,
    subAccountOf(ctx),
    KIND,
    id,
    state,
  ]);
  return { recordKind: KIND, recordId: id, before: null, after: state, versionBefore: null, versionAfter: 1 };
}

export async function writeRecord(tx: ClientBase, ctx: TenantContext, id: string, state: JsonObject | null): Promise<ChangeLine> {
  const old = await tx.query<{ version: string; state: JsonObject | null }>(
    `SELECT version, state FROM test_records WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND id = $4 FOR UPDATE`,
    [ctx.accountId, subAccountOf(ctx), KIND, id],
  );
  const row = old.rows[0];
  if (!row) throw new Error(`no record ${id}`);
  const updated = await tx.query<{ version: string }>(
    `UPDATE test_records SET version = version + 1, state = $5
     WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND id = $4 RETURNING version`,
    [ctx.accountId, subAccountOf(ctx), KIND, id, state],
  );
  return {
    recordKind: KIND,
    recordId: id,
    before: row.state,
    after: state,
    versionBefore: Number(row.version),
    versionAfter: Number(updated.rows[0]?.version),
  };
}

export async function readRecord(
  db: ClientBase | { query: ClientBase['query'] },
  ctx: TenantContext,
  id: string,
): Promise<{ version: number; state: JsonObject | null } | undefined> {
  const result = await db.query<{ version: string; state: JsonObject | null }>(
    `SELECT version, state FROM test_records WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND id = $4`,
    [ctx.accountId, subAccountOf(ctx), KIND, id],
  );
  const row = result.rows[0];
  return row ? { version: Number(row.version), state: row.state } : undefined;
}

export function undoTarget(ctx: TenantContext, onRestore?: (ref: RecordRef, state: JsonObject | null) => void): UndoTarget {
  return {
    lockVersion: async (tx: PoolClient, ref: RecordRef) => {
      const result = await tx.query<{ version: string }>(
        `SELECT version FROM test_records WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND id = $4 FOR UPDATE`,
        [ctx.accountId, ref.subAccountId, ref.recordKind, ref.recordId],
      );
      const row = result.rows[0];
      return row ? Number(row.version) : null;
    },
    restore: async (tx: PoolClient, ref: RecordRef, state: JsonObject | null) => {
      onRestore?.(ref, state);
      const result = await tx.query<{ version: string }>(
        `UPDATE test_records SET version = version + 1, state = $5
         WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND id = $4 RETURNING version`,
        [ctx.accountId, ref.subAccountId, ref.recordKind, ref.recordId, state],
      );
      const stage = (s: JsonObject | null) => (s && typeof s['stage'] === 'string' ? s['stage'] : null);
      return {
        version: Number(result.rows[0]?.version),
        events: [{ type: 'test.restored', schemaVersion: 1, recordKind: ref.recordKind, recordId: ref.recordId, data: { stage: stage(state) } }],
      };
    },
  };
}
