// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DEFAULT_RATES, createDispatcher, createEngine } from '@mados/engine';
import { SnapshotRelay } from '@mados/outbox';
import pg from 'pg';
import { bootRecords } from '../test/attack-records.ts';
import { SERVER_POOLS, readPlan } from './platform.ts';

const plan = readPlan(process.argv[2] ?? 'plan.json');
const name = process.argv[3] ?? `w${process.pid}`;
const log = (entry: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: Date.now(), worker: name, ...entry })}\n`);

const h = await bootRecords({ database: plan.target, pools: SERVER_POOLS });
const { permissions, operations, versions, reservations, sendProviders, stepContracts } = h.workerParts;
const workerId = `platform-${name}-${process.pid}`;
let errors = 0;
const logged = (source: string) => (entry: Record<string, unknown>) => {
  const ev = entry['ev'];
  if (typeof ev === 'string' && (ev.endsWith('_error') || ev.endsWith('_failed'))) {
    errors++;
    if (errors <= 200 || errors % 100 === 0) log({ ev: `${source}_${ev}`, entry });
  }
};

const engine = createEngine({
  system: h.pools.migrator,
  database: h.db,
  registry: h.registry,
  permissions,
  operations,
  versions,
  workerId,
  stepContracts,
  ...(reservations ? { reservations } : {}),
  log: logged('engine'),
});
await engine.start();

const abort = new AbortController();
const relay = new SnapshotRelay({
  name: 'engine',
  publish: async (events) => {
    await engine.enrol(events);
  },
  connect: async () => {
    const client = new pg.Client({ connectionString: plan.target.migrator, application_name: `platform-relay-${name}` });
    client.on('error', (error) => log({ ev: 'relay_connection_error', msg: error.message }));
    await client.connect();
    return client;
  },
});
const relayRun = relay.run(abort.signal).catch((error: unknown) => log({ ev: 'relay_failed', msg: (error as Error).message }));

const smsRate = Number(process.env['PLATFORM_SMS_RATE'] ?? 0);
const dispatcher = createDispatcher({
  ...(smsRate > 0 ? { rates: { ...DEFAULT_RATES, sms: smsRate, mms: smsRate } } : {}),
  system: h.pools.migrator,
  database: h.db,
  registry: h.registry,
  permissions,
  operations,
  providers: sendProviders,
  reservations,
  workerId,
  log: logged('dispatch'),
});
await dispatcher.start();
log({ ev: 'ready' });

const timer = setInterval(() => {
  log({ ev: 'stats', engine: engine.stats, dispatch: dispatcher.stats, errors, unexpected: h.unexpectedErrors.length, rssMb: Math.round(process.memoryUsage().rss / 1e6) });
}, 10_000);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  log({ ev: 'stopping', engine: engine.stats, dispatch: dispatcher.stats, errors });
  await dispatcher.stop().catch(() => undefined);
  abort.abort();
  await relayRun;
  await relay.close().catch(() => undefined);
  await engine.stop().catch(() => undefined);
  await h.close().catch(() => undefined);
  log({ ev: 'stopped' });
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
