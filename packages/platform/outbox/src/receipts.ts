// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase, Pool, PoolClient } from 'pg';
import { transactionTenant } from './actions.ts';
import { inTransaction } from './transaction.ts';
import type { OutboxEvent } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export const RECEIPT_RETENTION_MS = 8 * DAY_MS;
export const OUTBOX_RETENTION_MS = 7 * DAY_MS;

class AlreadyApplied extends Error {}

export async function applyOnce(
  pool: Pool,
  consumer: string,
  event: Pick<OutboxEvent, 'eventId' | 'accountId' | 'subAccountId'>,
  effect: (tx: PoolClient) => Promise<void>,
): Promise<'applied' | 'duplicate'> {
  try {
    await inTransaction(pool, async (tx) => {
      if (!(await recordReceipt(tx, consumer, event))) throw new AlreadyApplied();
      await effect(tx);
    });
    return 'applied';
  } catch (error) {
    if (error instanceof AlreadyApplied) return 'duplicate';
    throw error;
  }
}

export async function recordReceipt(
  tx: ClientBase,
  consumer: string,
  event: Pick<OutboxEvent, 'eventId' | 'accountId' | 'subAccountId'>,
): Promise<boolean> {
  if ((await transactionTenant(tx)) !== null) {
    const { rows } = await tx.query<{ first: boolean }>('SELECT outbox_record_receipt($1, $2::uuid) AS first', [consumer, event.eventId]);
    return rows[0]?.first === true;
  }
  const inserted = await tx.query(
    `INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT (consumer, event_id) DO NOTHING`,
    [consumer, event.eventId, event.accountId, event.subAccountId],
  );
  return inserted.rowCount === 1;
}

export const RETENTION_KEYS = { outbox: 'mados.outbox-prune', receipts: 'mados.outbox-receipts-prune' } as const;

async function pruneUnder(db: ClientBase | Pool, key: string, table: 'outbox_events' | 'outbox_receipts', column: 'created_at' | 'applied_at', olderThanMs: number): Promise<number> {
  const result = await db.query(
    `WITH lease AS (SELECT pg_try_advisory_xact_lock(hashtextextended($2 || ':' || current_schema(), 0)) AS held)
     DELETE FROM ${table} WHERE (SELECT held FROM lease) AND ${column} < now() - make_interval(secs => $1::float8 / 1000)`,
    [olderThanMs, key],
  );
  return result.rowCount ?? 0;
}

export function pruneReceipts(db: ClientBase | Pool, olderThanMs: number = RECEIPT_RETENTION_MS): Promise<number> {
  return pruneUnder(db, RETENTION_KEYS.receipts, 'outbox_receipts', 'applied_at', olderThanMs);
}

export function pruneOutbox(db: ClientBase | Pool, olderThanMs: number = OUTBOX_RETENTION_MS): Promise<number> {
  return pruneUnder(db, RETENTION_KEYS.outbox, 'outbox_events', 'created_at', olderThanMs);
}

export async function withinRetention<T extends Pick<OutboxEvent, 'createdAt'>>(db: ClientBase | Pool, events: readonly T[], retentionMs: number = OUTBOX_RETENTION_MS): Promise<T[]> {
  if (events.length === 0) return [];
  const { rows } = await db.query<{ n: number }>(
    `SELECT t.n::int AS n FROM unnest($1::timestamptz[]) WITH ORDINALITY AS t(at, n) WHERE t.at >= now() - make_interval(secs => $2::float8 / 1000)`,
    [events.map((event) => new Date(event.createdAt)), retentionMs],
  );
  const kept = new Set(rows.map((row) => row.n - 1));
  return events.filter((_, n) => kept.has(n));
}
