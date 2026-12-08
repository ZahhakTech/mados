// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';
const OWNER = 'Owner of Harbor';
const UNIT = 1_000_000;
const PERIOD = { from: '2025-02-01T00:00:00.000Z', to: '2025-03-01T00:00:00.000Z' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code}: ${o.error.message}`);
const rest = (who: string, place: string | null = 'Acme'): Driver => h.as(who, { subAccount: place }).driver('rest');
function ok<T>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
}

interface Money {
  amountMicros: number;
  currency: string;
}
interface FigureOut {
  value: number | null;
  byCurrency: Money[];
}
interface ResultOut {
  metric: string;
  total: FigureOut;
  previous: { total: FigureOut } | null;
  rows: (FigureOut & { key: Record<string, string | null> })[];
  series: (FigureOut & { date: string })[];
}
interface WidgetOut {
  id: string;
  type: string;
  metric?: string | null;
  title?: string | null;
  breakdowns?: string[];
}
interface DashboardOut {
  dashboard: { id: string; widgets: WidgetOut[] };
  figures: { widgetId: string; state: string; problem: string | null; result: ResultOut | null }[];
}

const amount = (f: FigureOut): number => f.value ?? f.byCurrency.reduce((sum, m) => sum + m.amountMicros, 0);

function wonFigures(out: DashboardOut): { type: string; title: string; state: string; total: number | null; previous: number | null; rows: Record<string, number>; days: number }[] {
  return out.dashboard.widgets
    .filter((w) => w.metric === 'opportunities.won-revenue')
    .map((w) => {
      const f = out.figures.find((x) => x.widgetId === w.id);
      const r = f?.result ?? null;
      const breakdown = w.breakdowns?.[0];
      return {
        type: w.type,
        title: w.title ?? '',
        state: f?.state ?? 'none',
        total: r ? amount(r.total) : null,
        previous: r?.previous ? amount(r.previous.total) : null,
        rows: breakdown === undefined || !r ? {} : Object.fromEntries(r.rows.map((row) => [row.key[breakdown] ?? '(none)', amount(row)])),
        days: r ? r.series.reduce((sum, d) => sum + amount(d), 0) : 0,
      };
    });
}

const BY_SOURCE = { google: 4_200 * UNIT, referral: 2_300 * UNIT, facebook: 950 * UNIT, '(none)': 500 * UNIT };
const TOTAL = 7_950 * UNIT;
const JANUARY = 300 * UNIT;

let overview = '';
let opportunities = '';
let ours = '';
const kimId = () => h.world.user('Kim').id;

let made: Promise<void> | undefined;
const ready = (): Promise<void> => (made ??= makeAll());

async function makeAll(): Promise<void> {
  const admin = rest(ADMIN);
  const pipeline = ok<{ id: string; stages: { id: string }[] }>(await admin.call('pipelines.create', { name: 'Implant treatments', stages: [{ name: 'Consultation' }, { name: 'Treatment plan' }] }), 'the pipeline');
  const stageId = pipeline.stages[0]?.id ?? '';
  const patient = async (firstName: string, lastName: string, source: string | null, units: number, closedOn: string, kims = false) => {
    const email = `${firstName}.${lastName}@baysidedental.example`.toLowerCase().normalize('NFD').replace(/[^\x20-\x7e]/g, '');
    const contact = ok<{ id: string }>(
      await admin.call('contacts.create', { firstName, lastName, email, ...(source === null ? {} : { source }), ...(kims ? { ownerId: kimId() } : {}) }),
      `adding ${firstName}`,
    );
    const opp = ok<{ id: string; source?: string | null }>(
      await admin.call('opportunities.create', { name: `${firstName} ${lastName}: implants`, pipelineId: pipeline.id, stageId, contactId: contact.id, value: { amountMicros: units * UNIT }, ...(kims ? { ownerId: kimId() } : {}) }),
      `${firstName}'s Opportunity`,
    );
    if (opp.source !== null && opp.source !== undefined) throw new Error(`${firstName}'s Opportunity names its own source ${opp.source}`);
    ok(await admin.call('opportunities.status.set', { id: opp.id, status: 'won', closedOn }), `${firstName}'s Opportunity won on ${closedOn}`);
  };
  await patient('Marisol', 'Vega', 'google', 4_200, '2025-02-10', true);
  await patient('Tomás', 'Herrera', 'referral', 1_800, '2025-02-14');
  await patient('Ken', 'Watanabe', 'referral', 500, '2025-02-20');
  await patient('Aisha', 'Bello', 'facebook', 950, '2025-02-25', true);
  await patient('Hana', 'Sato', null, 500, '2025-02-05');
  await patient('Grace', 'Okafor', 'google', 300, '2025-01-28');

  const templates = ok<{ builtIns: { id: string; name: string; widgets: unknown[] }[] }>(await admin.call('dashboard-templates.list', {}), 'the ready-made dashboards');
  const make = async (name: string, widgets: unknown[]) => {
    const made = ok<{ id: string }>(await admin.call('dashboards.create', { name, widgets }), `making ${name}`);
    ok(await admin.call('dashboards.share', { id: made.id, wholeSubAccount: 'view' }), `sharing ${name} with Acme`);
    return made.id;
  };
  for (const t of templates.builtIns) {
    if (t.id === 'overview') overview = await make(`${t.name} (front desk)`, t.widgets);
    if (t.id === 'opportunities') opportunities = await make(`${t.name} (front desk)`, t.widgets);
  }
  ours = await make('Implant revenue', [
    { type: 'number', metric: 'opportunities.won-revenue', title: 'Won revenue', compare: true },
    { type: 'pie', metric: 'opportunities.won-revenue', title: 'Won revenue by source', breakdowns: ['source'] },
    { type: 'table', metric: 'opportunities.won-revenue', title: 'Won revenue by source, table', breakdowns: ['source'] },
    { type: 'line', metric: 'opportunities.won-revenue', title: 'Won revenue by day', compare: true },
  ]);
  for (let i = 0; i < 240; i++) {
    await h.engine?.settle();
    const out = await admin.call('dashboards.get', { id: ours, period: PERIOD, timeZone: 'UTC' });
    if (out.ok && wonFigures(out.data as DashboardOut)[0]?.total === TOTAL) break;
    await sleep(250);
  }
}

