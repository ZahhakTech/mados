// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { buildSeededDatabase } from '../src/template.ts';
import { ACME_MAIN, readyToText } from '../test/attack-bulk-send.ts';
import { bootRecords } from '../test/attack-records.ts';
import { actionRate, cpuSeconds, query, seed as seedEngine, startDelays, startServer, stopServer, supervise, topStatements, type Server, type Supervised } from './engine.ts';
import {
  BUDGETS,
  OP_KIND,
  SERVER_POOLS,
  TARGET,
  contactOf,
  dbSize,
  onPlatform,
  pct,
  platformConfig,
  platformTarget,
  publishWorkflows,
  sample,
  seedContacts,
  seedSubAccounts,
  writePlan,
  type ApiReport,
  type Plan,
  type PlanSub,
  type Sample,
} from './platform.ts';
import { ADMIN, contactSql, copyRows, lanes, ok, phoneOf, requireTestMachine, rest, seedAcme, seededIds } from './seed.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;
const BIRCH_NUMBER = '+12025550177';
const config = platformConfig();
const say = (line: string) => process.stdout.write(`[platform ${new Date().toISOString()}] ${line}\n`);
const results: Record<string, unknown> = { config, target: TARGET, budgets: BUDGETS };
const save = () => writeFileSync(path.join(config.out, 'results.json'), JSON.stringify(results, null, 2));

let server: Server | undefined;
let h: Harness | undefined;
const workers: Supervised[] = [];
const apis: ChildProcess[] = [];

interface OpSummary extends ReturnType<typeof pct> {
  kind: string;
  ok: number;
  errors: Record<string, number>;
  errorRate: number;
}
let summary: Record<string, Record<string, OpSummary>> = {};
let lag: Record<string, Record<string, unknown>> = {};

async function seedAcmeExtras(harness: Harness, acme: PlanSub): Promise<void> {
  const admin = rest(harness, ADMIN, 'Acme');
  if (config.bigConversations > 0) {
    const phone = '+14045550123';
    const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Inbox', lastName: 'Template', phone }), 'the template Contact');
    const body = 'Where is my order TPLX';
    const posted = await harness.fakes.sms.receive({ from: phone, to: ACME_MAIN, body });
    if (posted.status < 200 || posted.status >= 300) throw new Error(`the template text was refused: ${posted.status}`);
    let message: { id: string; conversation_id: string } | undefined;
    for (let waited = 0; !message && waited < 60_000; waited += 250) {
      message = (await harness.pools.admin.query<{ id: string; conversation_id: string }>('SELECT id, conversation_id FROM messages WHERE sub_account_id = $1 AND body = $2', [acme.id, body])).rows[0];
      if (!message) await sleep(250);
    }
    if (!message) throw new Error('the template text never reached a conversation');
    const conversation = seededIds('conversation');
    const entry = seededIds('message');
    const ids = { [contact.id]: contactSql('i'), [message.conversation_id]: conversation.sql('i'), [message.id]: entry.sql('i') };
    const when = `timestamptz '2026-01-01 00:00:00+00' + i * interval '10 seconds'`;
    const unread = 'i % 20 = 0';
    await copyRows(harness, 'conversations', config.bigConversations, {
      where: 't.sub_account_id = $1 AND t.id = $2',
      params: [acme.id, message.conversation_id],
      ids,
      set: { last_activity_at: when, created_at: when, unread_count: `CASE WHEN ${unread} THEN 1 ELSE 0 END`, awaiting_reply_since: `CASE WHEN ${unread} THEN ${when} ELSE NULL END` },
    });
    await copyRows(harness, 'messages', config.bigConversations, {
      where: 't.sub_account_id = $1 AND t.id = $2',
      params: [acme.id, message.id],
      ids,
      token: 'TPLX',
      set: { at: when, created_at: when, taken_at: when, external_id: `CASE WHEN t.external_id IS NULL THEN NULL ELSE t.external_id || '-' || i END` },
    });
    acme.conversations = config.bigConversations;
  }
  if (config.bigOpportunities > 0) {
    const sales = ok<{ id: string; stages: { id: string; name: string }[] }>(
      await admin.call('pipelines.create', { name: 'Load Sales', stages: [{ name: 'New' }, { name: 'Proposal' }, { name: 'Negotiation' }] }),
      'the Sales pipeline',
    );
    const stageNew = sales.stages[0]?.id ?? '';
    const proposal = sales.stages[1]?.id ?? '';
    const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Board', lastName: 'Template' }), 'the board template Contact');
    const template = ok<{ id: string }>(
      await admin.call('opportunities.create', { name: 'Load deal TPLX', pipelineId: sales.id, stageId: proposal, contactId: contact.id, value: { amountMicros: 1_000_000 } }),
      'the template Opportunity',
    );
    const opportunity = seededIds('opportunity');
    const ids = { [template.id]: opportunity.sql('i'), [contact.id]: contactSql('i'), [proposal]: `'${stageNew}'::uuid` };
    const where = { where: 't.sub_account_id = $1 AND t.id = $2', params: [acme.id, template.id] };
    const recordWhere = { where: 't.sub_account_id = $1 AND t.record_id = $2', params: [acme.id, template.id] };
    await copyRows(harness, 'records', config.bigOpportunities, { ...where, ids });
    await copyRows(harness, 'record_state', config.bigOpportunities, { ...recordWhere, ids });
    await copyRows(harness, 'opportunities', config.bigOpportunities, {
      ...where,
      ids,
      token: 'TPLX',
      set: { amount_micros: `(((i - 1) % 100) + 1) * 10000000`, stage_history: `replace(t.stage_history::text, '${proposal}', '${stageNew}')::jsonb` },
    });
    acme.pipeline = { id: sales.id, stageIds: sales.stages.map((s) => s.id) };
    acme.opportunities = config.bigOpportunities;
  }
}

