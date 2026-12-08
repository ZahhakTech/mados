// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createEngine, moveTimers, type Engine, type WorkflowVersions } from '@mados/engine';
import { SnapshotRelay, type OutboxEvent } from '@mados/outbox';
import type { TenantDatabase } from '@mados/db';
import type { OperationStore, PermissionCheck, Registry, Reservations } from '@mados/tools';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { DatabaseTarget } from './database.ts';
import type { HarnessDispatcher } from './dispatch.ts';
import type { Shipped, StepContracts } from './step-contracts.ts';

export interface HarnessEngine {
  readonly engine: Engine;
  settle(): Promise<void>;
  advance(ms: number): Promise<void>;
  deploy(shipped?: Shipped): Promise<void>;
  stop(): Promise<void>;
  readonly relay: HarnessRelay;
  readonly triggerLog: readonly Readonly<Record<string, unknown>>[];
}

const TRIGGER_LOG_KEPT = 1_000;

export interface RelayMark {
  base: string;
  target: string | null;
  afterTxid: string;
  afterSeq: string;
}

export interface HarnessRelay {
  stop(): Promise<void>;
  start(): Promise<void>;
  mark(): Promise<RelayMark>;
  rewind(mark: RelayMark): Promise<void>;
  deliveries(eventId: string): number;
  hold(match: (event: OutboxEvent) => boolean): () => void;
  release(order?: (held: readonly OutboxEvent[]) => readonly OutboxEvent[]): Promise<number>;
}

export type DeployCheck = (shipped: Shipped) => Promise<void>;

export interface HarnessEngineOptions {
  target: DatabaseTarget;
  system: pg.Pool;
  database: TenantDatabase;
  registry: Registry;
  permissions: PermissionCheck;
  operations: OperationStore;
  versions: WorkflowVersions;
  now: () => number;
  clock: { offsetMs: number };
  onError: (source: string, error: unknown) => void;
  reservations?: Reservations;
  dispatch?: HarnessDispatcher;
  moved?: (ms: number) => Promise<void>;
  stepContracts: StepContracts;
  deployChecks: () => readonly DeployCheck[];
}

const IDLE_MS = 50;

const PROMOTE_INTERVAL_MS = 100;
const RUN_ON = 50;
const MAX_PASSES = 500;

