// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createTenantDatabase } from '@mados/db';
import { OUTCOME, createEngine, createMemoryProvider, type EngineOptions } from '@mados/engine';
import { createPermissionCheck } from '@mados/roles';
import { createMemoryOperationStore, createRegistry } from '@mados/tools';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  FROZEN_AFTER_CHECK,
  LATE_TO_THE_WRITE,
  SHORT,
  childrenOf,
  killAll,
  linesBy,
  pendingRow,
  processState,
  providerLines,
  refOf,
  runDrops,
  sendOutcomes,
  sendProblems,
  sendWithReclaim,
  signal,
  stage,
  startRunner,
  terminate,
  waitFor,
  watchdogOf,
  workflowContext,
  writesOf,
  type Runner,
} from './attack-engine.ts';

afterAll(() => killAll());

describe.concurrent('a frozen or slow runner never writes a send twice', () => {
  it('a runner frozen right after its check is killed by its watchdog: the send goes once, recorded as resent', async () => {
    const run = await sendWithReclaim(FROZEN_AFTER_CHECK);
    expect(sendProblems(run)).toEqual([]);
    expect(run.sender?.signal).toBe('SIGKILL');
    expect(run.writes[0]?.worker).toBe('B');
    expect(run.outcomes).toEqual([OUTCOME.resent]);
  });

  it('a request still waiting for its write when the deadline passes is held back: the send goes once', async () => {
    const run = await sendWithReclaim(LATE_TO_THE_WRITE);
    expect(sendProblems(run)).toEqual([]);
    expect(run.writes[0]?.worker).toBe('B');
  });

  it('a runner whose watchdog died gets a new one, and the new one kills it when it freezes after its check', async () => {
    const run = await sendWithReclaim({
      ...FROZEN_AFTER_CHECK,
      async beforeEnrol(s, sender) {
        const first = await watchdogOf(sender);
        signal(first, 'SIGKILL');
        const second = await waitFor(
          'a new watchdog',
          () => childrenOf(sender.pid).find((pid) => pid !== first && processState(pid) !== 'Z'),
          5_000,
        );
        s.extraPids.push(second);
        await sleep(1_500);
      },
    });
    expect(sendProblems(run)).toEqual([]);
    expect(run.sender?.signal).toBe('SIGKILL');
  });

  it('with a longer lease and stall limit on every runner, the quarantine grows with them: the send goes once', async () => {
    const long = { leaseSeconds: 12, stallLimitMs: 10_000 };
    const run = await sendWithReclaim({
      sender: long,
      reclaimer: long,
      fault: { kind: 'compliant', beforeWriteMs: 6_000, freezeAfterCheckMs: 8_000 },
    });
    expect(sendProblems(run)).toEqual([]);
    expect(run.outcomes).toEqual([OUTCOME.foundSent]);
  });

  it('regression: runners configured with different leases or stall limits send twice: the reclaiming runner waits out its own quarantine, not the sender\'s', async () => {
    const run = await sendWithReclaim({
      sender: { leaseSeconds: 12, stallLimitMs: 10_000 },
      fault: { kind: 'compliant', beforeWriteMs: 6_000, freezeAfterCheckMs: 8_000 },
    });
    expect(sendProblems(run)).toEqual([]);
  });

  it('regression: a provider adapter that never calls mayWrite() writes after its lease, and the send goes twice', async () => {
    const run = await sendWithReclaim({ fault: { kind: 'ignores-check', beforeWriteMs: 11_000 } });
    expect(sendProblems(run)).toEqual([]);
  });

  it('regression: mayWrite() says yes after the watchdog process has died, until the event loop hears of it: a freeze then writes the send twice', async () => {
    const run = await sendWithReclaim({ fault: { kind: 'watchdog-dies-before-check', freezeAfterCheckMs: 11_000 } });
    expect(run.probe).toBe(false);
    expect(sendProblems(run)).toEqual([]);
  });

  it('regression: a send reported not_written after mayWrite() said yes is unmarked and sent again, though its request went', async () => {
    const run = await sendWithReclaim({ fault: { kind: 'retry-after-cut', beforeWriteMs: 2_500 } });
    expect(sendProblems(run)).toEqual([]);
  });

  it('createEngine refuses a quarantine shorter than the lease, the stall bound and the lookup lag, however they are set', async () => {
    const system = new pg.Pool();
    const db = createTenantDatabase(new pg.Pool());
    const base: EngineOptions = {
      system,
      database: db,
      registry: createRegistry([]),
      permissions: createPermissionCheck({ db }),
      operations: createMemoryOperationStore(),
      provider: createMemoryProvider(),
    };
    const at = (options: Partial<EngineOptions>) => () => createEngine({ ...base, ...options });
    expect(at({ quarantineSeconds: 55 })).toThrow(/quarantineSeconds/);
    expect(at({ quarantineSeconds: 56 })).not.toThrow();
    expect(at({ leaseSeconds: 60, quarantineSeconds: 85 })).toThrow(/quarantineSeconds/);
    expect(at({ leaseSeconds: 60, quarantineSeconds: 86 })).not.toThrow();
    expect(at({ lookupLagSeconds: 40, quarantineSeconds: 80 })).toThrow(/quarantineSeconds/);
    expect(at({ stallLimitMs: 20_000, quarantineSeconds: 65 })).toThrow(/quarantineSeconds/);
    expect(at({ stallLimitMs: 30_000 })).toThrow(/stallLimitMs/);
    await system.end();
  });
});

