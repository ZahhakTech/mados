// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratorPool } from './world.ts';

const CREDENTIAL_NAME = '(^|_)(codes?|urls?|pins?|passcodes?)(_|$)';

const SCANNED = `(n.nspname = 'public' OR (pg_get_userbyid(n.nspowner) = 'mados_migrator' AND n.nspname NOT IN ('drizzle', 'secrets')))`;

async function undeclared(db: pg.Pool | pg.PoolClient): Promise<string[]> {
  const { rows } = await db.query<{ relation: string; column: string; type: string }>(
    `SELECT n.nspname || '.' || c.relname AS relation, a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${SCANNED}
        AND a.attname ~ $1
        AND (a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype, 'bytea'::regtype, 'json'::regtype, 'jsonb'::regtype, 'uuid'::regtype)
             OR a.atttypid IN ('text[]'::regtype, 'varchar[]'::regtype, 'bytea[]'::regtype, 'jsonb[]'::regtype, 'uuid[]'::regtype))
        AND NOT (a.atttypid = 'uuid'::regtype AND EXISTS (
          SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid = 'secrets.secrets'::regclass AND a.attnum = ANY (k.conkey)))
        AND NOT EXISTS (SELECT 1 FROM secrets.plain_columns p WHERE p.relation = n.nspname || '.' || c.relname AND p.column_name = a.attname)
      ORDER BY 1, 2`,
    [CREDENTIAL_NAME],
  );
  return rows.map((r) => `${r.relation}.${r.column} (${r.type}): declare it in secrets.plain_columns in its package's migration, with why and bearer (true when whoever holds its value acts with it), or keep it in the secrets store`);
}

let db: pg.Pool;

beforeAll(() => {
  db = migratorPool();
});

afterAll(async () => {
  await db.end();
});

describe('columns named like a code, an address or a pin', () => {
  it('are each declared once, saying whether they hold a bearer value', async () => {
    expect(await undeclared(db)).toEqual([]);
  });

  it('the check refuses a new one that no declaration covers', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TABLE public.credential_check_probe (id uuid PRIMARY KEY, promo_code text, page_url text)');
      expect((await undeclared(client)).filter((line) => line.startsWith('public.credential_check_probe.'))).toEqual([
        expect.stringContaining('public.credential_check_probe.page_url (text)'),
        expect.stringContaining('public.credential_check_probe.promo_code (text)'),
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
