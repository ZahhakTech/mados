// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createAuthenticate } from '@mados/identity';
import { createApiApp } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppSeams } from '../src/apps.ts';
import { mcpDriver, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { bootRecords, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function key(): Promise<{ id: string; secret: string }> {
  const made = ok<{ key: { id: string }; secret: string }>(
    await rest(h, 'Acme Admin', 'Acme').call('keys.create', { name: `quota ${Date.now()}`, kind: 'scoped', rights: { contacts: ['view'] } }),
    'making a key',
  );
  return { id: made.key.id, secret: made.secret };
}

function asKey(secret: string, fetch: Harness['fetch'] = h.fetch, mcp = false): Driver {
  const context = { registry: h.registry, client: h.client, fetch, host: h.world.brand('Harbor Digital').host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(secret) };
  return mcp ? mcpDriver(context) : restDriver(context);
}

async function calls(d: Driver, n: number): Promise<Outcome[]> {
  const out: Outcome[] = [];
  while (out.length < n) out.push(...(await Promise.all(Array.from({ length: Math.min(20, n - out.length) }, () => d.call('contacts.list', { limit: 1 })))));
  return out;
}

const KEY_QUOTA = { calls: 100, seconds: 10 } as const;

const tally = (outcomes: Outcome[]) => outcomes.reduce<Record<string, number>>((t, o) => ({ ...t, [o.ok ? 'ok' : o.error.code]: (t[o.ok ? 'ok' : o.error.code] ?? 0) + 1 }), {});

function secondProcess(): Harness['fetch'] {
  const credentials = createAppSeams({ migrator: h.pools.migrator, catalog: () => h.registry.tools, now: () => h.clock.now() }).credentials;
  const authenticate = createAuthenticate({ pool: h.pools.app, provider: h.provider, credentials, now: () => h.clock.now() });
  const app = createApiApp({ runtime: h.runtime, authenticate });
  return (url, init) => Promise.resolve(app.request(url, init));
}

describe("an API key's REST quota", () => {
  it('refuses the same key past its quota on one process, and refuses the key on MCP', async () => {
    const k = await key();
    const outcomes = await calls(asKey(k.secret), KEY_QUOTA.calls + 20);
    expect(tally(outcomes)).toEqual({ ok: KEY_QUOTA.calls, quota_exceeded: 20 });
    const onMcp = await asKey(k.secret, h.fetch, true).call('contacts.list', { limit: 1 });
    expect(onMcp.ok ? 'ok' : onMcp.error.code).toBe('unauthenticated');
  });

  it("regression: the quota is counted per API process: a key that used its 100 calls on one makes 100 more at once on another", async () => {
    const k = await key();
    const start = Date.now();
    const first = await calls(asKey(k.secret), KEY_QUOTA.calls);
    const second = await calls(asKey(k.secret, secondProcess()), KEY_QUOTA.calls);
    const seconds = (Date.now() - start) / 1000;
    expect(seconds, 'every call fell inside one window').toBeLessThan(KEY_QUOTA.seconds - 1);
    expect({ first: tally(first), second: tally(second) }).toEqual({ first: { ok: KEY_QUOTA.calls }, second: { quota_exceeded: KEY_QUOTA.calls } });
  });
});
