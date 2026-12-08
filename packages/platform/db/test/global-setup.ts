// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { migrateDatabase } from '../src/migrate.ts';
import { databaseUrls } from '../src/urls.ts';

export default async function setup(): Promise<void> {
  const urls = databaseUrls(process.env, fileURLToPath(new URL('..', import.meta.url)));
  await migrateDatabase(urls);
}
