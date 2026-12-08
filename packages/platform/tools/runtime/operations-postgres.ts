// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase, Pool } from 'pg';
import type { OutsideAgain, OutsideNever } from '../src/define-tool.ts';
import type { ClaimResult, OperationKey, OperationRecord, OperationStore } from './operations.ts';

interface Row {
  tool: string;
  input_hash: string;
  state: 'running' | 'done';
  result: unknown;
  entry_id: string | null;
  created_at: Date;
  expires_at: Date;
  lease_until: Date | null;
  again: OutsideAgain | null;
  never_again: string | null;
}

function keyKind(key: OperationKey): 'account' | 'sub' {
  return key.subAccountId === null ? 'account' : 'sub';
}

function keyWhere(key: OperationKey): string {
  const sub = keyKind(key) === 'account' ? 'sub_account_id IS NULL AND $2::uuid IS NULL' : 'sub_account_id = $2';
  return `account_id = $1 AND ${sub} AND principal_kind = $3 AND principal_id = $4 AND operation_id = $5`;
}

function keyParams(key: OperationKey): unknown[] {
  return [key.accountId, key.subAccountId, key.principalKind, key.principalId, key.operationId];
}

function needsTransaction(tx: ClientBase | undefined): ClientBase {
  if (!tx) throw new Error('The Postgres operation store runs in the call\'s tenant transaction; give the runtime a database.');
  return tx;
}

async function read(db: ClientBase, key: OperationKey): Promise<OperationRecord | null> {
  const { rows } = await db.query<Row>({
    name: `tool_operations.find.4.${keyKind(key)}`,
    text: `SELECT tool::text AS tool, input_hash::text AS input_hash, state::text AS state, result::jsonb AS result, entry_id::text AS entry_id,
             created_at::timestamptz AS created_at, expires_at::timestamptz AS expires_at,
             lease_until::timestamptz AS lease_until, again::text AS again, never_again::text AS never_again
           FROM tool_operations WHERE ${keyWhere(key)}`,
    values: keyParams(key),
  });
  const row = rows[0];
  if (!row) return null;
  const existing: OperationRecord = {
    tool: row.tool,
    inputHash: row.input_hash,
    state: row.state,
    createdAt: row.created_at.getTime(),
    expiresAt: row.expires_at.getTime(),
  };
  if (row.state === 'done') existing.result = row.result;
  if (row.state === 'done' && row.entry_id !== null) existing.entryId = row.entry_id;
  if (row.state === 'running' && row.lease_until !== null && row.lease_until > row.created_at) {
    existing.leaseUntil = row.lease_until.getTime();
    if (row.again !== null) existing.again = row.again;
    if (row.never_again !== null) existing.never = row.never_again;
  }
  return existing;
}