export function startHarnessEngine(options: HarnessEngineOptions): HarnessEngine {
  const { system, onError } = options;
  let deploys = 0;

  const delivered = new Map<string, number>();
  const triggerLog: Record<string, unknown>[] = [];
  const holds = new Set<(event: OutboxEvent) => boolean>();
  const held: OutboxEvent[] = [];
  let relayStopped = false;
  let stoppedSince: Date | null = null;
  const waiting = new Set<string>();
  const hand = async (engine: Engine, events: readonly OutboxEvent[]): Promise<void> => {
    if (events.length === 0) return;
    for (const event of events) delivered.set(event.eventId, (delivered.get(event.eventId) ?? 0) + 1);
    await engine.enrol([...events]);
  };

  const start = () => {
    const engine = createEngine({
      system,
      database: options.database,
      registry: options.registry,
      permissions: options.permissions,
      operations: options.operations,
      versions: options.versions,
      workerId: deploys === 0 ? 'e2e-engine' : `e2e-engine-${deploys}`,
      ...(options.reservations ? { reservations: options.reservations } : {}),
      now: options.now,
      stepContracts: options.stepContracts,
      log: (entry) => {
        if (typeof entry['ev'] === 'string' && entry['ev'].startsWith('trigger_')) {
          triggerLog.push(entry);
          if (triggerLog.length > TRIGGER_LOG_KEPT) triggerLog.splice(0, triggerLog.length - TRIGGER_LOG_KEPT);
        }
        if (typeof entry['ev'] === 'string' && entry['ev'].endsWith('_error')) onError('engine', entry);
      },
    });
    const relay = new SnapshotRelay({
      name: 'e2e-engine',
      publish: async (events) => {
        const kept = holds.size === 0 ? [] : events.filter((event) => [...holds].some((match) => match(event)));
        held.push(...kept);
        await hand(engine, kept.length === 0 ? events : events.filter((event) => !kept.includes(event)));
      },
      connect: async () => {
        const client = new pg.Client({ connectionString: options.target.migrator, application_name: 'e2e-engine-relay' });
        client.on('error', () => undefined);
        await client.connect();
        return client;
      },
    });
    const workers = { engine, relay, stopping: false, loop: Promise.resolve() };
    workers.loop = (async () => {
      while (!workers.stopping) {
        try {
          if ((await pass()) === 0) await sleep(IDLE_MS);
        } catch (error) {
          onError('engine', error);
          await sleep(IDLE_MS * 4);
        }
      }
    })();
    return workers;
  };

  let chain: Promise<unknown> = Promise.resolve();
  const pass = (): Promise<number> => {
    const run = chain.then(async () => {
      let work = 0;
      const polled = relayStopped ? null : await current.relay.pollOnce();
      if (polled?.state === 'published') work += polled.count + (polled.caughtUp ? 0 : 1);
      work += await current.engine.promoteOnce();
      work += await current.engine.raiseDue();
      work += await current.engine.redeliver((ids) => {
        for (const id of ids) delivered.set(id, (delivered.get(id) ?? 0) + 1);
      });
      const engine = current.engine;
      const stopped = new AbortController();
      const arrivals = async (): Promise<number> => {
        let total = 0;
        while (!stopped.signal.aborted) {
          try {
            await sleep(PROMOTE_INTERVAL_MS, undefined, { signal: stopped.signal });
          } catch (error) {
            if (stopped.signal.aborted) return total;
            throw error;
          }
          const promoted = await engine.promoteOnce();
          total += promoted;
          if (promoted > 0) total += await engine.runOnce();
        }
        return total;
      };
      const steps = async (): Promise<number> => {
        let total = 0;
        const nextPromotion = performance.now() + PROMOTE_INTERVAL_MS;
        try {
          for (let n = 0; n < RUN_ON; n++) {
            const ran = await engine.runOnce();
            total += ran;
            if (ran === 0 || performance.now() >= nextPromotion) break;
          }
        } finally {
          stopped.abort();
        }
        return total;
      };
      const results = await Promise.allSettled([arrivals(), steps()]);
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        work += result.value;
      }
      return work;
    });
    chain = run.catch(() => undefined);
    return run;
  };

  const between = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };

  const halt = async (workers: ReturnType<typeof start>): Promise<void> => {
    workers.stopping = true;
    await workers.loop;
    await chain;
    await workers.relay.close();
    await workers.engine.stop(1_000);
  };

  let current = start();

  const settle = async (): Promise<void> => {
    for (let n = 0; n < MAX_PASSES; n++) {
      if ((await pass()) === 0) {
        if ((await current.engine.drain()) > 0) continue;
        await options.dispatch?.settle();
        if ((await pass()) > 0) continue;
        return;
      }
    }
    throw new Error(`the engine still had work after ${MAX_PASSES} passes: a workflow that never rests`);
  };

  return {
    get engine() {
      return current.engine;
    },
    triggerLog,
    settle,
    async advance(ms) {
      if (!(ms >= 0)) throw new Error('the clock only moves forward');
      await settle();
      await between(async () => {
        options.clock.offsetMs += ms;
        await moveTimers(system, ms / 1000);
        if (stoppedSince !== null) {
          const { rows } = await system.query<{ event_id: string }>(
            `UPDATE outbox_events SET created_at = created_at - make_interval(secs => $1::float8 / 1000)
              WHERE created_at >= $2 OR event_id = ANY ($3::uuid[]) RETURNING event_id::text`,
            [ms, stoppedSince, [...waiting]],
          );
          for (const row of rows) waiting.add(row.event_id);
        }
        await options.dispatch?.move(ms);
        await options.moved?.(ms);
      });
      await settle();
    },
    async deploy(shipped = {}) {
      const next = options.stepContracts.merged(shipped);
      for (const check of options.deployChecks()) await check(next);
      await halt(current);
      options.stepContracts.replace(next);
      deploys++;
      current = start();
    },
    async stop() {
      await halt(current);
    },
    relay: {
      async stop() {
        await between(async () => {
          relayStopped = true;
          await current.relay.close();
          stoppedSince ??= (await system.query<{ now: Date }>('SELECT now() AS now')).rows[0]?.now ?? new Date();
        });
      },
      async start() {
        await between(() => {
          relayStopped = false;
          stoppedSince = null;
          waiting.clear();
          return Promise.resolve();
        });
        await settle();
      },
      async mark() {
        await settle();
        const { rows } = await system.query<{ base: string; target: string | null; after_txid: string; after_seq: string }>(
          'SELECT base::text AS base, target::text AS target, after_txid::text AS after_txid, after_seq::text AS after_seq FROM outbox_relay_positions WHERE relay = $1',
          [current.relay.name],
        );
        const row = rows[0];
        if (!row) throw new Error(`the relay ${current.relay.name} has saved no position yet`);
        return { base: row.base, target: row.target, afterTxid: row.after_txid, afterSeq: row.after_seq };
      },
      async rewind(mark) {
        await between(async () => {
          await current.relay.close();
          await system.query(
            `UPDATE outbox_relay_positions SET base = $2::text::pg_snapshot, target = $3::text::pg_snapshot,
               after_txid = $4::text::xid8, after_seq = $5, updated_at = now() WHERE relay = $1`,
            [current.relay.name, mark.base, mark.target, mark.afterTxid, mark.afterSeq],
          );
        });
        await settle();
      },
      deliveries: (eventId) => delivered.get(eventId) ?? 0,
      hold(match) {
        holds.add(match);
        return () => {
          holds.delete(match);
        };
      },
      async release(order = (events) => events) {
        const events = await between(async () => {
          const out = [...order(held.splice(0))];
          for (const event of out) await hand(current.engine, [event]);
          return out;
        });
        await settle();
        return events.length;
      },
    },
  };
}
