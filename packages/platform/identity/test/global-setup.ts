// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { databaseUrls, migrateDatabase } from '@mados/db';

export default async function setup(): Promise<void> {
  await migrateDatabase(databaseUrls(process.env, fileURLToPath(new URL('..', import.meta.url))));
}
