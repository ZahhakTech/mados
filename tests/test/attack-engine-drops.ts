// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase, type TenantDatabase } from '@mados/db';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { terminate, type DropConfig, type DropSummary } from './attack-engine.ts';

const config = JSON.parse(process.env['ATTACK_DROPS'] ?? '{}') as DropConfig;
const { ctx, tag } = config;
const admin = new pg.Client({ connectionString: config.admin });
await admin.connect();
const MAX = 6;
const pool = new pg.Pool({ connectionString: config.app, max: MAX, application_name: `${tag}-app` });
const db = createTenantDatabase(pool);
const done = (summary: Omit<DropSummary, 'survived'>) => {
  process.stdout.write(`${JSON.stringify({ survived: true, ...summary })}\n`);
};
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function unheard(p: pg.Pool): TenantDatabase['withTenantClient'] {
  return async (c, fn) => {
    const client = await p.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT tenancy.enter($1::uuid, $2::uuid, $3, $4, $5)', [c.accountId, c.subAccountId, c.principal.kind, c.principal.id, null]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  };
}

if (config.mode === 'drizzle-borrowed') {
  try {
    await db.withTenant(ctx, async () => {
      await terminate(admin, tag);
      await sleep(300);
    });
    done({ error: 'none' });
  } catch (err) {
    done({ error: message(err) });
  }
} else {
  const withTenantClient = config.impl === 'unheard' ? unheard(pool) : db.withTenantClient.bind(db);
  let calls = 0;
  let failures = 0;
  const call = async (fn: (client: pg.PoolClient) => Promise<unknown>) => {
    calls++;
    try {
      await withTenantClient(ctx, fn);
    } catch {
      failures++;
    }
  };
  const quick = async (client: pg.PoolClient) => {
    for (let n = 0; n < 3; n++) await client.query('SELECT 1');
  };

  for (let round = 0; round < 5; round++) {
    await call(async (client) => {
      await client.query('SELECT 1');
      await terminate(admin, tag);
      await sleep(100);
    });
  }
  for (let round = 0; round < 30; round++) {
    const work = Array.from({ length: MAX }, () => call(quick));
    await sleep(Math.random() * 6);
    await terminate(admin, tag);
    await Promise.all(work);
  }
  for (let round = 0; round < 20; round++) {
    await Promise.all(Array.from({ length: MAX }, () => call(quick)));
    await terminate(admin, tag);
    await Promise.all(Array.from({ length: MAX }, () => call(quick)));
  }
  await sleep(200);
  let recovered = true;
  for (let n = 0; n < 10; n++) {
    try {
      await withTenantClient(ctx, quick);
    } catch {
      recovered = false;
    }
  }
  const { rows } = await admin.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_stat_activity WHERE application_name LIKE $1 AND state LIKE 'idle in transaction%'`,
    [`${tag}%`],
  );
  done({
    calls,
    failures,
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    recovered,
    idleInTransaction: Number(rows[0]?.n ?? 0),
  });
}
await admin.end();
await pool.end();
process.exit(0);