export function createPostgresOperationStore(): OperationStore {
  return {
    async claim(key, record, tx) {
      const db = needsTransaction(tx);
      const claimed = await db.query<{ took_over: boolean }>({
        name: 'tool_operations.claim.4',
        text: `INSERT INTO tool_operations (account_id, sub_account_id, principal_kind, principal_id, operation_id,
           tool, input_hash, state, result, created_at, expires_at, holder)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', NULL, to_timestamp($8::float8 / 1000), to_timestamp($9::float8 / 1000), $10::uuid)
         ON CONFLICT ON CONSTRAINT tool_operations_key DO UPDATE
           SET tool = EXCLUDED.tool, input_hash = EXCLUDED.input_hash, state = 'running', result = NULL, entry_id = NULL,
               created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, holder = EXCLUDED.holder, lease_until = NULL, never_again = NULL,
               -- Kept on a takeover until the new holder leases it, so RETURNING tells a takeover
               -- from a key whose time was up; no lease means nobody takes it over meanwhile.
               again = CASE WHEN tool_operations.expires_at <= EXCLUDED.created_at THEN NULL ELSE tool_operations.again END
           WHERE tool_operations.expires_at <= EXCLUDED.created_at
              OR (tool_operations.state = 'running' AND tool_operations.lease_until <= EXCLUDED.created_at
                  AND tool_operations.lease_until > tool_operations.created_at AND tool_operations.again IS NOT NULL
                  AND tool_operations.tool = EXCLUDED.tool AND tool_operations.input_hash = EXCLUDED.input_hash)
         RETURNING (xmax <> 0 AND again IS NOT NULL) AS took_over`,
        values: [...keyParams(key), record.tool, record.inputHash, record.createdAt, record.expiresAt, record.holder ?? null],
      });
      if (claimed.rowCount === 1) return (claimed.rows[0]?.took_over === true ? { status: 'claimed', tookOver: true } : { status: 'claimed' }) satisfies ClaimResult;
      const existing = await read(db, key);
      if (!existing) throw new Error('an operation conflicted on its key but cannot be read back');
      return { status: 'existing', record: existing };
    },

    async find(key, now, tx) {
      const existing = await read(needsTransaction(tx), key);
      return existing && existing.expiresAt > now ? existing : null;
    },

    async complete(key, result, tx, entryId, holder) {
      const db = needsTransaction(tx);
      const updated = await db.query({
        name: `tool_operations.complete.4.${keyKind(key)}`,
        text: `UPDATE tool_operations SET state = 'done', result = $6::jsonb, entry_id = $7::uuid, lease_until = NULL, again = NULL, never_again = NULL
               WHERE ${keyWhere(key)} AND ($8::uuid IS NULL OR holder = $8::uuid)`,
        values: [...keyParams(key), JSON.stringify(result ?? null), entryId ?? null, holder ?? null],
      });
      if (updated.rowCount !== 1) throw new Error('an operation was completed without its claim');
    },

    async abandon(key, tx, holder) {
      await needsTransaction(tx).query({
        name: `tool_operations.abandon.3.${keyKind(key)}`,
        text: `UPDATE tool_operations SET created_at = to_timestamp(0), expires_at = to_timestamp(1), lease_until = NULL, again = NULL, never_again = NULL
               WHERE ${keyWhere(key)} AND state = 'running' AND ($6::uuid IS NULL OR holder = $6::uuid)`,
        values: [...keyParams(key), holder ?? null],
      });
    },

    async lease(key, holder, lease, tx) {
      const never: OutsideNever | null = lease.again !== null && typeof lease.again === 'object' ? lease.again : null;
      const leased = await needsTransaction(tx).query({
        name: `tool_operations.lease.2.${keyKind(key)}`,
        text: `UPDATE tool_operations SET lease_until = to_timestamp($7::float8 / 1000), again = $8::text, never_again = $9::text
               WHERE ${keyWhere(key)} AND state = 'running' AND holder = $6::uuid`,
        values: [...keyParams(key), holder, lease.until, typeof lease.again === 'string' ? lease.again : null, never?.never ?? null],
      });
      return leased.rowCount === 1;
    },

    async hold(key, holder, tx) {
      const held = await needsTransaction(tx).query({
        name: `tool_operations.hold.${keyKind(key)}`,
        text: `SELECT 1 FROM tool_operations WHERE ${keyWhere(key)} AND state = 'running' AND holder = $6::uuid FOR UPDATE`,
        values: [...keyParams(key), holder],
      });
      return held.rowCount === 1;
    },

    release(_key, tx) {
      needsTransaction(tx);
      return Promise.resolve();
    },
  };
}

export interface SweepOptions {
  now?: number;
  batchSize?: number;
}

export async function sweepOperations(db: Pool | ClientBase, options: SweepOptions = {}): Promise<number> {
  const now = options.now ?? null;
  const batchSize = options.batchSize ?? 1000;
  let total = 0;
  for (;;) {
    const deleted = await db.query<{ n: string }>(
      `WITH gone AS (
         DELETE FROM tool_operations WHERE ctid IN (
           SELECT ctid FROM tool_operations WHERE expires_at < coalesce(to_timestamp($1::float8 / 1000), now()) LIMIT $2)
         RETURNING result),
       sealed AS (
         DELETE FROM secrets.secrets WHERE purpose = 'tools.shown-once'
           AND id IN (SELECT (result->>'$shownOnce')::uuid FROM gone WHERE jsonb_typeof(result) = 'object' AND result ? '$shownOnce'))
       SELECT count(*)::text AS n FROM gone`,
      [now, batchSize],
    );
    const count = Number(deleted.rows[0]?.n ?? 0);
    total += count;
    if (count < batchSize) return total;
  }
}

export async function sweepAttempts(db: Pool | ClientBase, options: SweepOptions = {}): Promise<number> {
  const now = options.now ?? null;
  const batchSize = options.batchSize ?? 1000;
  let total = 0;
  for (;;) {
    const deleted = await db.query(
      'DELETE FROM tool_attempts WHERE ctid IN (SELECT ctid FROM tool_attempts WHERE forget_at < coalesce(to_timestamp($1::float8 / 1000), now()) LIMIT $2)',
      [now, batchSize],
    );
    const count = deleted.rowCount ?? 0;
    total += count;
    if (count < batchSize) return total;
  }
}

export async function sweepInboundRequests(db: Pool | ClientBase): Promise<number> {
  const deleted = await db.query("DELETE FROM inbound_requests WHERE received_at < now() - interval '30 days' OR (status = 'rejected' AND received_at < now() - interval '1 day')");
  return deleted.rowCount ?? 0;
}

export function scheduleOperationSweep(
  pool: Pool,
  options: { intervalMs?: number; onError?: (error: unknown) => void } = {},
): { stop(): void } {
  const timer = setInterval(() => {
    sweepOperations(pool).catch((error: unknown) => options.onError?.(error));
    sweepAttempts(pool).catch((error: unknown) => options.onError?.(error));
    sweepInboundRequests(pool).catch((error: unknown) => options.onError?.(error));
  }, options.intervalMs ?? 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
