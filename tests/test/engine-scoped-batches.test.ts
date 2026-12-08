// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createJobRunner, type ScopedBatchJob, type ScopedBatchSource } from '@mados/engine';
import { newId } from '@mados/shared';
import { defineTool } from '@mados/tools';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { boot, defaultTools, type Harness } from '../src/boot.ts';
import { pipeline } from './attack-opportunities.ts';
import { entryOf } from './attack-records.ts';

const START = 'pipelines.create';
const STEP = 'fixture-batches.record';
const PREFIX = 'fixture-batches.cursor';
const OWNER = 'Owner of Harbor';
const stalled = new Set<string>();
let h: Harness;

const step = defineTool({
  name: STEP, title: 'Record a fixture batch', description: 'Records one batch in the isolated job fixture.',
  nestedIn: [START], input: z.object({ id: z.uuid(), failed: z.string().optional() }), output: z.object({ id: z.string() }),
  scope: 'sub-account', tables: ['outbox_events'], actionClass: 'reversible', undo: { tool: 'activity-log.undo' },
  caps: {}, spends: false, permission: { module: 'opportunities', action: 'create' }, principals: ['user'], sensitive: false,
  consent: false, exposure: 'all', copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' }, examples: [{ id: '00000000-0000-4000-8000-000000000001' }],
  handler: (input, context) => {
    const type = input.failed ? 'fixture-batches.failed' : stalled.has(input.id) ? 'fixture-batches.waited' : 'fixture-batches.advanced';
    context.activity.event({ type, schemaVersion: 1, data: { id: input.id, reason: input.failed ?? null } });
    return Promise.resolve({ id: input.id });
  },
});

beforeAll(async () => { h = await boot({ tools: (deps) => [...defaultTools(deps), step] }); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await h?.close(); });

async function history(id: string) {
  const { rows } = await h.pools.admin.query<{ type: string; entry: string; place: string; reason: string | null }>(
    `SELECT event_type AS type, activity_id AS entry, sub_account_id AS place, data->>'reason' AS reason
     FROM outbox_events WHERE event_type LIKE 'fixture-batches.%' AND data->>'id' = $1 ORDER BY seq`, [id]);
  return rows;
}

async function started() {
  const made = await pipeline(h);
  const entryId = await entryOf(h, START, made.id);
  const base = await h.tenant(OWNER, 'Acme');
  const tenant = { ...base, subAccountId: h.world.subAccount('Acme').id };
  return { id: newId(), entryId, tenant, approved: false, surface: 'cli' as const };
}

async function open(entryId: string) {
  const result = await h.pools.admin.query('SELECT 1 FROM activity_log_open WHERE entry_id = $1', [entryId]);
  return result.rowCount;
}

function offer(job: ScopedBatchJob): ScopedBatchSource {
  let available = true;
  return {
    startedBy: START, operationPrefix: PREFIX, stepTool: STEP,
    claim() {
      const jobs = available ? [job] : [];
      available = false;
      return Promise.resolve(jobs);
    },
  };
}

async function drain(source?: ScopedBatchSource) {
  const errors: unknown[] = [];
  const runner = createJobRunner({ migrator: h.pools.migrator, runtime: () => h.runtime, pollMs: 600_000,
    ...(source ? { batchSources: [source] } : {}), onError: (error) => errors.push(error) });
  try { await runner.drain(); } finally { await runner.stop(); }
  expect(errors).toEqual([]);
}

