// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { AnyTool, PermissionCheck } from '@mados/tools';
import type { ClientBase } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import type { BootOptions } from '../src/index.ts';
import type { AccessHarness } from './access/support.ts';
import {
  agentsAskBeforeAccountUndo,
  bootPlatform,
  nestedCallsStayInReach,
  newPlatformHooks,
  pageTokensStayOnTheirBrand,
  visitorsReachOnlyMayCall,
} from './attack-platform.ts';

let open: AccessHarness | null = null;
afterEach(async () => {
  await open?.drop();
  open = null;
});

async function broken(options: Omit<BootOptions, 'database' | 'tools'>): Promise<AccessHarness> {
  open = await bootPlatform(newPlatformHooks(), options);
  return open;
}

const oneFrontForEveryBrand: BootOptions['fetch'] = (app) => (url, init) => {
  const anonymous = !Object.keys(init.headers).some((name) => name.toLowerCase() === 'authorization');
  const target = anonymous ? url.replace(/^https:\/\/app\.(bay|juniper)\.example\//, 'https://app.harbor-digital.example/') : url;
  return Promise.resolve(app.request(target, init));
};

const everyVisitorCallListed = (check: PermissionCheck): PermissionCheck => ({
  check: (request) =>
    request.tenant.principal.kind === 'visitor' && (request.via?.length ?? 0) > 0 ? check.check({ ...request, visitorMayCall: true }) : check.check(request),
});

const reachesEverything = (db: TenantDatabase): Pick<TenantDatabase, 'withTenantClient'> => ({
  withTenantClient: (tenant, fn) =>
    db.withTenantClient(tenant, (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      const wrapped = new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (...args: unknown[]) => {
              const first = args[0];
              const named = typeof first === 'object' && first !== null ? (first as { name?: unknown }).name : undefined;
              return named === 'tools.nested_reach' ? Promise.resolve({ rows: [{ ok: true }], rowCount: 1 }) : query(...args);
            };
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as ClientBase;
      return fn(wrapped as Parameters<typeof fn>[0]);
    }),
});

const undoNeverAsks: NonNullable<BootOptions['records']> = {
  wrap: (module) => ({
    ...module,
    tools: module.tools.map((tool): AnyTool => (tool.name === 'activity-log.undo' ? { ...tool, handler: (input, context) => tool.handler(input, { ...context, approved: true }) } : tool)),
  }),
};

describe('the platform attack checks catch broken stacks', () => {
  it('pageTokensStayOnTheirBrand catches a front that serves every Brand as one', async () => {
    const h = await broken({ fetch: oneFrontForEveryBrand });
    await expect(pageTokensStayOnTheirBrand(h)).rejects.toThrow(/Acme's token on Bay: 200/);
  });

  it('visitorsReachOnlyMayCall catches a check that lets a visitor through any nested call', async () => {
    const h = await broken({ permissions: everyVisitorCallListed });
    await expect(visitorsReachOnlyMayCall(h)).rejects.toThrow(/the unlisted nested call: \{"ok":true/);
  });

  it('nestedCallsStayInReach catches a runtime that runs a nested call in any Sub-account named', async () => {
    const h = await broken({ runtimeDatabase: reachesEverything });
    await expect(nestedCallsStayInReach(h)).rejects.toThrow(/Kim's nested call in Birch: \{"ok":true/);
  });

  it('agentsAskBeforeAccountUndo catches an undo that never asks a person', async () => {
    const h = await broken({ records: undoNeverAsks });
    await expect(agentsAskBeforeAccountUndo(h)).rejects.toThrow(/the assistant's Account-scope undo: ok/);
  });
});
