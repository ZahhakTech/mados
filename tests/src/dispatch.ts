// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createDispatcher, moveDispatchTimers, type Dispatcher, type SendProvider } from '@mados/engine';
import type { TenantDatabase } from '@mados/db';
import type { OperationStore, PermissionCheck, Registry, Reservations } from '@mados/tools';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { FakeProviders } from './fakes.ts';

export interface HarnessDispatcher {
  readonly dispatcher: Dispatcher;
  settle(): Promise<void>;
  move(ms: number): Promise<void>;
  stop(): Promise<void>;
}

export interface HarnessDispatcherOptions {
  system: pg.Pool;
  database: TenantDatabase;
  registry: Registry;
  permissions: PermissionCheck;
  operations: OperationStore;
  fakes: FakeProviders;
  providers?: Readonly<Record<string, SendProvider>>;
  rates?: Readonly<Record<string, number>>;
  now: () => number;
  reservations?: Reservations;
  onError: (source: string, error: unknown) => void;
}

const IDLE_MS = 50;
const LEASE_SECONDS = 130;
const STALL_LIMIT_MS = 120_000;
const MAX_PASSES = 200;

export function startHarnessDispatcher(options: HarnessDispatcherOptions): HarnessDispatcher {
  const dispatcher = createDispatcher({
    system: options.system,
    database: options.database,
    registry: options.registry,
    permissions: options.permissions,
    operations: options.operations,
    providers: { ...options.fakes.sendProviders(), ...options.providers },
    workerId: 'e2e-dispatch',
    leaseSeconds: LEASE_SECONDS,
    stallLimitMs: STALL_LIMIT_MS,
    loops: 1,
    rates: options.rates ?? {},
    now: options.now,
    ...(options.reservations ? { reservations: options.reservations } : {}),
    log: (entry) => {
      const ev = entry['ev'];
      if (typeof ev === 'string' && (ev.endsWith('_error') || ev === 'dispatch_failed' || ev === 'dispatch_settle_failed')) options.onError('dispatch', entry);
    },
  });

  let chain: Promise<unknown> = Promise.resolve();
  const pass = (): Promise<number> => {
    const run = chain.then(() => dispatcher.runOnce());
    chain = run.catch(() => undefined);
    return run;
  };

  let stopping = false;
  const loop = (async () => {
    while (!stopping) {
      try {
        if ((await pass()) === 0) await sleep(IDLE_MS);
      } catch (error) {
        options.onError('dispatch', error);
        await sleep(IDLE_MS * 4);
      }
    }
  })();

  return {
    dispatcher,
    async settle() {
      for (let n = 0; n < MAX_PASSES; n++) if ((await pass()) === 0) return;
      throw new Error(`the dispatcher still had sends due after ${MAX_PASSES} batches`);
    },
    async move(ms) {
      await chain;
      await moveDispatchTimers(options.system, ms / 1000);
    },
    async stop() {
      stopping = true;
      await loop;
      await chain;
      await dispatcher.stop(1_000);
    },
  };
}
