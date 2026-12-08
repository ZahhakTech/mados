// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantDatabase } from '@mados/db';
import type { ApprovalSource } from '@mados/roles';
import type { PermissionCheck } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import type { BootOptions } from '../src/index.ts';
import {
  boundApprovalOnlyReplays,
  bootFreeze,
  concurrentWritesChainVersions,
  failedBatchCallLeavesApprovalUnused,
  FreezeAttackFailure,
  type FreezeHarness,
} from './attack-freeze.ts';

let open: FreezeHarness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const ownTransaction = (source: ApprovalSource): ApprovalSource => ({
  request: (request, reason) => source.request(request, reason),
  status: (id, request) => source.status(id, { ...request, db: null }),
});

const forgetsReplayOnly = (check: PermissionCheck): PermissionCheck => ({
  async check(request) {
    const decision = await check.check(request);
    if (decision.outcome !== 'allow') return decision;
    return decision.visibility === undefined ? { outcome: 'allow' } : { outcome: 'allow', visibility: decision.visibility };
  },
});

const withoutLock = (text: string): string => (/FROM records WHERE/.test(text) ? text.replace(/\s+FOR (NO KEY )?UPDATE\s*$/, '') : text);

const unlockedRecords = (db: TenantDatabase): Pick<TenantDatabase, 'withTenantClient'> => ({
  withTenantClient: (ctx, fn) =>
    db.withTenantClient(ctx, (client) =>
      fn(
        new Proxy(client, {
          get(target, key, receiver) {
            if (key !== 'query') return Reflect.get(target, key, receiver) as unknown;
            return (...args: unknown[]) => {
              const [query, ...rest] = args;
              let changed = query;
              if (typeof query === 'string') changed = withoutLock(query);
              else if (typeof query === 'object' && query !== null && typeof (query as { text?: unknown }).text === 'string') {
                const config = query as { name?: string; text: string };
                const text = withoutLock(config.text);
                if (text !== config.text) changed = { ...config, text, ...(config.name === undefined ? {} : { name: `${config.name}.unlocked` }) };
              }
              return (target.query as (...a: unknown[]) => unknown).apply(target, [changed, ...rest]);
            };
          },
        }),
      ),
    ),
});

const VARIANTS: { check: string; run: (h: FreezeHarness) => Promise<void>; broken: string; options: Omit<BootOptions, 'tools'>; caught: RegExp }[] = [
  {
    check: 'a batch call that fails leaves its approval unused',
    run: failedBatchCallLeavesApprovalUnused,
    broken: 'an approvals source that uses an approval in a transaction of its own',
    options: { approvals: ownTransaction },
    caught: /the approval stayed used by a call that rolled back/,
  },
  {
    check: 'an approval bound to an operation lets it only replay',
    run: boundApprovalOnlyReplays,
    broken: 'a permission check that drops replayOnly',
    options: { permissions: forgetsReplayOnly },
    caught: /an approval bound to an operation that never ran let that operation run/,
  },
  {
    check: 'concurrent writes to one Record chain their versions',
    run: async (h) => {
      for (let round = 0; round < 3; round++) await concurrentWritesChainVersions(h);
    },
    broken: 'a runtime that reads Records without locking them',
    options: { runtimeDatabase: unlockedRecords },
    caught: /do not chain|lost an earlier write's tag|lines for/,
  },
];

describe('each frozen-platform attack check catches its broken variant', () => {
  for (const variant of VARIANTS) {
    it(`"${variant.check}" catches ${variant.broken}`, async () => {
      open = await bootFreeze(variant.options);
      const failure = await variant.run(open).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, `${variant.check} passed on ${variant.broken}`).toBeInstanceOf(FreezeAttackFailure);
      expect(String(failure)).toMatch(variant.caught);
    });
  }

  it('passes on the real stack', async () => {
    open = await bootFreeze();
    for (const variant of VARIANTS) await variant.run(open);
  });
});
