// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { migrateDatabase } from '@mados/db';
import pg from 'pg';
import { testUrls } from './db.ts';

async function onServer(url: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const urls = testUrls();
  if (!/^[a-z0-9_]+$/.test(urls.name)) throw new Error(`unexpected database name ${urls.name}`);
  await onServer(urls.server, `DROP DATABASE IF EXISTS ${urls.name} WITH (FORCE)`);
  await onServer(urls.server, `CREATE DATABASE ${urls.name}`);
  await migrateDatabase(urls);
  return async () => {
    await onServer(urls.server, `DROP DATABASE IF EXISTS ${urls.name} WITH (FORCE)`);
  };
}
