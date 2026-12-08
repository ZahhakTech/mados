// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '../src/schema.ts';
import { APP_ROLE, MIGRATOR_ROLE } from '../src/urls.ts';
import { tenancyRuleBreaks } from './tenancy-rules.ts';
import { migratorPool } from './world.ts';

let db: pg.Pool;

beforeAll(() => {
  db = migratorPool();
});

afterAll(async () => {
  await db.end();
});

describe('database roles', () => {
  it('the app role is no superuser, cannot bypass row-level security and inherits nothing', async () => {
    const { rows } = await db.query(
      `SELECT rolname, rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb
       FROM pg_roles WHERE rolname IN ($1, $2) ORDER BY rolname`,
      [APP_ROLE, MIGRATOR_ROLE],
    );
    expect(rows).toEqual([
      { rolname: APP_ROLE, rolsuper: false, rolbypassrls: false, rolinherit: false, rolcreaterole: false, rolcreatedb: false },
      { rolname: MIGRATOR_ROLE, rolsuper: false, rolbypassrls: false, rolinherit: true, rolcreaterole: false, rolcreatedb: false },
    ]);
  });

  it('the app role is a member of no other role', async () => {
    const { rows } = await db.query(
      `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
      [APP_ROLE],
    );
    expect(rows).toEqual([]);
  });

  it("every package's tables follow the tenancy rules", async () => {
    expect(await tenancyRuleBreaks(db)).toEqual([]);
  });

  it("the tenancy rules accept db's own app-reachable tables and other packages' that follow them", async () => {
    const { rows } = await db.query<{ table: string }>(
      `SELECT n.nspname || '.' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege($1, c.oid, 'SELECT') ORDER BY 1`,
      [APP_ROLE],
    );
    const tables = rows.map((r) => r.table);
    for (const own of Object.values(schema).map((t) => `public.${getTableConfig(t).name}`)) expect(tables).toContain(own);
    expect(tables).toEqual(expect.arrayContaining(['public.roles', 'public.activity_log', 'wallet.balance_row']));
  });

  it('the tenancy rules refuse a table that breaks them', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE TABLE public.rule_test_parent (account_id uuid NOT NULL, id uuid PRIMARY KEY)`);
      await client.query(`CREATE TABLE public.rule_test_open (
        sub_account_id uuid NOT NULL, account_id uuid NOT NULL, id uuid PRIMARY KEY,
        parent_id uuid REFERENCES public.rule_test_parent (id))`);
      await client.query(`ALTER TABLE public.rule_test_open ENABLE ROW LEVEL SECURITY`);
      await client.query(`CREATE POLICY app_any ON public.rule_test_open FOR SELECT TO ${APP_ROLE} USING (true)`);
      await client.query(`GRANT SELECT, INSERT, TRUNCATE ON public.rule_test_open TO ${APP_ROLE}`);
      await client.query(`GRANT SELECT ON public.rule_test_parent TO PUBLIC`);
      const breaks = (await tenancyRuleBreaks(client)).filter((b) => b.startsWith('public.rule_test_'));
      await client.query('ROLLBACK');
      expect(breaks).toEqual([
        'public.rule_test_open: app policy app_any does not test tenancy.account_id(): true',
        'public.rule_test_open: app policy app_any passes with a constant true',
        `public.rule_test_open: foreign key rule_test_open_parent_id_fkey (parent_id) leaves out account_id`,
        `public.rule_test_open: grants TRUNCATE to ${APP_ROLE}`,
        `public.rule_test_open: no migrator_all policy for ${MIGRATOR_ROLE}`,
        'public.rule_test_open: no primary or unique key holds sub_account_id and account_id',
        'public.rule_test_open: no app policy covers INSERT',
        'public.rule_test_open: row-level security is not forced',
        `public.rule_test_parent: ${APP_ROLE} has privileges but no policy`,
        'public.rule_test_parent: grants SELECT to PUBLIC',
        `public.rule_test_parent: no migrator_all policy for ${MIGRATOR_ROLE}`,
        'public.rule_test_parent: no primary or unique key holds account_id',
        'public.rule_test_parent: row-level security is not enabled',
        'public.rule_test_parent: row-level security is not forced',
      ].sort());
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('the app role reaches no table outside the checked schemas, and creates nothing', async () => {
    const { rows } = await db.query<{ table: string }>(
      `SELECT n.nspname || '.' || c.relname AS table
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND NOT (n.nspname = 'public' OR (pg_get_userbyid(n.nspowner) = $2 AND n.nspname <> 'drizzle'))
         AND (has_table_privilege($1, c.oid, 'SELECT') OR has_table_privilege($1, c.oid, 'INSERT')
           OR has_table_privilege($1, c.oid, 'UPDATE') OR has_table_privilege($1, c.oid, 'DELETE'))
       ORDER BY 1`,
      [APP_ROLE, MIGRATOR_ROLE],
    );
    expect(rows).toEqual([]);
    const { rows: create } = await db.query(
      `SELECT has_schema_privilege($1, 'public', 'CREATE') AS public, has_schema_privilege($1, 'tenancy', 'CREATE') AS tenancy,
              has_database_privilege($1, current_database(), 'CREATE') AS database`,
      [APP_ROLE],
    );
    expect(create).toEqual([{ public: false, tenancy: false, database: false }]);
  });

  it('no policy lets the app role or everyone pass with a constant true', async () => {
    const { rows } = await db.query(
      `SELECT tablename, policyname, roles::text[] AS roles FROM pg_policies
       WHERE schemaname = 'public' AND (qual = 'true' OR with_check = 'true') AND roles::text[] <> ARRAY[$1]::text[]`,
      [MIGRATOR_ROLE],
    );
    expect(rows).toEqual([]);
  });
});

describe('the Drizzle schema', () => {
  it('matches the migrated columns, types and nullability', async () => {
    const { rows } = await db.query<{ table: string; column: string; type: string; nullable: boolean }>(
      `SELECT table_name AS table, column_name AS column, udt_name AS type, is_nullable = 'YES' AS nullable
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY ($1)
       ORDER BY table_name, column_name`,
      [Object.values(schema).map((t) => getTableConfig(t).name)],
    );
    const udt: Record<string, string> = {
      uuid: 'uuid',
      text: 'text',
      boolean: 'bool',
      timestamp: 'timestamptz',
      bigint: 'int8',
      integer: 'int4',
      smallint: 'int2',
      numeric: 'numeric',
      date: 'date',
    };
    const expected = Object.values(schema)
      .flatMap((table: PgTable) => {
        const config = getTableConfig(table);
        return config.columns.map((c) => ({
          table: config.name,
          column: c.name,
          type: udt[c.getSQLType().replace(/ .*|\(.*/, '')] ?? c.getSQLType(),
          nullable: !c.notNull,
        }));
      })
      .sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
    expect(rows).toEqual(expected);
  });
});
