// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..', '..', '..');
const turbo = JSON.parse(readFileSync(path.join(root, 'turbo.json'), 'utf8')) as {
  tasks: Record<string, { env?: string[]; passThroughEnv?: string[] }>;
};
const workflow = readFileSync(path.join(root, '.github', 'workflows', 'check.yml'), 'utf8');
const compose = readFileSync(path.join(root, 'compose.yaml'), 'utf8');

describe('the database in CI', () => {
  it('reaches the tests through turbo', () => {
    const test = turbo.tasks['test'];
    for (const name of ['DATABASE_URL', 'DATABASE_APP_URL', 'DATABASE_MIGRATOR_URL']) {
      expect([...(test?.env ?? []), ...(test?.passThroughEnv ?? [])]).toContain(name);
    }
  });

  it('is a Postgres 17 service, the same image as local development, migrated before the check', () => {
    const image = /image: (postgres:17[^\s]*)/.exec(compose)?.[1];
    expect(image).toMatch(/^postgres:17\.[0-9.]+(-[a-z0-9.]+)?@sha256:[0-9a-f]{64}$/);
    expect(workflow).toContain('services:');
    expect(workflow).toContain(`image: ${image ?? ''}`);
    const initdb = (file: string) => /POSTGRES_INITDB_ARGS:\s*(.+)/.exec(file)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
    expect(initdb(compose)).toBeTruthy();
    expect(initdb(workflow)).toBe(initdb(compose));
    expect(workflow).toMatch(/DATABASE_URL: postgres:\/\/mados@127\.0\.0\.1:5432\/mados/);
    const migrate = workflow.indexOf('pnpm db:migrate');
    expect(migrate).toBeGreaterThan(-1);
    expect(migrate).toBeLessThan(workflow.indexOf('pnpm check --all'));
  });
});
