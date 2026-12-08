// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { APP_ROLE, MIGRATOR_ROLE, databaseUrls, urlForRole } from '@mados/db';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

export interface TestUrls {
  server: string;
  name: string;
  admin: string;
  migrator: string;
  app: string;
}

export function testUrls(): TestUrls {
  const base = databaseUrls(process.env, PACKAGE_DIR);
  if (!base.admin) {
    throw new Error('These tests make their own database, so they need DATABASE_URL. Run `pnpm db:worktree create`.');
  }
  const url = new URL(base.admin);
  const name = `${url.pathname.slice(1)}_engine`;
  url.pathname = `/${name}`;
  const admin = url.toString();
  return { server: base.admin, name, admin, migrator: urlForRole(admin, MIGRATOR_ROLE), app: urlForRole(admin, APP_ROLE) };
}
