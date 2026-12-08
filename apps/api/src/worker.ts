// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { hostname } from 'node:os';
import { createDispatcher, createEngine, createJobRunner } from '@mados/engine';
import { opportunityImportJobs } from '@mados/opportunities';
import { SnapshotRelay } from '@mados/outbox';
import { scheduleOperationSweep } from '@mados/tools';
import pg from 'pg';
import type { Composition } from './compose.ts';
import { log, reportError } from './log.ts';
import { startSignals } from './signals.ts';

export interface Worker {
  stop(): Promise<void>;
}

export async function startWorker(composition: Composition): Promise<Worker> {
  const { pools, db, registry, permissions, operations, versions, reservations, config } = composition;
  const workerId = `${config.environment}-${hostname()}-${process.pid}`;
  const logEntry = (source: string) => (entry: Record<string, unknown>) => {
    const ev = entry['ev'];
    if (typeof ev === 'string' && (ev.endsWith('_error') || ev.endsWith('_failed'))) {
      composition.failures.count += 1;
      const tool = typeof entry['tool'] === 'string' ? entry['tool'] : undefined;
      log('ERROR', `${source} ${ev}`, { entry, error: entry['msg'] ?? entry['error'] }, tool === undefined ? {} : { tool });
    } else if (typeof ev === 'string' && (ev.endsWith('_kept') || ev.endsWith('_retry'))) {
      console.log(JSON.stringify({ severity: 'INFO', message: `${source} ${ev}`, entry }));
    }
  };

  const engine = createEngine({
    system: pools.migrator,
    database: db,
    registry,
    permissions,
    operations,
    versions,
    workerId,
    ...(reservations ? { reservations } : {}),
    log: logEntry('engine'),
  });
  await engine.start();

  const relayAbort = new AbortController();
  const relay = new SnapshotRelay({
    name: 'engine',
    publish: async (events) => {
      await engine.enrol(events);
    },
    connect: async () => {
      const client = new pg.Client({ connectionString: config.database.migrator, application_name: 'mados-engine-relay' });
      client.on('error', (error) => reportError('engine relay connection', error));
      await client.connect();
      return client;
    },
    log: (message) => console.log(JSON.stringify({ severity: 'INFO', message: `engine relay: ${message}` })),
  });
  const relayRun = relay.run(relayAbort.signal).catch((error: unknown) => reportError('engine relay', error));

  const dispatcher = createDispatcher({
    system: pools.migrator,
    database: db,
    registry,
    permissions,
    operations,
    providers: composition.sendProviders,
    reservations: composition.reservations,
    workerId,
    log: logEntry('dispatch'),
  });
  await dispatcher.start();

  const jobs = createJobRunner({ batchSources: [opportunityImportJobs], migrator: pools.migrator, runtime: () => composition.runtime, onError: (error) => reportError('engine jobs', error) });
  const sweep = scheduleOperationSweep(pools.migrator, { onError: (error) => reportError('operations sweep', error) });
  const started = composition.starters.map((start) => start());
  const signals = startSignals({ migrator: pools.migrator, failures: composition.failures });

  return {
    async stop() {
      signals.stop();
      for (const one of started) await one.stop();
      sweep.stop();
      await jobs.stop();
      await dispatcher.stop();
      relayAbort.abort();
      await relayRun;
      await relay.close();
      await engine.stop();
    },
  };
}
