// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloneTemplate, dropDatabase, type DatabaseTarget } from '../src/database.ts';
import { INSTALL_ACCOUNT, NEUTRAL_HOST, boot, restDriver, type ClientFetch, type Driver, type Harness, type Outcome } from '../src/index.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const STAFF_HOST = 'staff.mados.example';
const BRAND_HOST = 'app.harbor-digital.example';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function visitor(host: string, address?: string): Driver {
  const fetch: ClientFetch = address === undefined ? h.fetch : (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': address } });
  return restDriver({ registry: h.registry, client: h.client, fetch, host, subAccountId: null, token: () => Promise.resolve(null) });
}

const answer = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const retryAfter = (o: Outcome): number | null => (o.ok ? null : ((o.error as { retryAfterSeconds?: number }).retryAfterSeconds ?? null));

type Theme = { name?: string };
type SignIn = { passkeyOnly?: boolean };

async function harnessReads(host: string, address: string) {
  const at = visitor(host, address);
  const theme = await at.call('brands.theme.get', {});
  const signIn = await at.call('auth.sign-in.get', {});
  return {
    theme: answer(theme),
    themeName: theme.ok ? ((theme.data as Theme).name ?? null) : null,
    signIn: answer(signIn),
    passkeyOnly: signIn.ok ? ((signIn.data as SignIn).passkeyOnly ?? null) : null,
  };
}

interface Composition {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

function settings(database: DatabaseTarget, appHosts: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MADOS_ENVIRONMENT: 'local',
    DATABASE_APP_URL: database.app,
    DATABASE_MIGRATOR_URL: database.migrator,
    MADOS_NEUTRAL_DOMAIN: 'brand-host.net',
    MADOS_HOOK_BASE: 'https://hooks.mados.test',
    MADOS_FILE_ORIGIN: 'https://files.mados.localhost',
    MADOS_APP_HOSTS: appHosts.join(','),
    MADOS_FIRST_RUN_AGENCY: '',
    MADOS_FIRST_OPERATOR_EMAIL: '',
    MADOS_RELAY_URL: '',
    MADOS_RELAY_KEY: '',
  };
  for (const name of ['DATABASE_URL', 'MADOS_DB_ADMIN_PASSWORD', 'MADOS_DB_APP_PASSWORD', 'MADOS_DB_MIGRATOR_PASSWORD', 'MADOS_DB_ZITADEL_PASSWORD', 'K_SERVICE', 'MADOS_MIGRATE_ON_START']) delete env[name];
  return env;
}

async function composed(database: DatabaseTarget, appHosts: string[]): Promise<Composition> {
  const { compose } = (await import(join(ROOT, 'apps/api/src/compose.ts'))) as { compose: (config: unknown) => Promise<Composition> };
  const { readConfig } = (await import(join(ROOT, 'apps/api/src/config.ts'))) as { readConfig: (env: NodeJS.ProcessEnv, role: string) => unknown };
  return compose(readConfig(settings(database, appHosts), 'api'));
}

function migrateStep(database: DatabaseTarget, appHosts: string[]): Promise<{ code: number; said: string }> {
  const env = { ...settings(database, appHosts), DATABASE_MIGRATOR_URL: database.admin };
  return new Promise((done) => {
    execFile(process.execPath, ['src/main.ts', 'migrate'], { cwd: join(ROOT, 'apps/api'), env, timeout: 4 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      done({ code, said: `${stdout}\n${stderr}`.trim().split('\n').slice(-15).join('\n') });
    });
  });
}

describe("the install's own host", () => {
  let database: DatabaseTarget;
  let api: Composition;
  let deployed: { code: number; said: string };
  beforeAll(async () => {
    database = await cloneTemplate();
    deployed = await migrateStep(database, [STAFF_HOST]);
    api = await composed(database, [STAFF_HOST]);
  }, 8 * 60_000);
  afterAll(async () => {
    await api?.close();
    if (database) await dropDatabase(database);
  });

  async function read(host: string, path: string): Promise<{ status: number; data: Record<string, unknown> | null; error: string | null }> {
    const response = await api.fetch(new Request(`https://${host}${path}`, { method: 'GET', headers: { accept: 'application/json' } }));
    const body = (await response.json().catch(() => null)) as { data?: Record<string, unknown>; error?: { code: string; message: string } } | null;
    return { status: response.status, data: body?.data ?? null, error: body?.error ? `${body.error.code}: ${body.error.message}` : null };
  }

  async function publicReads(host: string) {
    const theme = await read(host, '/brands/theme/get');
    const signIn = await read(host, '/auth/sign-in/get');
    return {
      theme: theme.error ?? theme.status,
      themeName: theme.data?.['name'] ?? null,
      signIn: signIn.error ?? signIn.status,
      passkeyOnly: signIn.data?.['passkeyOnly'] ?? null,
    };
  }

  it("regression: after a deploy's migrate step, on the install's own host (the first of MADOS_APP_HOSTS) a visitor with no token reads brands.theme.get and auth.sign-in.get as the install's own Brand, with passkeyOnly, so the Operators' sign-in page renders", async () => {
    expect({ migrated: deployed.code, ...(await publicReads(STAFF_HOST)) }, `on ${STAFF_HOST}; the migrate step said:\n${deployed.said}`).toEqual({
      migrated: 0,
      theme: 200,
      themeName: INSTALL_ACCOUNT,
      signIn: 200,
      passkeyOnly: true,
    });
  });

  it("holds: in the same composition, a customer's Brand host answers both as that Brand, with no passkeyOnly", async () => {
    expect(await publicReads(BRAND_HOST), `on ${BRAND_HOST}`).toEqual({ theme: 200, themeName: 'Harbor Digital', signIn: 200, passkeyOnly: false });
  });

  it("holds: in the same composition, the install's host identity was given (the seed's NEUTRAL_HOST) answers both as the install's own Brand, with passkeyOnly", async () => {
    expect(await publicReads(NEUTRAL_HOST), `on ${NEUTRAL_HOST}`).toEqual({ theme: 200, themeName: INSTALL_ACCOUNT, signIn: 200, passkeyOnly: true });
  });
});

describe("the install's own host in the harness", () => {
  it("holds: a visitor on the harness's install host (provisioned by the seed) reads both as the install's own Brand, with passkeyOnly", async () => {
    const install = h.world.install;
    if (!install) throw new Error('the seed holds no install Account');
    expect(await harnessReads(install.host, '198.51.100.41'), `on ${install.host}`).toEqual({ theme: 'ok', themeName: install.name, signIn: 'ok', passkeyOnly: true });
  });

  it("holds: on a customer's Brand host the same reads answer as that Brand, with no passkeyOnly", async () => {
    const brand = h.world.brand('Juniper');
    expect(await harnessReads(brand.host, '198.51.100.42'), `on ${brand.host}`).toEqual({ theme: 'ok', themeName: brand.name, signIn: 'ok', passkeyOnly: false });
  });
});

describe("a visitor's reads", () => {
  it('regression: one address reading a Brand host as fast as it can (650 reads) is refused with 429 quota_exceeded and when to try again, while another address on the same host is still answered', { timeout: 5 * 60_000 }, async () => {
    const host = h.world.brand('Harbor Digital').host;
    const flood = visitor(host, '198.51.100.77');
    let answered = 0;
    let refused: Outcome | null = null;
    for (let sent = 0; sent < 650 && refused === null; sent += 25) {
      const batch = await Promise.all(Array.from({ length: Math.min(25, 650 - sent) }, () => flood.call('brands.theme.get', {})));
      answered += batch.filter((read) => read.ok).length;
      refused = batch.find((read) => !read.ok) ?? null;
    }
    const other = await visitor(host, '203.0.113.78').call('brands.theme.get', {});
    expect(
      {
        refused: refused === null ? null : answer(refused),
        status: refused === null || refused.ok ? null : refused.status,
        saysWhen: refused !== null && (retryAfter(refused) ?? 0) > 0,
        other: answer(other),
      },
      `${answered} reads answered before ${refused === null ? 'none was refused' : `one was refused (${JSON.stringify(refused.ok ? null : refused.error)})`}`,
    ).toEqual({ refused: 'quota_exceeded: Too many requests, try again shortly.', status: 429, saysWhen: true, other: 'ok' });
  });
});
