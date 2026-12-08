// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ROLE, MIGRATOR_ROLE, databaseUrls, urlForRole, workspaceRoot } from '@mados/db';
import pg from 'pg';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

export interface DatabaseTarget {
  name: string;
  admin: string;
  migrator: string;
  app: string;
}

export function serverUrl(env: NodeJS.ProcessEnv = process.env): string {
  const urls = databaseUrls(env, PACKAGE_DIR);
  if (!urls.admin) {
    throw new Error('The end-to-end harness makes its own databases, so it needs DATABASE_URL. Run `pnpm db:worktree create`.');
  }
  return urls.admin;
}

const NAME = /^[a-z0-9_]{1,63}$/;

export function databaseTarget(name: string, server: string = serverUrl()): DatabaseTarget {
  if (!NAME.test(name)) throw new Error(`unexpected database name ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  const admin = url.toString();
  return { name, admin, migrator: urlForRole(admin, MIGRATOR_ROLE), app: urlForRole(admin, APP_ROLE) };
}

export function baseName(server: string = serverUrl()): string {
  return new URL(server).pathname.slice(1);
}

const RUN_ENV = 'MADOS_E2E_RUN';
const RUN = /^p([0-9a-z]{1,8})x[0-9a-f]{4}$/;

export function startRun(): string {
  const run = `p${process.pid.toString(36)}x${randomBytes(2).toString('hex')}`;
  process.env[RUN_ENV] = run;
  return run;
}

export function harnessPrefix(server: string = serverUrl()): string {
  const run = process.env[RUN_ENV];
  return run !== undefined && RUN.test(run) ? `${baseName(server)}_e2e_${run}` : `${baseName(server)}_e2e`;
}

export function templateTarget(server: string = serverUrl()): DatabaseTarget {
  return databaseTarget(harnessPrefix(server), server);
}

async function onServer(server: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function dropDatabase(target: DatabaseTarget, server: string = serverUrl()): Promise<void> {
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    let fewest = Infinity;
    let fell = Date.now();
    for (const end = Date.now() + 10_000; Date.now() < end && Date.now() - fell < 500; ) {
      const { rows } = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = $1', [target.name]);
      const connected = Number(rows[0]?.n ?? 0);
      if (connected === 0) break;
      if (connected < fewest) [fewest, fell] = [connected, Date.now()];
      await new Promise((done) => setTimeout(done, 50));
    }
    await client.query(`DROP DATABASE IF EXISTS ${target.name} WITH (FORCE)`);
  } finally {
    await client.end();
  }
}

export async function endPool(pool: pg.Pool): Promise<void> {
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  let open = pool.totalCount;
  const closed = new Promise<void>((resolve) => {
    if (open === 0) resolve();
    pool.on('remove', () => {
      if (--open <= 0) resolve();
    });
  });
  await pool.end().catch(() => undefined);
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function namedFrom(client: pg.Client, prefix: string): Promise<string[]> {
  const { rows } = await client.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname = $1 OR datname LIKE $2 ORDER BY datname`, [
    prefix,
    `${prefix.replaceAll('_', '\\_')}\\_%`,
  ]);
  return rows.map((row) => row.datname).filter((name) => NAME.test(name));
}

export async function dropHarnessDatabases(server: string = serverUrl()): Promise<string[]> {
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    const names = await namedFrom(client, harnessPrefix(server));
    for (const name of names) await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    return names;
  } finally {
    await client.end();
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function dropStaleHarnessDatabases(server: string = serverUrl()): Promise<string[]> {
  const prefix = `${baseName(server)}_e2e`;
  const own = harnessPrefix(server);
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    const dropped: string[] = [];
    for (const name of await namedFrom(client, prefix)) {
      if (name === own || name.startsWith(`${own}_`)) continue;
      const run = RUN.exec(name.slice(prefix.length + 1).split('_')[0] ?? '');
      if (run !== null) {
        if (alive(Number.parseInt(run[1] ?? '', 36))) continue;
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        dropped.push(name);
        continue;
      }
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name}`);
        dropped.push(name);
      } catch {
      }
    }
    return dropped;
  } finally {
    await client.end();
  }
}

export async function createMigratedDatabase(target: DatabaseTarget, server: string = serverUrl()): Promise<void> {
  await dropDatabase(target, server);
  await onServer(server, `CREATE DATABASE ${target.name}`);
  const root = workspaceRoot();
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: target.admin };
  delete env['DATABASE_MIGRATOR_URL'];
  delete env['DATABASE_APP_URL'];
  const result = spawnSync(process.execPath, [path.join(root, 'packages/platform/db/src/cli/migrate.ts')], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`pnpm db:migrate failed on ${target.name}: ${`${result.stdout}${result.stderr}`.trim()}`);
  }
}

interface Session {
  pid: number;
  application_name: string;
  state: string | null;
  query: string;
}

async function sessionsOn(client: pg.Client, name: string): Promise<Session[]> {
  const { rows } = await client.query<Session>(
    `SELECT pid, application_name, state, left(regexp_replace(query, '\\s+', ' ', 'g'), 100) AS query
       FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid() ORDER BY pid`,
    [name],
  );
  return rows;
}

const described = (sessions: readonly Session[]) =>
  sessions.map((s) => `pid ${s.pid}${s.application_name ? ` ${s.application_name}` : ''} ${s.state ?? 'no state'}: ${s.query || '(no query)'}`).join('; ');

export async function sealTemplate(target: DatabaseTarget, server: string = serverUrl()): Promise<void> {
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    await client.query(`ALTER DATABASE ${target.name} WITH ALLOW_CONNECTIONS false`);
    const left = await sessionsOn(client, target.name);
    if (left.length === 0) return;
    console.error(`harness template ${target.name}: ending ${left.length} session(s) its harness left on it: ${described(left)}`);
    const end = Date.now() + 30_000;
    for (;;) {
      await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [target.name]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const still = await sessionsOn(client, target.name);
      if (still.length === 0) return;
      if (Date.now() > end) throw new Error(`the template ${target.name} still has ${still.length} session(s) 30 s after they were ended: ${described(still)}`);
    }
  } finally {
    await client.end();
  }
}

export async function copyDatabase(target: DatabaseTarget, source: string, server: string = serverUrl()): Promise<void> {
  const client = new pg.Client({ connectionString: server });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE ${target.name} TEMPLATE ${source}`);
  } catch (error) {
    if ((error as { code?: string }).code !== '55006') throw error;
    const holding = await sessionsOn(client, source).catch(() => []);
    throw new Error(`${(error as Error).message}: ${holding.length ? described(holding) : 'the session ended meanwhile'}`, { cause: error });
  } finally {
    await client.end();
  }
}

export async function cloneTemplate(template: DatabaseTarget = templateTarget(), server: string = serverUrl()): Promise<DatabaseTarget> {
  const target = databaseTarget(`${template.name}_${randomBytes(4).toString('hex')}`, server);
  await copyDatabase(target, template.name, server);
  return target;
}
