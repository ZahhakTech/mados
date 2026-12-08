// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FULL,
  MAIN_ACTIONS,
  actionRate,
  chaos,
  checkCrash,
  counters,
  cpuSeconds,
  drain,
  loadConfig,
  query,
  runLoad,
  runnerEvents,
  seed,
  seedBacklog,
  startDelays,
  startFleet,
  startServer,
  stopServer,
  tableBytes,
  tableRows,
  topStatements,
  type CrashCheck,
  type Fleet,
  type SeedPlan,
  type Server,
} from './engine.ts';

const MINUTE = 60_000;
const config = loadConfig();
const say = (line: string) => process.stdout.write(`[engine-scale ${new Date().toISOString()}] ${line}\n`);
const results: Record<string, unknown> = { config };
const save = () => writeFileSync(path.join(config.out, 'results.json'), JSON.stringify(results, null, 2));

let server: Server;
let plan: SeedPlan;
let fleet: Fleet | undefined;

const PEAK = FULL.peakActionsPerSecond;
const PEAK_ENROLMENTS = PEAK / MAIN_ACTIONS;

describe('the workflow engine at full scale, with skew and crash tests', () => {
  beforeAll(async () => {
    mkdirSync(config.out, { recursive: true });
    say(`out ${config.out}; scale ${config.scale}; ${config.runners} runners; Postgres ${config.pgCpus} CPUs`);
    server = await startServer(config);
    say(`server ${server.container} on 127.0.0.1:${server.port}`);
    plan = await seed(server, config, say);
    results['seed'] = { ...plan, subs: plan.subs.length };
    save();
    fleet = await startFleet(server, config);
  }, 6 * 60 * MINUTE);

  afterAll(async () => {
    await fleet?.stop();
    if (server) {
      results['statements'] = await topStatements(server).catch(() => []);
      results['finalBytes'] = await tableBytes(server.admin).catch(() => ({}));
      results['finalRows'] = await tableRows(server.admin).catch(() => ({}));
      save();
      if (process.env['ENGINE_LOAD_KEEP'] !== '1') stopServer(server);
    }
  }, 5 * MINUTE);

  it(`regression: with the recovery backlog due and more offered than it can take, it finishes ${PEAK} actions a second`, async () => {
    const backlog = await seedBacklog(server, plan);
    const before = counters(server);
    const cpu0 = cpuSeconds(server);
    const t0 = Date.now();
    const load = await runLoad(server, config, { label: 'capacity', LOAD_RATE: PEAK_ENROLMENTS * 2, LOAD_DURATION: 180, LOAD_TRIGGER: 'load.lead' });
    const t1 = Date.now();
    const cpu1 = cpuSeconds(server);
    const after = counters(server);
    const [b, a] = await Promise.all([before, after]);
    const rate = await actionRate(server, t0 + 30_000, t1);
    const actions = rate.series.reduce((x, y) => x + y * 10, 0);
    await fleet?.stop();
    const left = await query<{ n: number }>(server.admin, `WITH d AS (DELETE FROM engine.pending WHERE run_at < now() + interval '1 day' RETURNING 1) SELECT count(*)::int AS n FROM d`);
    fleet = await startFleet(server, config);
    results['capacity'] = {
      backlog,
      offeredActionsPerSecond: PEAK_ENROLMENTS * 2 * MAIN_ACTIONS,
      load: load.summary,
      rate,
      leftPending: left[0]?.n,
      commitsPerAction: Math.round(((a.commits - b.commits) / Math.max(1, actions)) * 100) / 100,
      walBytesPerAction: Math.round((a.walBytes - b.walBytes) / Math.max(1, actions)),
      pendingDeadRows: a.pendingDead,
      pendingAutovacuums: a.pendingVacuums - b.pendingVacuums,
      postgresCpus: Math.round(((cpu1.postgres - cpu0.postgres) / ((t1 - t0) / 1000)) * 10) / 10,
      machineBusyCpus: Math.round((((cpu1.machine - cpu0.machine) - (cpu1.idle - cpu0.idle)) / ((t1 - t0) / 1000)) * 10) / 10,
    };
    save();
    say(`capacity ${JSON.stringify({ ...rate, series: undefined })}`);
    expect(rate.median, `sustained actions a second (10 s buckets): ${JSON.stringify(rate.series)}`).toBeGreaterThanOrEqual(PEAK);
  }, 30 * MINUTE);

  let skew: { rate: Awaited<ReturnType<typeof actionRate>>; others: Awaited<ReturnType<typeof startDelays>>; drainS: number; offered: number } | undefined;

  async function runSkew() {
    if (skew) return skew;
    const subOne = plan.subs[0]?.id;
    const t0 = Date.now();
    const load = await runLoad(server, config, { label: 'skew', LOAD_RATE: PEAK_ENROLMENTS, LOAD_DURATION: 300, LOAD_TRIGGER: 'load.lead', LOAD_BROADCAST: 100_000, LOAD_BROADCAST_AT: 60 });
    const t1 = Date.now();
    const left = await drain(server, 15 * MINUTE);
    const t2 = Date.now();
    const rate = await actionRate(server, t0 + 30_000, t1);
    const others = await startDelays(server, t0 + 60_000, t1, 'h.sub_account_id <> $3', [subOne]);
    const broadcast = await startDelays(server, t0 + 60_000, t2, 'h.sub_account_id = $3', [subOne]);
    const offered = PEAK + 200_000 / ((t1 - t0) / 1000 - 60);
    skew = { rate, others, drainS: Math.round((t2 - t1) / 1000), offered };
    results['skew'] = { load: load.summary, rate, othersDuringBroadcast: others, broadcastSubAccount: broadcast, drainSecondsAfterLoad: skew.drainS, leftAfterDrain: left };
    save();
    say(`skew ${JSON.stringify({ rate: { ...rate, series: undefined }, others, broadcast, drainS: skew.drainS })}`);
    return skew;
  }

  it('regression: at 2,800 actions a second with skew and a 100,000-Contact broadcast, other Sub-accounts\' steps start within a minute of being due', async () => {
    const { others } = await runSkew();
    expect(others.steps).toBeGreaterThan(0);
    expect(others.p99, `other Sub-accounts' start delay in seconds: ${JSON.stringify(others)}`).toBeLessThanOrEqual(60);
  }, 40 * MINUTE);

  it('regression: at 2,800 actions a second with skew and a broadcast, it keeps up: the backlog empties within a minute of the load ending', async () => {
    const { drainS, rate } = await runSkew();
    expect(drainS, `drain after the load ended, s; actions a second while loaded: ${JSON.stringify(rate.series)}`).toBeLessThanOrEqual(60);
  }, 40 * MINUTE);

  let crash: { check: CrashCheck; chaos: string[]; events: Record<string, number> } | undefined;

  async function runCrash() {
    if (crash) return crash;
    await fleet?.stop();
    fleet = await startFleet(server, config, { SLOW_RATE: '0.002', ERR_RATE: '0.002', REJECT_RATE: '0.002', DROP_RATE: '0.003' });
    const durationS = 600;
    const t0 = Date.now();
    const [load, log] = await Promise.all([
      runLoad(server, config, { label: 'crash', LOAD_RATE: PEAK_ENROLMENTS, LOAD_DURATION: durationS, LOAD_TRIGGER: 'load.crash' }),
      chaos(
        server,
        fleet,
        {
          durationS,
          pauses: 8,
          pauseS: 50,
          pauseStartS: 40,
          pauseEveryS: 65,
          freezesAtS: [125, 390],
          kills: true,
          postgresKillAtS: 300,
          gracefulAtS: 420,
          postgresRestartAtS: 480,
        },
        say,
      ),
    ]);
    const t1 = Date.now();
    const left = await drain(server, 20 * MINUTE);
    await sleep(5_000);
    const names = [...fleet.runners.keys()];
    await Promise.all([...fleet.runners.values()].map((runner) => runner.stop()));
    const check = await checkCrash(server, load.eventsFile, fleet.providerUrl);
    fleet.provider.kill('SIGTERM');
    const rate = await actionRate(server, t0 + 30_000, t1);
    const events = runnerEvents(config.out, names);
    crash = { check, chaos: log, events };
    results['crash'] = { load: load.summary, leftAfterDrain: left, rate, check, runnerEvents: events, chaos: log };
    save();
    say(`crash ${JSON.stringify({ ...check, anomalies: check.anomalies.slice(0, 5) })}`);
    fleet = await startFleet(server, config);
    return crash;
  }

  it('under kill -9s, pauses past the lease, freezes after the check and Postgres restarts at 2,800 actions a second, no internal effect is lost or doubled', async () => {
    const { check } = await runCrash();
    expect(check.generated).toBeGreaterThan(0);
    expect({ missingEnrollments: check.missingEnrollments, doubleEnrollments: check.doubleEnrollments, unfinished: check.unfinished, contacts: check.contacts, effects: check.effects }).toEqual({
      missingEnrollments: 0,
      doubleEnrollments: 0,
      unfinished: 0,
      contacts: { checked: check.contacts.checked, mismatched: 0, effectsMissing: 0, effectsExtra: 0 },
      effects: { once: check.effects.once, lost: 0, doubled: 0, withoutOneEntry: 0 },
    });
  }, 60 * MINUTE);

  it('under the same chaos, no send is repeated and every send is recorded truthfully', async () => {
    const { check } = await runCrash();
    expect(check.sends.received).toBeGreaterThan(0);
    expect(
      { repeated: check.sends.repeated, noRecord: check.sends.noRecord, sentButRecordedNotSent: check.sends.sentButRecordedNotSent, recordedSentNotReceived: check.sends.recordedSentNotReceived },
      JSON.stringify(check.anomalies.slice(0, 10)),
    ).toEqual({ repeated: 0, noRecord: 0, sentButRecordedNotSent: 0, recordedSentNotReceived: 0 });
  }, 60 * MINUTE);
});