describe('dashboards.get: won revenue filled from each Contact, for the same dashboard and period', () => {
  it('guard: the ready-made Business overview and Opportunities dashboards were made from their templates, and ours', async () => {
    await ready();
    expect({ overview: overview !== '', opportunities: opportunities !== '', ours: ours !== '' }).toEqual({ overview: true, opportunities: true, ours: true });
  }, 5 * 60_000);

  it("Acme's Admin: our dashboard answers won revenue 7,950 in February against 300 in January, by source google 4,200, referral 2,300, facebook 950 and none 500, its days adding up to the same", async () => {
    await ready();
    const out = ok<DashboardOut>(await rest(ADMIN).call('dashboards.get', { id: ours, period: PERIOD, timeZone: 'UTC' }), 'our dashboard');
    expect(wonFigures(out)).toEqual([
      { type: 'number', title: 'Won revenue', state: 'ok', total: TOTAL, previous: JANUARY, rows: {}, days: TOTAL },
      { type: 'pie', title: 'Won revenue by source', state: 'ok', total: TOTAL, previous: null, rows: BY_SOURCE, days: 0 },
      { type: 'table', title: 'Won revenue by source, table', state: 'ok', total: TOTAL, previous: null, rows: BY_SOURCE, days: 0 },
      { type: 'line', title: 'Won revenue by day', state: 'ok', total: TOTAL, previous: JANUARY, rows: {}, days: TOTAL },
    ]);
  }, 5 * 60_000);

  it("Acme's Admin: the ready-made Business overview's won revenue tile and line, and the Opportunities dashboard's won revenue by source, answer the same figures", async () => {
    await ready();
    const admin = rest(ADMIN);
    const business = wonFigures(ok<DashboardOut>(await admin.call('dashboards.get', { id: overview, period: PERIOD, timeZone: 'UTC' }), 'Business overview'));
    expect(business.map((f) => ({ type: f.type, state: f.state, total: f.total, previous: f.previous, days: f.days }))).toEqual([
      { type: 'number', state: 'ok', total: TOTAL, previous: JANUARY, days: TOTAL },
      { type: 'line', state: 'ok', total: TOTAL, previous: JANUARY, days: TOTAL },
    ]);
    const sales = wonFigures(ok<DashboardOut>(await admin.call('dashboards.get', { id: opportunities, period: PERIOD, timeZone: 'UTC' }), 'Opportunities'));
    const bySource = sales.find((f) => f.type === 'pie');
    expect(bySource, 'the Opportunities dashboard has its won revenue by source').toBeDefined();
    expect({ state: bySource?.state, total: bySource?.total, rows: bySource?.rows }).toEqual({ state: 'ok', total: TOTAL, rows: BY_SOURCE });
    for (const f of sales) expect({ title: f.title, state: f.state, total: f.total }, `${f.title}`).toEqual({ title: f.title, state: 'ok', total: TOTAL });
  }, 5 * 60_000);

  it('metrics.query by the first and by the latest source (no touch since, so the same) answers what the dashboard shows', async () => {
    await ready();
    for (const model of ['first', 'latest'] as const) {
      const r = ok<ResultOut>(await rest(ADMIN).call('metrics.query', { metric: 'opportunities.won-revenue', period: PERIOD, timeZone: 'UTC', breakdowns: ['source'], model }), `won revenue by ${model} source`);
      expect({ total: amount(r.total), rows: Object.fromEntries(r.rows.map((row) => [row.key['source'] ?? '(none)', amount(row)])) }, `by ${model} source`).toEqual({ total: TOTAL, rows: BY_SOURCE });
    }
  }, 5 * 60_000);

  it("Kim on an \"assigned to me only\" Role sees only her two patients' won revenue, by their sources; Sam on a Role hiding the Contact's source sees every figure, none of it by source", async () => {
    await ready();
    const owner = rest(OWNER, null);
    const rights = { contacts: ['view'], opportunities: ['view'], reporting: ['view'] };
    const assigned = ok<{ id: string }>(await owner.call('roles.create', { name: 'Treatment coordinator', rights, onlyAssigned: true }), 'the assigned-only Role');
    const noSource = ok<{ id: string }>(await owner.call('roles.create', { name: 'Billing clerk', rights, hiddenFields: ['source'] }), 'the Role hiding source');
    ok(await owner.call('users.role.set', { userId: kimId(), role: { roleId: assigned.id } }), 'Kim on it');
    ok(await owner.call('users.role.set', { userId: h.world.user('Sam').id, role: { roleId: noSource.id } }), 'Sam on the other');
    try {
      const kim = wonFigures(ok<DashboardOut>(await rest('Kim').call('dashboards.get', { id: ours, period: PERIOD, timeZone: 'UTC' }), "Kim's view"));
      expect(kim.map((f) => ({ type: f.type, state: f.state, total: f.total, rows: f.rows }))).toEqual([
        { type: 'number', state: 'ok', total: 5_150 * UNIT, rows: {} },
        { type: 'pie', state: 'ok', total: 5_150 * UNIT, rows: { google: 4_200 * UNIT, facebook: 950 * UNIT } },
        { type: 'table', state: 'ok', total: 5_150 * UNIT, rows: { google: 4_200 * UNIT, facebook: 950 * UNIT } },
        { type: 'line', state: 'ok', total: 5_150 * UNIT, rows: {} },
      ]);
      const sam = wonFigures(ok<DashboardOut>(await rest('Sam').call('dashboards.get', { id: ours, period: PERIOD, timeZone: 'UTC' }), "Sam's view"));
      expect(sam.map((f) => ({ type: f.type, state: f.state, total: f.total, rows: f.rows }))).toEqual([
        { type: 'number', state: 'ok', total: TOTAL, rows: {} },
        { type: 'pie', state: 'ok', total: TOTAL, rows: { '(none)': TOTAL } },
        { type: 'table', state: 'ok', total: TOTAL, rows: { '(none)': TOTAL } },
        { type: 'line', state: 'ok', total: TOTAL, rows: {} },
      ]);
    } finally {
      await owner.call('users.role.set', { userId: kimId(), role: { builtIn: 'user' } });
      await owner.call('users.role.set', { userId: h.world.user('Sam').id, role: { builtIn: 'user' } });
    }
  }, 5 * 60_000);
});