it('resumes two committed cursors in a fresh worker and replays a previous operation without another effect', async () => {
  const original = await started();
  const release = vi.fn<ScopedBatchJob['release']>(() => Promise.resolve());
  const fail = vi.fn<ScopedBatchJob['fail']>(() => Promise.resolve());
  const renew = vi.fn<ScopedBatchJob['renew']>(() => Promise.resolve(true));
  const job = (retire: boolean): ScopedBatchJob => ({
    ...original, release, fail, renew, async progress() {
      const cursor = (await history(original.id)).length;
      if (retire && cursor === 2) return { status: 'reclaimed' };
      return cursor >= 3 ? { status: 'finished' } : { status: 'ready', cursor };
    },
  });
  const real = h.runtime.run.bind(h.runtime);
  const calls = vi.spyOn(h.runtime, 'run').mockImplementation(async (...args) => {
    const result = await real(...args);
    if (args[0] === STEP && args[2].operationId === PREFIX + '.' + original.id + '.1' && result.ok) throw new Error('Fixture connection closed after commit');
    return result;
  });
  await drain();
  expect(await history(original.id)).toEqual([]);
  await drain(offer(job(true)));
  expect(await open(original.entryId)).toBe(1);
  const first = calls.mock.calls.find(([name]) => name === STEP);
  if (!first) throw new Error('The worker never ran the first batch');
  const replay = await real(...first);
  expect(replay.ok).toBe(true);
  expect(await history(original.id)).toHaveLength(2);
  await drain(offer(job(false)));
  const steps = calls.mock.calls.filter(([name]) => name === STEP);
  expect(steps.map(([, , options]) => options.operationId)).toEqual([0, 1, 2].map((n) => PREFIX + '.' + original.id + '.' + n));
  for (const [, input, options] of steps) {
    expect(input).toEqual({ id: original.id });
    expect(options).toMatchObject({ tenant: original.tenant, surface: 'cli', job: { entryId: original.entryId, startedBy: START } });
  }
  expect((await history(original.id)).map(({ type, entry, place }) => ({ type, entry, place }))).toEqual(
    Array.from({ length: 3 }, () => ({ type: 'fixture-batches.advanced', entry: original.entryId, place: original.tenant.subAccountId })));
  expect(await open(original.entryId)).toBe(0);
  expect(fail).not.toHaveBeenCalled();
});

it('lets the module settle a successful step that did not advance, using a separate operation at the same cursor', async () => {
  const original = await started();
  stalled.add(original.id);
  const fail = vi.fn<ScopedBatchJob['fail']>(() => Promise.resolve());
  const calls = vi.spyOn(h.runtime, 'run');
  await drain(offer({
    ...original, approved: true, renew: () => Promise.resolve(true), release: () => Promise.resolve(), fail,
    async progress() { return (await history(original.id)).some((row) => row.type === 'fixture-batches.failed') ? { status: 'finished' } : { status: 'ready', cursor: 100 }; },
  }));
  const steps = calls.mock.calls.filter(([name]) => name === STEP);
  expect(steps.map(([, , options]) => options.operationId)).toEqual([PREFIX + '.' + original.id + '.100', PREFIX + '.' + original.id + '.100.failed']);
  expect(steps.every(([, , options]) => options.job?.approved)).toBe(true);
  expect((await history(original.id)).map((row) => row.type)).toEqual(['fixture-batches.waited', 'fixture-batches.failed']);
  expect(fail).not.toHaveBeenCalled();
  expect(await open(original.entryId)).toBe(0);
});

it.each([['Sam', 'Acme'], [OWNER, 'Birch']])('keeps the starting entry tied to its staff member and business (%s, %s)', async (who, place) => {
  const original = await started();
  let ended = false;
  const tenant = { ...await h.tenant(who, place), subAccountId: h.world.subAccount(place).id };
  await h.pools.admin.query('INSERT INTO activity_log_open (account_id, entry_id) VALUES ($1,$2)', [original.tenant.accountId, original.entryId]);
  const fail = vi.fn<ScopedBatchJob['fail']>(() => { ended = true; return Promise.resolve(); });
  await drain(offer({ ...original, tenant, fail, renew: () => Promise.resolve(true), release: () => Promise.resolve(),
    progress: () => Promise.resolve(ended ? { status: 'finished' } : { status: 'ready', cursor: 100 }) }));
  expect(fail).toHaveBeenCalledOnce();
  expect(await history(original.id)).toEqual([]);
  expect(await open(original.entryId)).toBe(1);
  await drain(offer({ ...original, fail, renew: () => Promise.resolve(true), release: () => Promise.resolve(),
    progress: () => Promise.resolve({ status: 'finished' }) }));
  expect(await open(original.entryId)).toBe(0);
});
