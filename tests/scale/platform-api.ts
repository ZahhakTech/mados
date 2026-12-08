// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Driver, Outcome } from '../src/index.ts';
import { OWNER, bootRecords } from '../test/attack-records.ts';
import { SERVER_POOLS, contactOf, readPlan, type ApiReport, type PlanSub } from './platform.ts';
import { seededIds } from './seed.ts';

const plan = readPlan(process.argv[2] ?? 'plan.json');
const name = process.argv[3] ?? `api${process.pid}`;
const share = Number(process.argv[4] ?? 1);
const log = (entry: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ t: Date.now(), api: name, ...entry })}\n`);

const h = await bootRecords({ database: plan.target, pools: SERVER_POOLS });
for (const sub of plan.subs) {
  if (!h.world.subAccounts.some((s) => s.id === sub.id)) h.world.subAccounts.push({ id: sub.id, name: sub.name, accountId: sub.accountId, brandId: sub.brandId });
}

const drivers = new Map<string, Driver>();
function driver(user: string, sub: string | null): Driver {
  const key = `${user}|${sub ?? ''}`;
  let d = drivers.get(key);
  if (!d) {
    d = h.as(user, { subAccount: sub }).driver('rest');
    drivers.set(key, d);
  }
  return d;
}

function skewed<T>(items: readonly T[]): () => T {
  const cumulative: number[] = [];
  let sum = 0;
  for (let i = 0; i < items.length; i++) cumulative.push((sum += 1 / (i + 1)));
  return () => {
    const r = Math.random() * sum;
    let lo = 0;
    let hi = cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((cumulative[mid] ?? 0) < r) lo = mid + 1;
      else hi = mid;
    }
    const item = items[lo];
    if (item === undefined) throw new Error('no item');
    return item;
  };
}

const pickSub = skewed(plan.subs);
const withWorkflow = plan.subs.filter((s) => s.workflowId !== null);
const pickWorkflowSub = skewed(withWorkflow.length ? withWorkflow : plan.subs);
const big = plan.subs.find((s) => s.conversations > 0) ?? plan.subs[0];
if (!big) throw new Error('the plan has no Sub-account');
const rnd = (n: number) => 1 + Math.floor(Math.random() * Math.max(1, n));
const userIn = (sub: PlanSub) => sub.users[Math.floor(Math.random() * sub.users.length)] ?? OWNER;
const contactIn = (sub: PlanSub) => contactOf(sub, rnd(sub.contacts));
const conversation = seededIds('conversation');
const textable = plan.subs.filter((s) => s.textable !== null && s.contacts > 0);
let made = 0;
const area = 600 + (Number(/\d+/.exec(name)?.[0] ?? process.pid) % 100);
const fresh = () => `${name}-${process.pid}-${++made}`;

type Op = (sub: PlanSub) => Promise<Outcome>;
const call = (sub: PlanSub, tool: string, input: unknown, user = userIn(sub)): Promise<Outcome> => driver(user, sub.name).call(tool, input);
const passed: Outcome = { ok: true, data: null, operation: null };
const firstFailure = (outcomes: Outcome[]): Outcome => outcomes.find((o) => !o.ok) ?? outcomes[0] ?? passed;

const MIX: [string, number, Op][] = [
  ['contacts.list page', 12, (s) => call(s, 'contacts.list', { limit: 50, count: false })],
  ['contacts.list with count', 3, (s) => call(s, 'contacts.list', { limit: 50 })],
  ['contacts.list contains', 3, (s) => call(s, 'contacts.list', { filter: { all: [{ field: 'lastName', op: 'contains', value: 'owal' }] }, limit: 50, count: false })],
  ['contacts.list starts-with', 2, (s) => call(s, 'contacts.list', { filter: { field: 'email', op: 'starts_with', value: `p${rnd(s.contacts)}` }, limit: 50, count: false })],
  ['contacts.get', 15, (s) => call(s, 'contacts.get', { id: contactIn(s) })],
  ['records.timeline.list', 6, (s) => call(s, 'records.timeline.list', { recordId: contactIn(s) })],
  ['conversations.list', 9, (s) => call(s, 'conversations.list', { limit: 50 })],
  ['conversations.messages.list', 7, () => call(big, 'conversations.messages.list', { conversationId: conversation.id(rnd(big.conversations)) })],
  ['opportunities.list board', 4, (s) => {
    const p = s.pipeline ?? big.pipeline;
    return p ? call(s.pipeline ? s : big, 'opportunities.list', { pipelineId: p.id, limit: 50 }) : call(s, 'opportunities.list', { limit: 50 });
  }],
  ['tasks.list', 3, (s) => call(s, 'tasks.list', {})],
  ['calendars.bookings.list', 3, (s) => call(s, 'calendars.bookings.list', { filter: 'upcoming' })],
  ['search.query', 3, (s) => call(s, 'search.query', { q: `p${rnd(s.contacts)}` })],
  ['notifications.list', 2, (s) => call(s, 'notifications.list', {})],
  ['workflows.list', 1, (s) => call(s, 'workflows.list', {})],
  ['account.home.get', 1, () => driver(OWNER, null).call('account.home.get', {})],
  ['app sync working set', 3, async (s) =>
    firstFailure(
      await Promise.all([
        call(s, 'calendars.bookings.list', { filter: 'upcoming' }),
        call(s, 'contacts.list', { limit: 100, count: false }),
        call(s, 'conversations.list', { limit: 20 }),
        call(s, 'tasks.list', {}),
      ]),
    )],
  ['contacts.create', 3, (s) => {
    const k = fresh();
    return call(s, 'contacts.create', { firstName: 'Load', lastName: k, email: `${k}@load.example`, phone: `+1${area}${String(made % 10_000_000).padStart(7, '0')}` });
  }],
  ['contacts.update', 3, (s) => call(s, 'contacts.update', { id: contactIn(s), lastName: `Updated ${fresh()}` })],
  ['records.tags.add', 4, (s) => call(s, 'records.tags.add', { recordId: contactIn(s), tags: [`vip-${rnd(20)}`] })],
  ['records.notes.create', 4, (s) => call(s, 'records.notes.create', { recordIds: [contactIn(s)], body: `Called back ${fresh()}` })],
  ['conversations.send sms', 3, () => {
    const t = textable[Math.floor(Math.random() * textable.length)] ?? big;
    return call(t, 'conversations.send', { contactId: contactIn(t), channel: 'sms', body: `On my way ${fresh()}` });
  }],
  ['opportunities.move', 2, (s) => {
    const t = s.pipeline ? s : big;
    const p = t.pipeline;
    if (!p) return call(s, 'opportunities.list', { limit: 1 });
    return call(t, 'opportunities.move', { id: seededIds('opportunity').id(rnd(t.opportunities)), pipelineId: p.id, stageId: p.stageIds[rnd(p.stageIds.length) - 1] });
  }],
  ['tasks.create', 2, (s) => call(s, 'tasks.create', { title: `Follow up ${fresh()}` })],
  ['conversations.mark-read', 2, () => call(big, 'conversations.mark-read', { ids: [conversation.id(rnd(big.conversations))] })],
];
const totalWeight = MIX.reduce((a, [, w]) => a + w, 0);
function pickOp(): [string, Op] {
  let r = Math.random() * totalWeight;
  for (const [opName, w, op] of MIX) {
    if ((r -= w) <= 0) return [opName, op];
  }
  const last = MIX[MIX.length - 1];
  if (!last) throw new Error('no operation');
  return [last[0], last[2]];
}

const leadTag: Op = (s) => call(s, 'records.tags.add', { recordId: contactIn(s), tags: ['lead'] });

const report: ApiReport = { process: name, phases: {} };
writeFileSync(path.join(plan.out, `ready-${name}`), String(Date.now()));
log({ ev: 'ready', subs: plan.subs.length, share });
const goFile = path.join(plan.out, 'go.json');
while (!existsSync(goFile)) await sleep(200);
const { startAt } = JSON.parse(readFileSync(goFile, 'utf8')) as { startAt: number };
while (Date.now() < startAt) await sleep(Math.min(200, startAt - Date.now()));

let inFlight = 0;
let phaseStart = startAt;
for (const phase of plan.phases) {
  const stats: ApiReport['phases'][string] = { offered: 0, notSent: 0, lateStartsMs: [], ops: {} };
  report.phases[phase.name] = stats;
  const record = (opName: string, ms: number, outcome: Outcome | Error) => {
    const op = (stats.ops[opName] ??= { ms: [], errors: {} });
    if (outcome instanceof Error) op.errors[`thrown: ${outcome.message.slice(0, 80)}`] = (op.errors[`thrown: ${outcome.message.slice(0, 80)}`] ?? 0) + 1;
    else if (!outcome.ok) {
      const code = `${outcome.status} ${outcome.error.code}`;
      op.errors[code] = (op.errors[code] ?? 0) + 1;
    } else op.ms.push(Math.round(ms * 10) / 10);
  };
  const launch = (opName: string, run: () => Promise<Outcome>, due: number) => {
    stats.offered++;
    if (inFlight >= plan.inFlight) {
      stats.notSent++;
      return;
    }
    if (stats.offered % 20 === 0) stats.lateStartsMs.push(Math.round(performance.now() + performance.timeOrigin - due));
    inFlight++;
    const t0 = performance.now();
    run().then(
      (outcome) => record(opName, performance.now() - t0, outcome),
      (error: unknown) => record(opName, performance.now() - t0, error instanceof Error ? error : new Error(String(error))),
    ).finally(() => inFlight--);
  };
  const end = phaseStart + phase.seconds * 1000;
  const streams = [
    { rate: phase.apiRate * share, next: phaseStart, fire: (due: number) => { const [opName, op] = pickOp(); launch(opName, () => op(pickSub()), due); } },
    { rate: phase.tagRate * share, next: phaseStart, fire: (due: number) => launch('records.tags.add lead', () => leadTag(pickWorkflowSub()), due) },
  ];
  for (const st of streams) st.next = phaseStart + (st.rate > 0 ? (-Math.log(1 - Math.random()) / st.rate) * 1000 : Infinity);
  let lastLog = Date.now();
  while (Date.now() < end) {
    const now = Date.now();
    for (const st of streams) {
      while (st.next <= now && st.next < end) {
        st.fire(st.next);
        st.next += (-Math.log(1 - Math.random()) / st.rate) * 1000;
      }
    }
    if (now - lastLog >= 10_000) {
      lastLog = now;
      const okCount = Object.values(stats.ops).reduce((a, o) => a + o.ms.length, 0);
      const errCount = Object.values(stats.ops).reduce((a, o) => a + Object.values(o.errors).reduce((x, y) => x + y, 0), 0);
      log({ ev: 'progress', phase: phase.name, offered: stats.offered, ok: okCount, errors: errCount, notSent: stats.notSent, inFlight, rssMb: Math.round(process.memoryUsage().rss / 1e6) });
    }
    await sleep(5);
  }
  phaseStart = end;
}
for (let waited = 0; inFlight > 0 && waited < 120_000; waited += 200) await sleep(200);
writeFileSync(path.join(plan.out, `api-${name}.json`), JSON.stringify(report));
log({ ev: 'done', inFlight, unexpected: h.unexpectedErrors.length, sample: h.unexpectedErrors.slice(0, 5).map((e) => `${e.tool}: ${String((e.error as Error)?.message ?? e.error).slice(0, 300)}`) });
await h.close().catch(() => undefined);
process.exit(0);