describe.concurrent('a runner never wedges', () => {
  it('regression: a provider call that never returns holds its claim loop forever: sendTimeoutMs is not enforced', async () => {
    const s = await stage();
    try {
      await startRunner(s, 'A', { ...SHORT, loops: 1, batchSize: 1 }, { kind: 'hang' });
      const enrollments = await s.enrol(2);
      const went = await waitFor('the other send', () => (enrollments.some((id) => writesOf(s, refOf(id)).length > 0) ? true : undefined), 8_000).catch(
        () => false,
      );
      expect(went).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('regression: with a lease too short for the send deadline, createEngine starts but every send is withheld forever and never stops for Needs attention', async () => {
    const s = await stage();
    try {
      await startRunner(s, 'A', { leaseSeconds: 6, stallLimitMs: 1_200, lookupLagSeconds: 0.5, sendTimeoutMs: 2_000 });
      const [enrollment] = await s.enrol(1);
      if (enrollment === undefined) throw new Error('nothing was enrolled');
      await sleep(9_000);
      const row = await pendingRow(s, enrollment);
      const sent = writesOf(s, refOf(enrollment)).length;
      expect({ sent, state: row?.state, attempts: row?.attempts }).toEqual(expect.objectContaining(sent === 1 ? { sent: 1 } : { state: 2 }));
    } finally {
      await s.close();
    }
  });
});

describe.concurrent('the stall watchdog', () => {
  it('regression: a runner stalled across a short pause of its watchdog outlives the stall bound and writes late', async () => {
    const s = await stage();
    try {
      const runner = await startRunner(s, 'A', SHORT, { kind: 'compliant', freezeAfterCheckMs: 2_800 });
      const watchdog = await watchdogOf(runner);
      s.extraPids.push(watchdog);
      const [enrollment] = await s.enrol(1);
      if (enrollment === undefined) throw new Error('nothing was enrolled');
      const ref = refOf(enrollment);
      const checked = await waitFor('the check', () => linesBy(s, 'A', ref, 'checked')[0], 15_000, 5);
      signal(watchdog, 'SIGSTOP');
      await sleep(Math.max(0, checked.at + 2_000 - Date.now()));
      signal(watchdog, 'SIGCONT');
      await sleep(Math.max(0, checked.at + 4_000 - Date.now()));
      expect(linesBy(s, 'A', ref, 'write')).toEqual([]);
      expect(runner.exit?.signal).toBe('SIGKILL');
    } finally {
      await s.close();
    }
  });
});

describe.concurrent('dropped connections', () => {
  it('regression: a connection dropped inside withTenant (the Drizzle path) ends the process', async () => {
    const s = await stage();
    try {
      const result = await runDrops({ mode: 'drizzle-borrowed', admin: s.target.admin, app: s.target.app, tag: 'attack-drizzle', ctx: workflowContext(s) });
      expect(result.exit.code).toBe(0);
      expect(result.summary).not.toBeNull();
    } finally {
      await s.close();
    }
  });

  it('withTenantClient survives drops between queries, at random moments under load and on idle clients at checkout; the pool recovers', async () => {
    const s = await stage();
    try {
      const result = await runDrops({
        mode: 'client-storm',
        impl: 'product',
        admin: s.target.admin,
        app: s.target.app,
        tag: 'attack-storm',
        ctx: workflowContext(s),
      });
      expect(result.exit.code, result.stderr).toBe(0);
      const summary = result.summary;
      expect(summary).not.toBeNull();
      expect(summary?.failures).toBeGreaterThan(0);
      expect(summary?.recovered).toBe(true);
      expect(summary?.totalCount).toBeLessThanOrEqual(6);
      expect(summary?.waitingCount).toBe(0);
      expect(summary?.idleInTransaction).toBe(0);
    } finally {
      await s.close();
    }
  });

  it('a runner whose connections are dropped again and again lives, sends each step once, and leaves nothing sending, locked or leaked', async () => {
    const s = await stage();
    try {
      const runner: Runner = await startRunner(s, 'A', { ...SHORT, loops: 2, batchSize: 5 }, undefined, 4);
      const enrollments = await s.enrol(20);
      let dropped = 0;
      for (const until = Date.now() + 5_000; Date.now() < until; ) {
        dropped += await terminate(s.admin, runner.config.tag);
        await sleep(150);
      }
      expect(dropped).toBeGreaterThan(0);
      await waitFor(
        'every Enrollment to finish',
        async () => ((await s.system.query(`SELECT 1 FROM engine.pending LIMIT 1`)).rowCount === 0 ? true : undefined),
        45_000,
        200,
      );
      expect(runner.exit, runner.stderr.join('')).toBeNull();
      for (const id of enrollments) {
        expect(writesOf(s, refOf(id)), id).toHaveLength(1);
        const [outcome, ...more] = await sendOutcomes(s, id);
        expect(more).toEqual([]);
        expect([OUTCOME.sent, OUTCOME.foundSent, OUTCOME.resent]).toContain(outcome);
      }
      expect(providerLines(s.providerFile).filter((line) => line.type === 'write')).toHaveLength(enrollments.length);
      await sleep(500);
      const leftOpen = async () =>
        (
          await s.admin.query<{ open: string; locks: string }>(
            `SELECT (SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE $1 AND xact_start IS NOT NULL AND state <> 'active')::text AS open,
                    (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                      WHERE a.application_name LIKE $1 AND a.state = 'idle' AND l.locktype <> 'virtualxid')::text AS locks`,
            [`${runner.config.tag}%`],
          )
        ).rows[0];
      let left = await leftOpen();
      for (const until = Date.now() + 5_000; Date.now() < until && (left?.open !== '0' || left.locks !== '0'); ) {
        await sleep(50);
        left = await leftOpen();
      }
      expect(left).toEqual({ open: '0', locks: '0' });
      const stats = [...runner.lines].reverse().find((line) => line['ev'] === 'stats') as
        | { pools: Record<'system' | 'app', { total: number; waiting: number }> }
        | undefined;
      expect(stats?.pools.system.total).toBeLessThanOrEqual(4);
      expect(stats?.pools.app.total).toBeLessThanOrEqual(4);
      expect(stats?.pools.system.waiting).toBe(0);
      expect(stats?.pools.app.waiting).toBe(0);
    } finally {
      await s.close();
    }
  });
});
