// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { TenantContext } from '../src/index.ts';
import { uuidv7 } from '../src/index.ts';

export function worktreeDatabaseUrl(): string | undefined {
  const fromEnv = process.env['DATABASE_URL'];
  if (fromEnv) return fromEnv;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const file = path.join(dir, '.env.worktree');
    if (existsSync(file)) {
      const line = readFileSync(file, 'utf8')
        .split('\n')
        .find((l) => l.startsWith('DATABASE_URL='));
      return line?.slice('DATABASE_URL='.length).trim() || undefined;
    }
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function testDatabase(): { url: string; name: string; server: string } | undefined {
  const server = worktreeDatabaseUrl();
  if (!server) return undefined;
  const url = new URL(server);
  const name = `${url.pathname.slice(1)}_outbox`;
  url.pathname = `/${name}`;
  return { url: url.toString(), name, server };
}

export function databaseUrl(): string | undefined {
  return testDatabase()?.url;
}

export const HAS_DATABASE = databaseUrl() !== undefined;

export interface TestDb {
  schema: string;
  pool: pg.Pool;
  connect: (applicationName?: string) => Promise<pg.Client>;
  terminate: (applicationName: string) => Promise<number>;
  drop: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const base = testDatabase();
  if (!base) throw new Error('no database: run pnpm db:worktree create');
  const schema = `${base.name}_${uuidv7().replaceAll('-', '').slice(-16)}`;
  const target = new URL(base.url);
  target.pathname = `/${schema}`;
  const url = target.toString();
  const config = { connectionString: url };

  const server = new pg.Client({ connectionString: base.server });
  await server.connect();
  try {
    await server.query(`CREATE DATABASE ${schema} TEMPLATE ${base.name}`);
  } finally {
    await server.end();
  }
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE TABLE test_records (
      account_id uuid NOT NULL, sub_account_id uuid NOT NULL, kind text NOT NULL, id uuid NOT NULL,
      version bigint NOT NULL, state jsonb, PRIMARY KEY (account_id, sub_account_id, kind, id))`);
  } finally {
    await admin.end();
  }

  const pool = new pg.Pool({ ...config, max: 12 });
  pool.on('error', () => undefined);
  return {
    schema,
    pool,
    connect: async (applicationName = 'outbox-test') => {
      const client = new pg.Client({ ...config, application_name: applicationName });
      await client.connect();
      return client;
    },
    terminate: async (applicationName) => {
      const result = await pool.query(
        `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()`,
        [applicationName],
      );
      return result.rowCount ?? 0;
    },
    drop: async () => {
      await pool.end();
      const c = new pg.Client({ connectionString: base.server });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${schema} WITH (FORCE)`);
      await c.end();
    },
  };
}

export function tenant(subAccountId: string | null = uuidv7(), accountId: string = uuidv7()): TenantContext {
  return {
    accountId,
    subAccountId,
    principal: { kind: 'user', id: 'user-sam' },
    permissionVersion: 1,
  };
}