function startApi(planFile: string, name: string, share: number): ChildProcess {
  const stream = createWriteStream(path.join(config.out, `${name}.log`), { flags: 'a' });
  const child = spawn(process.execPath, [path.join(HERE, 'platform-api.ts'), planFile, name, String(share)], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.pipe(stream, { end: false });
  child.stderr?.pipe(stream, { end: false });
  return child;
}

async function inboundStream(harness: Harness, plan: Plan, windows: { name: string; from: number; to: number }[]): Promise<void> {
  const report: ApiReport = { process: 'inbound', phases: {} };
  const textable = plan.subs.filter((s) => s.textable !== null && s.contacts > 0);
  const pending: Promise<void>[] = [];
  let k = 0;
  for (const [i, phase] of plan.phases.entries()) {
    const w = windows[i];
    const op = { ms: [] as number[], errors: {} as Record<string, number> };
    report.phases[phase.name] = { offered: 0, notSent: 0, lateStartsMs: [], ops: { 'inbound sms webhook': op } };
    if (!w || phase.inboundRate <= 0 || textable.length === 0) continue;
    let next = w.from + (-Math.log(1 - Math.random()) / phase.inboundRate) * 1000;
    while (Date.now() < w.to) {
      while (next <= Date.now() && next < w.to) {
        next += (-Math.log(1 - Math.random()) / phase.inboundRate) * 1000;
        const sub = textable[Math.floor(Math.random() * textable.length)];
        const p = report.phases[phase.name];
        if (!sub?.textable || !p) continue;
        p.offered++;
        const t0 = performance.now();
        pending.push(
          harness.fakes.sms
            .receive({ from: phoneOf(1 + Math.floor(Math.random() * sub.contacts)), to: sub.textable.number, body: `Is it still available? ${++k}` })
            .then(
              (posted) => {
                if (posted.status >= 200 && posted.status < 300) op.ms.push(Math.round((performance.now() - t0) * 10) / 10);
                else op.errors[`${posted.status}`] = (op.errors[`${posted.status}`] ?? 0) + 1;
              },
              (error: unknown) => {
                const code = `thrown: ${String((error as Error)?.message ?? error).slice(0, 80)}`;
                op.errors[code] = (op.errors[code] ?? 0) + 1;
              },
            ),
        );
      }
      await sleep(20);
    }
  }
  await Promise.all(pending);
  writeFileSync(path.join(plan.out, 'api-inbound.json'), JSON.stringify(report));
}

function phaseWindows(plan: Plan): { name: string; from: number; to: number }[] {
  let at = plan.startAt;
  return plan.phases.map((p) => {
    const w = { name: p.name, from: at, to: at + p.seconds * 1000 };
    at = w.to;
    return w;
  });
}

function summarise(reports: ApiReport[]): Record<string, Record<string, OpSummary>> {
  const out: Record<string, Record<string, OpSummary>> = {};
  const phaseNames = [...new Set(reports.flatMap((r) => Object.keys(r.phases)))];
  for (const phase of phaseNames) {
    const ops = new Map<string, { ms: number[]; errors: Record<string, number> }>();
    let offered = 0;
    let notSent = 0;
    const late: number[] = [];
    for (const r of reports) {
      const p = r.phases[phase];
      if (!p) continue;
      offered += p.offered;
      notSent += p.notSent;
      late.push(...p.lateStartsMs);
      for (const [opName, o] of Object.entries(p.ops)) {
        const into = ops.get(opName) ?? { ms: [], errors: {} };
        into.ms.push(...o.ms);
        for (const [code, n] of Object.entries(o.errors)) into.errors[code] = (into.errors[code] ?? 0) + n;
        ops.set(opName, into);
      }
    }
    const rows: Record<string, OpSummary> = {};
    for (const [opName, o] of [...ops].sort((a, b) => a[0].localeCompare(b[0]))) {
      const failed = Object.values(o.errors).reduce((a, b) => a + b, 0);
      rows[opName] = { ...pct(o.ms), kind: OP_KIND[opName] ?? 'other', ok: o.ms.length, errors: o.errors, errorRate: Math.round((failed / Math.max(1, failed + o.ms.length)) * 10_000) / 10_000 };
    }
    out[phase] = rows;
    results[`generator.${phase}`] = { offered, notSent, lateStartMs: pct(late) };
  }
  return out;
}

const PROBE_CALLS = 20;
const failed = (error: unknown) => [{ failed: String((error as Error)?.message ?? error).slice(0, 300) }];
const statementTotals = async (admin: string) =>
  (await query(admin, 'SELECT round(sum(total_plan_time))::bigint AS plan_ms, round(sum(total_exec_time))::bigint AS exec_ms, sum(calls)::bigint AS calls, sum(plans)::bigint AS plans FROM pg_stat_statements').catch(failed))[0];

async function probeStatements(harness: Harness, acme: PlanSub, admin: string): Promise<Record<string, unknown>> {
  const d = rest(harness, ADMIN, 'Acme');
  const ops: [string, (i: number) => Promise<unknown>][] = [
    ['contacts.get', (i) => d.call('contacts.get', { id: contactOf(acme, 1_000 + i) })],
    ['contacts.list page', () => d.call('contacts.list', { limit: 50, count: false })],
    ['conversations.list', () => d.call('conversations.list', { limit: 50 })],
    ['records.timeline.list', (i) => d.call('records.timeline.list', { recordId: contactOf(acme, 1_000 + i) })],
    ['records.tags.add', (i) => d.call('records.tags.add', { recordId: contactOf(acme, 2_000 + i), tags: ['probe'] })],
  ];
  type Row = { query: string; calls: string; plans: string; plan_ms: number; exec_ms: number };
  const read = () =>
    query<Row>(
      admin,
      `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query, calls, plans, total_plan_time AS plan_ms, total_exec_time AS exec_ms
         FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND query NOT LIKE '%pg_stat_statements%'`,
    );
  const out: Record<string, unknown> = {};
  for (const [opName, run] of ops) {
    await query(admin, 'SELECT pg_stat_statements_reset()');
    const t0 = Date.now();
    for (let i = 0; i < PROBE_CALLS; i++) await run(i);
    const elapsed = Date.now() - t0;
    const busy = await read();
    await query(admin, 'SELECT pg_stat_statements_reset()');
    await sleep(elapsed);
    const idle = new Map((await read()).map((r) => [r.query, Number(r.calls)]));
    const per = (x: number) => Math.round((x / PROBE_CALLS) * 1000) / 1000;
    const rows = busy
      .map((r) => ({ query: r.query, calls: per(Number(r.calls) - (idle.get(r.query) ?? 0)), plans: per(Number(r.plans)), planMs: per(r.plan_ms), execMs: per(r.exec_ms) }))
      .filter((r) => r.calls > 0)
      .sort((a, b) => b.planMs + b.execMs - (a.planMs + a.execMs));
    const sum = (k: 'calls' | 'plans' | 'planMs' | 'execMs') => Math.round(rows.reduce((a, r) => a + r[k], 0) * 1000) / 1000;
    out[opName] = { msPerCall: per(elapsed), statements: sum('calls'), plans: sum('plans'), planMs: sum('planMs'), execMs: sum('execMs'), top: rows.slice(0, 15) };
  }
  return out;
}

function topLocks(samples: Sample[]): { waiting: string; blocker: string; blockerApp: string; seen: number; sessions: number }[] {
  const seen = new Map<string, { waiting: string; blocker: string; blockerApp: string; seen: number; sessions: number }>();
  for (const x of samples) {
    for (const l of x.locks ?? []) {
      const key = `${l.waiting}|${l.blocker}|${l.blockerApp}`;
      const e = seen.get(key) ?? { waiting: l.waiting, blocker: `${l.blockerState}: ${l.blocker}`, blockerApp: l.blockerApp, seen: 0, sessions: 0 };
      e.seen++;
      e.sessions += l.n;
      seen.set(key, e);
    }
  }
  return [...seen.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 8);
}

function lagSummary(samples: Sample[], windows: { name: string; from: number; to: number }[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const w of windows) {
    const s = samples.filter((x) => x.t >= w.from && x.t <= w.to);
    const first = s[0];
    const last = s[s.length - 1];
    if (!first || !last || last.t === first.t) continue;
    const dt = (last.t - first.t) / 1000;
    const relays = [...new Set(s.flatMap((x) => Object.keys(x.relayLagS)))];
    out[w.name] = {
      samples: s.length,
      engineDue: pct(s.map((x) => x.engineDue)),
      engineOldestS: pct(s.map((x) => x.engineOldestS)),
      dispatchDue: pct(s.map((x) => x.dispatchDue)),
      dispatchOldestS: pct(s.map((x) => x.dispatchOldestS)),
      relayLagS: Object.fromEntries(relays.map((r) => [r, pct(s.map((x) => x.relayLagS[r] ?? 0))])),
      commitsPerSecond: Math.round((last.commits - first.commits) / dt),
      walMbPerSecond: Math.round(((last.walBytes - first.walBytes) / dt / 1e6) * 10) / 10,
      activeSessions: pct(s.map((x) => x.activeSessions)),
      lockWaits: pct(s.map((x) => x.waiting)),
      locks: topLocks(s),
      postgresCpus: Math.round(((last.pgCpuS - first.pgCpuS) / dt) * 10) / 10,
      postgresCpuShare: Math.round(((last.pgCpuS - first.pgCpuS) / dt / config.pgCpus) * 100) / 100,
      machineBusyCpus: Math.round((((last.machineCpuS - first.machineCpuS) - (last.machineIdleS - first.machineIdleS)) / dt) * 10) / 10,
    };
  }
  return out;
}

describe('the whole platform under a realistic traffic mix', () => {
  beforeAll(async () => {
    requireTestMachine();
    mkdirSync(config.out, { recursive: true });
    say(`out ${config.out}; config ${JSON.stringify({ ...config, out: undefined })}`);
    server = await startServer({ scale: config.engineScale, runners: 0, pgCpus: config.pgCpus, pgMemoryGb: config.pgMemoryGb, out: config.out });
    const target = platformTarget(server);
    const t0 = Date.now();
    await buildSeededDatabase(target, server.admin);
    say(`seeded database ${target.name} in ${Math.round((Date.now() - t0) / 1000)} s`);
    await query(target.admin, 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    if (config.engineScale > 0) {
      const enginePlan = await seedEngine(onPlatform(server, target), { scale: config.engineScale, runners: 0, pgCpus: config.pgCpus, pgMemoryGb: config.pgMemoryGb, out: config.out }, say);
      results['engineSeed'] = { ...enginePlan, subs: enginePlan.subs.length };
    }
    h = await bootRecords({ database: target, pools: SERVER_POOLS, wallet: { limits: { topUpDaily: 1_000_000_000_000_000n } } });
    if (process.env['PLATFORM_NEW_ACCOUNT'] !== '1') await h.pools.admin.query(`UPDATE accounts SET created_at = now() - interval '90 days' WHERE id = $1`, [h.world.account('Harbor').id]);
    const perDay = Number(process.env['PLATFORM_TEXT_PER_DAY'] ?? 0);
    if (perDay > 0) {
      await h.pools.admin.query(
        `INSERT INTO conversations_text_ramps (account_id, per_day, note) VALUES ($1, ARRAY[$2::int], 'load run') ON CONFLICT (account_id) DO UPDATE SET per_day = EXCLUDED.per_day`,
        [h.world.account('Harbor').id, perDay],
      );
    }
    await readyToText(h, 100_000_000_000);
    await readyToText(h, 0, { subAccount: 'Birch', admin: 'Birch Admin', number: BIRCH_NUMBER, legalName: 'Birch LLC', topUp: false });
    const acmeSeeded = await seedAcme(h, { contacts: config.bigContacts, companies: Math.max(1, Math.round(config.bigContacts / 100)), linked: Math.round(config.bigContacts / 10), valued: Math.round(config.bigContacts / 5) });
    say(`seeded Acme with ${config.bigContacts} Contacts in ${acmeSeeded.seconds} s`);
    const acmeWorld = h.world.subAccount('Acme');
    const acme: PlanSub = {
      id: acmeWorld.id,
      name: 'Acme',
      accountId: acmeWorld.accountId,
      brandId: acmeWorld.brandId,
      users: [ADMIN, 'Sam'],
      contacts: config.bigContacts,
      idScheme: 'acme',
      index: 0,
      workflowId: null,
      textable: { number: ACME_MAIN },
      conversations: 0,
      pipeline: null,
      opportunities: 0,
    };
    await seedAcmeExtras(h, acme);
    say(`Acme: ${acme.conversations} conversations, ${acme.opportunities} Opportunities`);
    const birchWorld = h.world.subAccount('Birch');
    const birch: PlanSub = {
      id: birchWorld.id,
      name: 'Birch',
      accountId: birchWorld.accountId,
      brandId: birchWorld.brandId,
      users: ['Birch Admin'],
      contacts: config.contactsPerSub,
      idScheme: 'indexed',
      index: config.subAccounts + 1,
      workflowId: null,
      textable: { number: BIRCH_NUMBER },
      conversations: 0,
      pipeline: null,
      opportunities: 0,
    };
    await seedContacts(h, [birch], config.contactsPerSub, say);
    const subs = [acme, ...(await seedSubAccounts(h, config.subAccounts, config.contactsPerSub, say)), birch];
    const promotionId = await publishWorkflows(h, subs, acme, (s) => s.name === 'Birch', say);
    const size = await dbSize(target.admin);
    results['seed'] = { subAccounts: subs.length, contacts: config.bigContacts + config.subAccounts * config.contactsPerSub, database: size };
    save();

    const plan: Plan = { target, out: config.out, subs, phases: config.phases, promotionId, startAt: 0, inFlight: config.inFlight };
    const planFile = writePlan(plan);
    for (let i = 1; i <= config.workers; i++) workers.push(supervise(`worker${i}`, path.join(HERE, 'platform-worker.ts'), [planFile, `worker${i}`], {}, config.out));
    for (let i = 1; i <= config.apiProcesses; i++) apis.push(startApi(planFile, `api${i}`, 1 / config.apiProcesses));
    const ready = () => readdirSync(config.out).filter((f) => f.startsWith('ready-')).length;
    for (let waited = 0; ready() < config.apiProcesses; waited += 1000) {
      if (waited > 10 * MIN) throw new Error(`only ${ready()} of ${config.apiProcesses} API processes became ready in 10 minutes; see api*.log`);
      if (apis.some((a) => a.exitCode !== null)) throw new Error('an API process exited before it was ready; see api*.log');
      await sleep(1000);
    }
    const catchUp = Date.now();
    {
      const pool = new pg.Pool({ connectionString: target.admin, max: 1 });
      for (let waited = 0; waited < 15 * MIN; waited += 2_000) {
        const s = await sample(pool, () => cpuSeconds(server as Server)).catch(() => null);
        if (s && Object.values(s.relayLagS).every((v) => v < 2) && s.engineDue < 50) break;
        await sleep(2_000);
      }
      await pool.end();
    }
    const caughtUpS = Math.round((Date.now() - catchUp) / 1000);
    results['relayCatchUpSeconds'] = caughtUpS;
    say(`relays caught up on the setup's backlog in ${caughtUpS} s`);
    await query(target.admin, 'SELECT pg_stat_statements_reset()');
    plan.startAt = Date.now() + 5_000;
    writeFileSync(path.join(config.out, 'go.json'), JSON.stringify({ startAt: plan.startAt }));
    writePlan(plan);
    const windows = phaseWindows(plan);
    say(`go at ${new Date(plan.startAt).toISOString()}: ${JSON.stringify(windows.map((w) => ({ ...w, from: new Date(w.from).toISOString() })))}`);

    const admin = new pg.Pool({ connectionString: target.admin, max: 2 });
    const samples: Sample[] = [];
    const exited = () => apis.every((a) => a.exitCode !== null);
    const broadcasts = config.phases.map((p, i) => ({ at: windows[i]?.from ?? 0, n: p.broadcast, done: p.broadcast <= 0 }));
    const cpu = () => cpuSeconds(server as Server);
    const inbound = inboundStream(h, plan, windows);
    const db = onPlatform(server, target);
    const statementsAt: Record<string, unknown> = {};
    results['statementsAt'] = statementsAt;
    let lastSay = 0;
    while (!exited()) {
      try {
        samples.push(await sample(admin, cpu));
      } catch (error) {
        say(`sample failed: ${(error as Error).message}`);
      }
      for (const w of windows) {
        if (statementsAt[w.name] === undefined && Date.now() >= w.to) {
          statementsAt[w.name] = { at: Date.now(), totals: await statementTotals(target.admin), top: await topStatements(db).catch(failed) };
          save();
        }
      }
      const last = samples[samples.length - 1];
      if (last && last.t - lastSay > 30_000) {
        lastSay = last.t;
        say(`sample ${JSON.stringify(last)}`);
      }
      for (const b of broadcasts) {
        if (!b.done && Date.now() >= b.at) {
          b.done = true;
          const wf = promotionId;
          const harness = h;
          const t1 = Date.now();
          void lanes(Math.ceil(b.n / 50), 4, async (k) => {
            const ids = Array.from({ length: Math.min(50, b.n - k * 50) }, (_, j) => `00000000-0000-7000-8000-${(k * 50 + j + 1).toString(16).padStart(12, '0')}`);
            await rest(harness, ADMIN, 'Acme').call('workflows.enrol', { workflowId: wf, recordIds: ids });
          }).then(() => {
            results[`broadcast.${b.at}`] = { contacts: b.n, ms: Date.now() - t1 };
            say(`broadcast of ${b.n} enrolled in ${Date.now() - t1} ms`);
          });
        }
      }
      await sleep(2_000);
    }
    await inbound;
    const loadEnd = Date.now();
    for (let waited = 0; waited < 5 * MIN; waited += 5_000) {
      const s = await sample(admin, cpu).catch(() => null);
      if (s) samples.push(s);
      if (s && s.engineDue === 0 && s.dispatchDue === 0) break;
      await sleep(5_000);
    }
    results['drainSeconds'] = Math.round((Date.now() - loadEnd) / 1000);
    await admin.end();
    writeFileSync(path.join(config.out, 'samples.json'), JSON.stringify(samples));

    const reports = readdirSync(config.out)
      .filter((f) => f.startsWith('api-') && f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(path.join(config.out, f), 'utf8')) as ApiReport);
    summary = summarise(reports);
    results['ops'] = summary;
    lag = lagSummary(samples, windows);
    results['lag'] = lag;
    const engine: Record<string, unknown> = {};
    for (const w of windows) {
      engine[w.name] = {
        actionsPerSecond: await actionRate(db, w.from, w.to),
        startDelaysS: await startDelays(db, w.from, w.to + 10 * MIN, 'h.due_at >= to_timestamp($3) AND h.due_at < to_timestamp($4)', [w.from / 1000, w.to / 1000]),
        othersStartDelaysS: await startDelays(db, w.from, w.to + 10 * MIN, 'h.due_at >= to_timestamp($3) AND h.due_at < to_timestamp($4) AND h.sub_account_id <> $5', [w.from / 1000, w.to / 1000, acme.id]),
      };
    }
    results['engine'] = engine;
    results['statements'] = await topStatements(db).catch(failed);
    results['statementTotals'] = await statementTotals(target.admin);
    results['statementsByPlan'] = await query(
      target.admin,
      `SELECT round(total_plan_time)::bigint AS plan_ms, plans, round((total_plan_time / greatest(plans, 1))::numeric, 3) AS plan_ms_per_plan,
              round(total_exec_time)::bigint AS ms, calls, left(regexp_replace(query, '\\s+', ' ', 'g'), 200) AS query
         FROM pg_stat_statements ORDER BY total_plan_time DESC LIMIT 20`,
    ).catch(failed);
    save();
    await Promise.all(workers.map((w) => w.stop()));
    results['perCall'] = await probeStatements(h, acme, target.admin).catch(failed);
    results['finalDatabase'] = await dbSize(target.admin);
    save();
    for (const [phase, ops] of Object.entries(summary)) {
      for (const [opName, o] of Object.entries(ops)) say(`SCALE ${phase} ${opName} (${o.kind}): n ${o.ok}, p50 ${o.p50} ms, p95 ${o.p95} ms, p99 ${o.p99} ms, max ${o.max} ms, errors ${JSON.stringify(o.errors)}`);
    }
    say(`SCALE lag ${JSON.stringify(lag)}`);
    say(`SCALE engine ${JSON.stringify(engine, (k, v: unknown) => (k === 'series' ? undefined : v))}`);
  }, 6 * 60 * MIN);

  afterAll(async () => {
    for (const a of apis) if (a.exitCode === null) a.kill('SIGTERM');
    await Promise.all(workers.map((w) => w.stop()));
    await h?.close().catch(() => undefined);
    if (server && process.env['PLATFORM_KEEP'] !== '1') stopServer(server);
  }, 10 * MIN);

  const phases = () => Object.keys(summary).filter((p) => p !== 'warm');

  it('every read answers within 300 ms at p95 (counts within 1.5 s), in every phase', () => {
    const misses = phases().flatMap((p) =>
      Object.entries(summary[p] ?? {})
        .filter(([, o]) => ((o.kind === 'read' || o.kind === 'sync') && o.p95 > BUDGETS.readP95Ms) || (o.kind === 'count' && o.p95 > BUDGETS.countP95Ms))
        .map(([opName, o]) => `${p} ${opName}: p95 ${o.p95} ms (p50 ${o.p50}, p99 ${o.p99}, n ${o.ok})`),
    );
    expect(misses).toEqual([]);
  });

  it('every write answers within 300 ms at p95, in every phase', () => {
    const misses = phases().flatMap((p) =>
      Object.entries(summary[p] ?? {})
        .filter(([, o]) => (o.kind === 'write' || o.kind === 'webhook') && o.p95 > BUDGETS.writeP95Ms)
        .map(([opName, o]) => `${p} ${opName}: p95 ${o.p95} ms (p50 ${o.p50}, p99 ${o.p99}, n ${o.ok})`),
    );
    expect(misses).toEqual([]);
  });

  it('fewer than 0.1% of calls fail, for every operation in every phase', () => {
    const misses = phases().flatMap((p) =>
      Object.entries(summary[p] ?? {})
        .filter(([, o]) => o.errorRate > BUDGETS.errorRate)
        .map(([opName, o]) => `${p} ${opName}: ${o.errorRate * 100}% failed ${JSON.stringify(o.errors)}`),
    );
    expect(misses).toEqual([]);
  });

  it("workflow steps start within a second of coming due at p95 and within a minute at most, other Sub-accounts' too during the broadcast", () => {
    const engine = results['engine'] as Record<string, { startDelaysS: { p95: number; max: number; steps: number }; othersStartDelaysS: { p95: number; max: number } }>;
    const misses = phases().flatMap((p) => {
      const e = engine[p];
      if (!e) return [`${p}: no engine figures`];
      return [
        ...(e.startDelaysS.p95 > BUDGETS.engineStartP95S || e.startDelaysS.max > BUDGETS.engineStartMaxS ? [`${p} all: ${JSON.stringify(e.startDelaysS)}`] : []),
        ...(e.othersStartDelaysS.p95 > BUDGETS.engineStartP95S || e.othersStartDelaysS.max > BUDGETS.engineStartMaxS ? [`${p} others: ${JSON.stringify(e.othersStartDelaysS)}`] : []),
      ];
    });
    expect(misses).toEqual([]);
  });

  it('the outbox relays and the dispatcher keep their lag within a second at p95', () => {
    const misses = phases().flatMap((p) => {
      const l = lag[p] as { relayLagS: Record<string, { p95: number }>; dispatchOldestS: { p95: number; max: number } } | undefined;
      if (!l) return [`${p}: no samples`];
      return [
        ...Object.entries(l.relayLagS).filter(([, v]) => v.p95 > BUDGETS.relayLagP95S).map(([r, v]) => `${p} relay ${r}: p95 ${v.p95} s`),
        ...(l.dispatchOldestS.p95 > BUDGETS.dispatchLagP95S ? [`${p} dispatch: oldest due text p95 ${l.dispatchOldestS.p95} s, max ${l.dispatchOldestS.max} s`] : []),
      ];
    });
    expect(misses).toEqual([]);
  });

  it('the database stays under the 60% CPU that adds a shard', () => {
    const misses = phases().flatMap((p) => {
      const l = lag[p] as { postgresCpuShare: number; postgresCpus: number } | undefined;
      return l && l.postgresCpuShare > BUDGETS.databaseCpuShare ? [`${p}: Postgres used ${l.postgresCpus} of ${config.pgCpus} CPUs`] : [];
    });
    expect(misses).toEqual([]);
  });

  it('wrote its results', () => {
    expect(existsSync(path.join(config.out, 'results.json'))).toBe(true);
  });
});
