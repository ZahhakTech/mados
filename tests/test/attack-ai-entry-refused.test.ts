// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
let routineId = '';

beforeAll(async () => {
  h = await boot();
  const topUp = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } });
  if (!topUp.ok) throw new Error(`the Wallet top-up failed: ${JSON.stringify(topUp)}`);
  const made = await owner().call('routines.create', { name: 'Weekly contacts report', task: 'List the Contacts added this week.', grant: { tools: ['contacts.list'] } });
  if (!made.ok) throw new Error(`the Routine could not be made: ${JSON.stringify(made)}`);
  routineId = (made.data as { id: string }).id;
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

const owner = () => h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');

async function runningTasks(): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM ai_computer_tasks WHERE sub_account_id = $1 AND status = 'running'", [h.world.subAccount('Acme').id]);
  return Number(rows[0]?.n ?? 0);
}

async function rowsIn(table: 'ai_routine_runs' | 'ai_computer_tasks'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE sub_account_id = $1`, [h.world.subAccount('Acme').id]);
  return Number(rows[0]?.n ?? 0);
}

async function withEntriesRefused(name: string, input: Record<string, unknown>) {
  await h.failActivityLog(h.world.account('Harbor').id);
  try {
    return await owner().call(name, input);
  } finally {
    await h.clearFaults();
  }
}

describe('a call that works outside its transaction, when its Activity log entry cannot be written', () => {
  it('regression: routines.run keeps the run it recorded, running for good, when its Activity log entry cannot be written', async () => {
    const before = await rowsIn('ai_routine_runs');
    const out = await withEntriesRefused('routines.run', { id: routineId });
    expect(out.ok, 'the run fails with its entry').toBe(false);
    expect(await rowsIn('ai_routine_runs'), "the failed call leaves no run in the Routine's history").toBe(before);
  }, 120_000);

  it('regression: computer-use.tasks.start with wait keeps the task it recorded, running for good, when its Activity log entry cannot be written', async () => {
    const before = await runningTasks();
    const browsers = h.fakes.browsers.sessions.length;
    const since = new Date();
    const out = await withEntriesRefused('computer-use.tasks.start', { goal: "Read the supplier's prices", startUrl: 'https://example.org/prices', wait: true });
    expect(out.ok, 'the task fails with its entry').toBe(false);
    const opened = h.fakes.browsers.sessions.slice(browsers);
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM wallet.reservation WHERE sub_account_id = $1 AND created_at >= $2 AND state IN ('held', 'unknown')", [h.world.subAccount('Acme').id, since]);
    await h.clock.advance(3 * 60_000);
    const charged = async () =>
      (
        await h.pools.admin.query<{ events: string; charge: string }>(
          `SELECT count(DISTINCT u.id)::text AS events,
                  coalesce(sum((SELECT sum(l.amount) FROM wallet.line l WHERE l.sub_account_id = u.sub_account_id AND l.op_id = u.op_id AND l.kind IN ('settle', 'charge'))), 0)::text AS charge
             FROM wallet.usage_event u WHERE u.sub_account_id = $1 AND u.op_id LIKE 'ai:computer:%' AND u.happened_at >= $2`,
          [h.world.subAccount('Acme').id, since],
        )
      ).rows[0];
    let usage = await charged();
    for (const until = Date.now() + 15_000; Number(usage?.events ?? 0) === 0 && Date.now() < until; await new Promise((r) => setTimeout(r, 100))) usage = await charged();
    expect({ running: (await runningTasks()) - before, browsersLeftOpen: opened.filter((b) => b.closedAt === null).length, holdsLeftOpen: Number(rows[0]?.n ?? 0), minutesCharged: Number(usage?.events ?? 0), chargedSomething: BigInt(usage?.charge ?? '0') > 0n }, 'the failed call leaves no task running, no browser open and no Wallet hold, and its minutes charged once').toEqual({
      running: 0,
      browsersLeftOpen: 0,
      holdsLeftOpen: 0,
      minutesCharged: 1,
      chargedSomething: true,
    });
  }, 120_000);

  it('a computer-use task that works on by itself keeps nothing when its Activity log entry cannot be written', async () => {
    const before = await rowsIn('ai_computer_tasks');
    const out = await withEntriesRefused('computer-use.tasks.start', { goal: "Read the supplier's prices", startUrl: 'https://example.org/prices' });
    expect(out.ok, 'the task fails with its entry').toBe(false);
    expect(await rowsIn('ai_computer_tasks'), 'the failed call leaves no task').toBe(before);
  }, 120_000);
});
