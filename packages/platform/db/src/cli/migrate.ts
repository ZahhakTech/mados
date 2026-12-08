// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { migrateDatabase } from '../migrate.ts';
import { databaseUrls } from '../urls.ts';

try {
  const urls = databaseUrls();
  const packages = await migrateDatabase(urls);
  console.log(JSON.stringify({ migrated: true, database: new URL(urls.migrator).pathname.slice(1), packages }));
} catch (err) {
  const message = (err as Error).message.replaceAll('\n', ' ');
  console.log(`ERROR env ${message}. If older code built this database, run pnpm db:worktree create to rebuild it`);
  process.exit(3);
}
