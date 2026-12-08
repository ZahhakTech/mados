// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { rewrapDataKeys } from '../secrets.ts';
import { databaseUrls } from '../urls.ts';

const client = new pg.Client({ connectionString: databaseUrls().migrator });
try {
  await client.connect();
  await client.query('BEGIN');
  const rewrapped = await rewrapDataKeys(client);
  await client.query('COMMIT');
  console.log(JSON.stringify({ rewrapped }));
} catch (err) {
  await client.query('ROLLBACK').catch(() => undefined);
  console.log(`ERROR env ${(err as Error).message.replaceAll('\n', ' ')}`);
  process.exitCode = 3;
} finally {
  await client.end().catch(() => undefined);
}
