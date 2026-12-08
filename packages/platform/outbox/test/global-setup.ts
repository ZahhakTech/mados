// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { MIGRATOR_ROLE, migrateDatabase, urlForRole } from '@mados/db';
import pg from 'pg';
import { testDatabase } from './db.ts';

async function onServer(url: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  const target = testDatabase();
  if (!target) return undefined;
  if (!/^[a-z0-9_]+$/.test(target.name)) throw new Error(`unexpected database name ${target.name}`);
  const dropAll = async () => {
    const server = new pg.Client({ connectionString: target.server });
    await server.connect();
    try {
      const { rows } = await server.query<{ name: string }>(`SELECT datname AS name FROM pg_database WHERE datname ~ $1`, [`^${target.name}_[0-9a-f]{16}$`]);
      for (const { name } of rows) await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await server.query(`DROP DATABASE IF EXISTS ${target.name} WITH (FORCE)`);
    } finally {
      await server.end();
    }
  };
  await dropAll();
  await onServer(target.server, `CREATE DATABASE ${target.name}`);
  await migrateDatabase({ admin: target.url, migrator: urlForRole(target.url, MIGRATOR_ROLE) });
  return dropAll;
}
