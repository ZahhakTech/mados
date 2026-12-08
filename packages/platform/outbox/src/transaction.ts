// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool, PoolClient } from 'pg';

export class OutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super('COMMIT failed; the transaction may have committed', { cause });
    this.name = 'OutcomeUnknownError';
  }
}

export async function inTransaction<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  let destroy = false;
  try {
    try {
      await tx.query('BEGIN');
    } catch (error) {
      destroy = true;
      throw error;
    }
    let out: T;
    try {
      out = await fn(tx);
    } catch (error) {
      try {
        await tx.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw error;
    }
    try {
      await tx.query('COMMIT');
    } catch (error) {
      destroy = true;
      throw new OutcomeUnknownError(error);
    }
    return out;
  } finally {
    tx.release(destroy);
  }
}
