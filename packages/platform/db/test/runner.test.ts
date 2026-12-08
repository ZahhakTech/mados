// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureRoles, migrationSets, workspaceRoot } from '../src/migrate.ts';
import { databaseUrls } from '../src/urls.ts';
import { migratorPool } from './world.ts';

function declaredMigrations(root: string): string[] {
  const names: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'package.json' && dir !== root) {
        const manifest = JSON.parse(readFileSync(full, 'utf8')) as { name?: string; mados?: { migrations?: unknown } };
        if (manifest.mados?.migrations !== undefined && manifest.name) names.push(manifest.name);
      }
    }
  };
  walk(root);
  return names;
}

function workspace(packages: Record<string, { migrations?: { table: string; after?: string[] }; folder?: boolean }>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-'));
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n\ncatalog:\n  pg: 1.0.0\n');
  for (const [name, spec] of Object.entries(packages)) {
    const dir = path.join(root, 'packages', name);
    mkdirSync(dir, { recursive: true });
    const manifest = spec.migrations ? { name: `@x/${name}`, mados: { migrations: spec.migrations } } : { name: `@x/${name}` };
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    if (spec.migrations || spec.folder) {
      mkdirSync(path.join(dir, 'migrations', 'meta'), { recursive: true });
      writeFileSync(path.join(dir, 'migrations', 'meta', '_journal.json'), '{"entries":[]}');
    }
  }
  return root;
}

describe('the migration sets', () => {
  it('cover every package with migrations, the db package first', () => {
    const sets = migrationSets();
    expect(sets.map((s) => s.name).sort()).toEqual(declaredMigrations(workspaceRoot()).sort());
    expect(sets[0]?.name).toBe('@mados/db');
    for (const set of sets.slice(1)) expect(set.after).toContain('@mados/db');
  });

  it('run in dependency order, ties by name', () => {
    const root = workspace({
      a: { migrations: { table: '__a', after: ['@x/c'] } },
      b: { migrations: { table: '__b' } },
      c: { migrations: { table: '__c', after: ['@x/b'] } },
    });
    expect(migrationSets(root).map((s) => s.name)).toEqual(['@x/b', '@x/c', '@x/a']);
  });

  it('refuse a migrations folder nobody declared, an unknown or circular dependency, and a shared journal', () => {
    expect(() => migrationSets(workspace({ a: { folder: true } }))).toThrow(/no "mados.migrations"/);
    expect(() => migrationSets(workspace({ a: { migrations: { table: '__a', after: ['@x/zz'] } } }))).toThrow(/declares no migrations/);
    expect(() =>
      migrationSets(
        workspace({ a: { migrations: { table: '__a', after: ['@x/b'] } }, b: { migrations: { table: '__b', after: ['@x/a'] } } }),
      ),
    ).toThrow(/circle/);
    expect(() => migrationSets(workspace({ a: { migrations: { table: '__a' } }, b: { migrations: { table: '__a' } } }))).toThrow(
      /share the journal/,
    );
  });
});

describe('the migrated database', () => {
  let db: pg.Pool;

  beforeAll(() => {
    db = migratorPool();
  });

  afterAll(async () => {
    await db.end();
  });

  it("holds every package's tables, each package journalled on its own", async () => {
    const { rows } = await db.query<{ table: string }>(
      `SELECT n.nspname || '.' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND (n.nspname, c.relname) IN (
         ('public', 'accounts'), ('identity', 'hosts'), ('public', 'activity_log'), ('public', 'outbox_events'),
         ('public', 'roles'), ('wallet', 'balance_row'),
         ('drizzle', '__drizzle_migrations'), ('drizzle', '__identity_migrations'), ('drizzle', '__outbox_migrations'),
         ('drizzle', '__roles_migrations'), ('drizzle', '__wallet_migrations'))
       ORDER BY 1`,
    );
    expect(rows.map((r) => r.table)).toEqual([
      'drizzle.__drizzle_migrations',
      'drizzle.__identity_migrations',
      'drizzle.__outbox_migrations',
      'drizzle.__roles_migrations',
      'drizzle.__wallet_migrations',
      'identity.hosts',
      'public.accounts',
      'public.activity_log',
      'public.outbox_events',
      'public.roles',
      'wallet.balance_row',
    ]);
  });
});

it('lets concurrent package setups prepare the same worktree’s database roles', async () => {
  const { admin } = databaseUrls();
  if (!admin) throw new Error('This test needs a worktree database admin URL.');
  const runs = await Promise.allSettled(Array.from({ length: 8 }, () => ensureRoles(admin)));
  expect(runs.filter((run) => run.status === 'rejected')).toEqual([]);
});
