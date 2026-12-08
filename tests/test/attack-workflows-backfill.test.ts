// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { startMetricsBackfill } from '@mados/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, live, manual, note } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 180_000;
const OLD = '2026-10-01T09:00:00Z';
const agency = () => rest(h, OWNER, null);
const METRICS_BACKFILL = 'workflows.metrics.backfill';
const BACKFILL_BEFORE = '2026-11-23T00:00:00Z';

interface Place {
  id: string;
  name: string;
  accountId: string;
}

async function clinic(label: string): Promise<Place & { workflowId: string }> {
  const name = `${label} ${randomUUID().slice(0, 6)}`;
  const made = ok<{ id: string; brandId: string }>(await agency().call('clients.create', { name, timeZone: 'Europe/London' }), `creating ${name}`);
  const accountId = h.world.account('Harbor').id;
  h.world.subAccounts.push({ id: made.id, name, accountId, brandId: made.brandId });
  const d = rest(h, OWNER, name);
  const wf = await live(h, manual([note('Recall check booked')]), d);
  const rosa = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.${key('r')}@baysidedental.example` }), 'adding Rosa').id;
  ok(await d.call('workflows.enrol', { workflowId: wf.id, recordIds: [rosa] }), 'enrolling Rosa');
  await h.engine?.settle();
  await h.pools.admin.query('UPDATE workflows SET created_at = $2 WHERE id = $1', [wf.id, OLD]);
  return { id: made.id, name, accountId, workflowId: wf.id };
}

async function backfills(subAccountId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM activity_log WHERE sub_account_id = $1 AND action = $2', [subAccountId, METRICS_BACKFILL]);
  return Number(rows[0]?.n ?? 0);
}

async function start(subAccountId: string): Promise<{ told: string[]; unexpected: string[] }> {
  const told: string[] = [];
  const mark = h.unexpectedErrors.length;
  const job = startMetricsBackfill({ migrator: h.pools.migrator, runtime: () => h.runtime, onError: (error) => told.push(String(error)) });
  await job.settle();
  await job.stop();
  return { told: told.filter((t) => t.includes(subAccountId)), unexpected: h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${String(e.error)}`) };
}

async function enrollmentsCounted(place: { name: string }, workflowId: string): Promise<number> {
  const day = new Date(h.clock.now()).toISOString().slice(0, 10);
  const to = new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86_400_000).toISOString();
  await h.engine?.settle();
  const out = ok<{ total: { value: number | null } }>(
    await rest(h, OWNER, place.name).call('metrics.query', { metric: 'workflows.enrollments', period: { from: `${day}T00:00:00.000Z`, to }, timeZone: 'UTC', dateBy: 'started', filter: { field: 'workflowId', op: 'is', value: workflowId } }),
    'counting Enrollments',
  );
  return out.total.value ?? 0;
}

