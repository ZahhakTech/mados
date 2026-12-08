// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

interface Queryable {
  query<R extends object>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export async function purgeTrash(db: Queryable, before: Date, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ ids: string[] }>('SELECT tenancy.purge_trash($1::timestamptz, $2::integer)::text[] AS ids', [before.toISOString(), limit]);
  return rows[0]?.ids ?? [];
}

export async function purgeClosedAccount(db: Queryable, limit: number): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT tenancy.purge_closed_account($1::integer) AS n', [limit]);
  return rows[0]?.n ?? 0;
}

export async function purgeDeletedSubAccounts(db: Queryable, limit: number): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT tenancy.purge_deleted_sub_accounts($1::integer) AS n', [limit]);
  return rows[0]?.n ?? 0;
}
