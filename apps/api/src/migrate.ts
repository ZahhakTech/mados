// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { APP_ROLE, MIGRATOR_ROLE, ensureRoles, migrateDatabase, urlForRole } from '@mados/db';
import { journalGaps } from '@mados/tools';
import pg from 'pg';
import type { Config } from './config.ts';

function onDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(name)}`;
  return u.toString();
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, application_name: 'mados-migrate' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function ensureDatabase(admin: pg.Client, name: string): Promise<boolean> {
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (rowCount) return false;
  const quoted = admin.escapeIdentifier(name);
  try {
    await admin.query(`CREATE DATABASE ${quoted} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8'`);
  } catch (error) {
    if ((error as { code?: string }).code !== '22023') throw error;
    await admin.query(`CREATE DATABASE ${quoted} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LC_COLLATE 'C' LC_CTYPE 'C'`);
  }
  return true;
}

async function setPassword(admin: pg.Client, role: string, password: string): Promise<void> {
  const { rows } = await admin.query<{ sql: string }>("SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [role, password]);
  const sql = rows[0]?.sql;
  if (!sql) throw new Error(`could not write the password statement for ${role}`);
  await admin.query(sql);
}

export interface MigrateReport {
  created: string[];
  roles: 'ensured' | 'not-managed';
  packages: string[];
}

export async function migrate(config: Config): Promise<MigrateReport> {
  const created: string[] = [];
  let roles: MigrateReport['roles'] = 'not-managed';
  const { admin } = config.database;
  if (admin) {
    const name = config.database.name;
    await withClient(admin, async (client) => {
      if (await ensureDatabase(client, name)) created.push(name);
    });
    const onCell = onDatabase(admin, name);
    await ensureRoles(onCell);
    roles = 'ensured';
    await withClient(onCell, async (client) => {
      for (const [role, variable] of [
        [MIGRATOR_ROLE, 'MADOS_DB_MIGRATOR_PASSWORD'],
        [APP_ROLE, 'MADOS_DB_APP_PASSWORD'],
      ] as const) {
        const password = config.env[variable];
        if (password) await setPassword(client, role, password);
      }
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    });

    const zitadelPassword = config.env['MADOS_DB_ZITADEL_PASSWORD'];
    if (zitadelPassword) {
      await withClient(admin, async (client) => {
        await client.query(`DO $$ BEGIN CREATE ROLE zitadel LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
        await setPassword(client, 'zitadel', zitadelPassword);
        if (await ensureDatabase(client, 'zitadel')) created.push('zitadel');
        await client.query('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE zitadel TO zitadel');
      });
      await withClient(onDatabase(admin, 'zitadel'), async (client) => {
        await client.query('GRANT USAGE, CREATE ON SCHEMA public TO zitadel');
      });
    }
  }
  const packages = await migrateDatabase({ admin: null, migrator: config.database.migrator });
  const journal = new pg.Pool({ connectionString: config.database.migrator, max: 1, application_name: 'mados-migrate' });
  try {
    const gaps = await journalGaps(journal);
    if (gaps.unapplied.length > 0) throw new Error(`the recovery journal keeps ${gaps.unapplied.join(', ')} with no applier, so a restore would not apply them again`);
  } finally {
    await journal.end();
  }
  return { created, roles, packages };
}

export function describeTarget(config: Config): string {
  const u = new URL(urlForRole(config.database.migrator, MIGRATOR_ROLE));
  return `${u.pathname.slice(1)} at ${u.searchParams.get('host') ?? u.host}`;
}
