// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const APP_ROLE = 'mados_app';
export const MIGRATOR_ROLE = 'mados_migrator';

export interface DatabaseUrls {
  admin: string | null;
  migrator: string;
  app: string;
}

export function urlForRole(url: string, role: string): string {
  const u = new URL(url);
  u.username = role;
  u.password = '';
  return u.toString();
}

export function readWorktreeEnv(from: string): Record<string, string> {
  let dir = path.resolve(from);
  for (;;) {
    const file = path.join(dir, '.env.worktree');
    if (existsSync(file)) {
      const env: Record<string, string> = {};
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (match?.[1] !== undefined && match[2] !== undefined) env[match[1]] = match[2];
      }
      return env;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return {};
    dir = parent;
  }
}

export function databaseUrls(env: NodeJS.ProcessEnv = process.env, from: string = process.cwd()): DatabaseUrls {
  const file = readWorktreeEnv(from);
  const admin = env['DATABASE_URL'] ?? file['DATABASE_URL'] ?? null;
  const migrator = env['DATABASE_MIGRATOR_URL'] ?? (admin ? urlForRole(admin, MIGRATOR_ROLE) : null);
  const app = env['DATABASE_APP_URL'] ?? (admin ? urlForRole(admin, APP_ROLE) : null);
  if (!migrator || !app) {
    throw new Error(
      'No database. Run `pnpm db:worktree create`, or set DATABASE_URL (or DATABASE_MIGRATOR_URL and DATABASE_APP_URL)',
    );
  }
  return { admin, migrator, app };
}
