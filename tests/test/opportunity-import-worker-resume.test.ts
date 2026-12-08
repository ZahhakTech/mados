// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/boot.ts';
import type { Driver } from '../src/index.ts';
import { download } from './attack-contacts.ts';
import { OWNER, ok, pipeline, rest } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

const START = 'opportunities.import.start';
const STEP = 'opportunities.import.run';
const WORKER_TIMEOUT = 120_000;
const TEST_TIMEOUT = 600_000;
let h: Harness;

interface Job {
  id: string;
  status: string;
  rows: number;
  added: number;
  rejected: number;
  contactsAdded: number;
  rejectedFileId: string | null;
  results?: { row: number; outcome: string; reason: string | null; opportunityId: string | null }[];
}

beforeAll(async () => {
  h = await boot({
    tools: (deps) => defaultTools(deps).map((tool) => {
      if (tool.name !== START) return tool;
      return { ...tool, async handler(input, context) {
        const result = await tool.handler(input, context);
        if (result['status'] === 'running') {
          await context.db?.query("UPDATE opportunity_imports SET claimed_until = now() + interval '10 minutes' WHERE id = $1", [result['id']]);
        }
        return result;
      } };
    }),
  });
}, WORKER_TIMEOUT);
afterAll(async () => { await h?.close(); });

async function start(d: Driver, pipelineId: string) {
  const rows = Array.from({ length: 300 }, (_, i) => {
    const n = i + 1;
    return [`Maintenance visit ${n}`, `${pipelineId}-${n}@example.com`, n === 7 || n === 251 ? 'Unavailable' : 'New'].join(',');
  });
  const contentBase64 = Buffer.from(['name,email,stage', ...rows].join('\n')).toString('base64');
  const job = ok<Job>(await d.call(START, { pipelineId, contentBase64, mapping: { name: 'name', email: 'email', stage: 'stage' }, fileName: 'maintenance.csv' }), 'starting the 300-row import');
  expect([job.status, job.rows, job.added, job.rejected]).toEqual(['running', 300, 99, 1]);
  return job;
}

async function state(id: string) {
  const result = await h.pools.admin.query<{ next_row: number; entry_id: string; status: string; error: string | null }>(
    'SELECT next_row, entry_id, status, error FROM opportunity_imports WHERE id = $1', [id]);
  const row = result.rows[0];
  if (!row) throw new Error('The started import was missing');
  return row;
}

async function openEntry(entryId: string) {
  return (await h.pools.admin.query('SELECT 1 FROM activity_log_open WHERE entry_id = $1', [entryId])).rowCount;
}

async function expireLease(id: string) {
  await h.pools.admin.query("UPDATE opportunity_imports SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1", [id]);
}

async function liveCount(pipelineId: string) {
  const result = await h.pools.admin.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM opportunities o JOIN records r USING (sub_account_id, id)
      WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL`, [pipelineId]);
  return result.rows[0]?.count;
}

async function seedOldCursor(id: string) {
  const previous = await state(id);
  expect(previous.next_row).toBe(100);
  const tenant = await h.tenant(OWNER, 'Acme');
  await h.pools.admin.query('INSERT INTO activity_log_open (account_id, entry_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [tenant.accountId, previous.entry_id]);
  const options = { tenant, surface: 'rest' as const, operationId: `opportunities.import.${id}.100`, job: { startedBy: START, entryId: previous.entry_id } };
  const batch = await h.runtime.run(STEP, { id }, options);
  if (!batch.ok) throw new Error(batch.error.message);
  const replay = await h.runtime.run(STEP, { id }, options);
  expect(replay.ok).toBe(true);
  expect((await state(id)).next_row).toBe(200);
  return previous.entry_id;
}

it('resumes an original worker’s committed cursor and entry, preserves the rejected CSV and undoes all batches together', async () => {
  const p = await pipeline(h);
  const caller = rest(h);
  const job = await start(caller, p.id);
  const entry = await seedOldCursor(job.id);
  expect(await liveCount(p.id)).toBe(199);
  await h.restart('jobs');
  expect((await state(job.id)).next_row).toBe(200);
  await expireLease(job.id);
  await expect.poll(async () => (await state(job.id)).status, { timeout: WORKER_TIMEOUT }).toBe('finished');
  await expect.poll(() => openEntry(entry), { timeout: 15_000 }).toBe(0);

  const done = ok<Job>(await caller.call('opportunities.import.get', { id: job.id, results: true }), 'reading the resumed import');
  expect([done.added, done.rejected, done.contactsAdded, await liveCount(p.id)]).toEqual([298, 2, 298, 298]);
  expect(done.results?.map((r) => r.row)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
  expect(done.results?.filter((r) => r.outcome === 'rejected').map((r) => r.row)).toEqual([7, 251]);
  expect(new Set(done.results?.flatMap((r) => r.opportunityId ? [r.opportunityId] : [])).size).toBe(298);
  const rejected = await download(h, caller, done.rejectedFileId ?? '');
  expect(rejected).toContain('Maintenance visit 7');
  expect(rejected).toContain('Maintenance visit 251');

  const tenant = await h.tenant(OWNER, 'Acme');
  await h.pools.admin.query('INSERT INTO activity_log_open (account_id, entry_id) VALUES ($1,$2)', [tenant.accountId, entry]);
  await h.restart('jobs');
  await expect.poll(() => openEntry(entry), { timeout: 15_000 }).toBe(0);
  expect(await liveCount(p.id)).toBe(298);
  const undone = ok<{ conflicts: unknown[] }>(await caller.call('activity-log.undo', { entryId: entry }), 'undoing the original import entry');
  expect(undone.conflicts).toEqual([]);
  expect(await liveCount(p.id)).toBe(0);
}, TEST_TIMEOUT);

it('honors a cancellation at a stored cursor and never imports the remaining rows after restart', async () => {
  const p = await pipeline(h);
  const caller = rest(h);
  const job = await start(caller, p.id);
  const entry = await seedOldCursor(job.id);
  const cancelled = ok<Job>(await caller.call('opportunities.import.cancel', { id: job.id }), 'cancelling before the next worker claims the job');
  expect([cancelled.status, cancelled.added, cancelled.rejected]).toEqual(['cancelled', 199, 1]);
  await expireLease(job.id);
  await h.restart('jobs');
  await expect.poll(() => openEntry(entry), { timeout: 15_000 }).toBe(0);
  expect([await liveCount(p.id), (await state(job.id)).next_row]).toEqual([199, 200]);
  ok(await caller.call('activity-log.undo', { entryId: entry }), 'undoing only the committed rows');
  expect(await liveCount(p.id)).toBe(0);
}, TEST_TIMEOUT);

it('uses the starter’s current permission when resuming a previously allowed import', async () => {
  const p = await pipeline(h);
  await asRole(h, 'Kim', { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS } }, async () => {
    const job = await start(rest(h, 'Kim'), p.id);
    await asRole(h, 'Kim', { rights: { opportunities: ['view'], contacts: ['view'] } }, async () => {
      await h.restart('jobs');
      await expireLease(job.id);
      await expect.poll(async () => (await state(job.id)).status, { timeout: WORKER_TIMEOUT }).toBe('finished');
      const final = ok<Job>(await rest(h, 'Kim').call('opportunities.import.get', { id: job.id }), 'the starter reading her stopped import');
      expect([final.added, final.rejected, await liveCount(p.id)]).toEqual([99, 201, 99]);
      expect((await state(job.id)).error).toBeTruthy();
    });
  });
}, TEST_TIMEOUT);