describe('the metrics backfill at worker start', () => {
  it("a closed Account's Sub-account is skipped, telling no error; reopened, the next start backfills it once", async () => {
    const juniper = h.world.account('Juniper').id;
    const place = h.world.subAccount('Juniper');
    const d = rest(h, 'Owner of Juniper', 'Juniper');
    const wf = await live(h, manual([note('Welcome call booked')]), d);
    await h.pools.admin.query('UPDATE workflows SET created_at = $2 WHERE id = $1', [wf.id, OLD]);
    const before = await backfills(place.id);
    expect(before, 'guard: Juniper not backfilled yet (this test runs first)').toBe(0);
    try {
      await h.pools.admin.query('UPDATE accounts SET closed_at = now() WHERE id = $1', [juniper]);
      const closed = await start(place.id);
      expect({ entries: await backfills(place.id), ...closed }, 'skipped while the Account is closed, nothing told').toEqual({ entries: 0, told: [], unexpected: [] });
    } finally {
      await h.pools.admin.query('UPDATE accounts SET closed_at = NULL WHERE id = $1', [juniper]);
    }
    const reopened = await start(place.id);
    expect({ entries: await backfills(place.id), ...reopened }, 'reopened, the next start backfills it once').toEqual({ entries: 1, told: [], unexpected: [] });
    await start(place.id);
    expect(await backfills(place.id), 'once only').toBe(1);
  }, SLOW);

  it('a live Sub-account with an old workflow is backfilled once; a second start adds no entry and no figure', async () => {
    const bayside = await clinic('Bayside Dental');
    expect(await backfills(bayside.id), 'guard: nothing backfilled yet').toBe(0);
    const first = await start(bayside.id);
    expect({ entries: await backfills(bayside.id), ...first }, 'the first start backfills it, telling nothing').toEqual({ entries: 1, told: [], unexpected: [] });
    const counted = await enrollmentsCounted(bayside, bayside.workflowId);
    const second = await start(bayside.id);
    expect({ entries: await backfills(bayside.id), counted: await enrollmentsCounted(bayside, bayside.workflowId), ...second }, 'a second start adds nothing').toEqual({ entries: 1, counted, told: [], unexpected: [] });
    expect(counted, "Rosa's one Enrollment is counted once").toBe(1);
  }, SLOW);

  it("a Sub-account in the Account's trash is skipped, telling no error; restored and resumed, the next start backfills it once", async () => {
    const harbourside = await clinic('Harbourside Orthodontics');
    ok(await agency().call('clients.delete', { id: harbourside.id, confirmName: harbourside.name }), "moving it to the Account's trash");
    const { rows } = await h.pools.admin.query<{ live: boolean }>('SELECT tenancy.sub_account_live($1, $2) AS live', [harbourside.accountId, harbourside.id]);
    expect(rows[0]?.live, 'guard: the Sub-account is in the trash').toBe(false);
    const trashed = await start(harbourside.id);
    expect({ entries: await backfills(harbourside.id), ...trashed }, 'skipped, and nothing told').toEqual({ entries: 0, told: [], unexpected: [] });
    const again = await start(harbourside.id);
    expect({ entries: await backfills(harbourside.id), ...again }, 'skipped at every start while in the trash').toEqual({ entries: 0, told: [], unexpected: [] });
    ok(await agency().call('clients.restore', { id: harbourside.id }), 'restoring it (it comes back paused)');
    ok(await agency().call('clients.resume', { id: harbourside.id }), 'resuming it');
    const restored = await start(harbourside.id);
    expect({ entries: await backfills(harbourside.id), ...restored }, 'restored and resumed, the next start backfills it').toEqual({ entries: 1, told: [], unexpected: [] });
    await start(harbourside.id);
    expect({ entries: await backfills(harbourside.id), counted: await enrollmentsCounted(harbourside, harbourside.workflowId) }, 'once only').toEqual({ entries: 1, counted: 1 });
  }, SLOW);

  it('regression: a paused Sub-account (restored from the trash, still paused) is skipped, telling no error; resumed, the next start backfills it once', async () => {
    const lakeside = await clinic('Lakeside Smiles');
    ok(await agency().call('clients.delete', { id: lakeside.id, confirmName: lakeside.name }), "moving it to the Account's trash");
    ok(await agency().call('clients.restore', { id: lakeside.id }), 'restoring it, still paused');
    const paused = await start(lakeside.id);
    const again = await start(lakeside.id);
    ok(await agency().call('clients.resume', { id: lakeside.id }), 'resuming it');
    const resumed = await start(lakeside.id);
    expect({ paused, again, resumed, entries: await backfills(lakeside.id) }, 'skipped quietly while paused, backfilled once resumed').toEqual({
      paused: { told: [], unexpected: [] },
      again: { told: [], unexpected: [] },
      resumed: { told: [], unexpected: [] },
      entries: 1,
    });
  }, SLOW);

  it('a Sub-account whose only workflow is newer than the cutoff is never picked', async () => {
    const name = `Seaview Family Dentistry ${randomUUID().slice(0, 6)}`;
    const made = ok<{ id: string; brandId: string }>(await agency().call('clients.create', { name, timeZone: 'America/New_York' }), `creating ${name}`);
    h.world.subAccounts.push({ id: made.id, name, accountId: h.world.account('Harbor').id, brandId: made.brandId });
    const wf = await live(h, manual([note('Hygiene visit booked')]), rest(h, OWNER, name));
    await h.pools.admin.query("UPDATE workflows SET created_at = $2::timestamptz + interval '1 day' WHERE id = $1", [wf.id, BACKFILL_BEFORE]);
    const run = await start(made.id);
    expect({ entries: await backfills(made.id), ...run }, 'never picked').toEqual({ entries: 0, told: [], unexpected: [] });
  }, SLOW);
});
