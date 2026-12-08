// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';

const ADMIN = 'Acme Admin';
const WAIT = 30_000;
const LIVE = ['upcoming-bookings', 'unread-conversations', 'my-tasks'] as const;
const SURFACES = ['rest', 'mcp', 'cli'] as const;
const READ_ERROR = (JSON.parse(readFileSync(path.join(workspaceRoot(), 'apps', 'web', 'src', 'locales', 'en', 'money.json'), 'utf8')) as Record<string, string>)['money.readError'] ?? 'money.readError';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const as = (surface: (typeof SURFACES)[number], who = ADMIN): Driver => (surface === 'mcp' ? h.assistant(who, { subAccount: 'Acme' }) : h.as(who, { subAccount: 'Acme' })).driver(surface);
const rest = (who = ADMIN): Driver => as('rest', who);
const said = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : JSON.stringify(outcome.error));
const unique = (name: string): string => `${name} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

interface Layout {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Widget {
  id: string;
  type: string;
  title: string | null;
  metric: string | null;
  period: unknown;
  layout: Layout;
}
interface Figure {
  widgetId: string;
  state: string;
  problem: string | null;
}
interface Dashboard {
  id: string;
  name: string;
  version: number;
  widgets: Widget[];
  createdAt: string;
}
interface Opened {
  dashboard: Dashboard;
  figures: Figure[];
}
interface Section {
  kind: string;
  title: string | null;
  widget: { type: string; metric: string | null; period: unknown } | null;
}

const FRONT_DESK = [
  { type: 'heading', title: 'Bayside Dental front desk' },
  { type: 'number', title: 'New patients', metric: 'contacts.new', period: { preset: 'this-month' }, compare: true },
  { type: 'upcoming-bookings', title: 'Next appointments' },
  { type: 'line', title: 'New patients by day', metric: 'contacts.new' },
  { type: 'unread-conversations', title: 'Unread messages' },
  { type: 'text', title: 'Note', text: 'Call back every missed recall before noon.' },
  { type: 'my-tasks', title: 'My open tasks' },
];

const KEPT = [
  { kind: 'heading', title: 'Bayside Dental front desk', type: null },
  { kind: 'figure', title: 'New patients', type: 'number' },
  { kind: 'figure', title: 'New patients by day', type: 'line' },
  { kind: 'text', title: 'Note', type: null },
];

async function frontDesk(name = unique('Front desk')): Promise<Dashboard> {
  const made = ok<Dashboard>(await rest().call('dashboards.create', { name, widgets: FRONT_DESK }), 'the front desk dashboard');
  expect(made.widgets.map((w) => w.type), 'saved with every widget').toEqual(FRONT_DESK.map((w) => w.type));
  return made;
}

const liveIds = (d: Dashboard): string[] => d.widgets.filter((w) => (LIVE as readonly string[]).includes(w.type)).map((w) => w.id);
const figureIds = (d: Dashboard): string[] => d.widgets.filter((w) => w.metric !== null).map((w) => w.id);

function statesOf(opened: { widgets: Widget[]; figures: Figure[] }): string[] {
  return opened.widgets.map((w) => `${w.type}:${opened.figures.find((f) => f.widgetId === w.id)?.state ?? 'none'}`);
}
const EXPECTED_STATES = ['heading:static', 'number:ok', 'upcoming-bookings:static', 'line:ok', 'unread-conversations:static', 'text:static', 'my-tasks:static'];

async function writeRow(id: string, sql: string, params: unknown[] = []): Promise<void> {
  const done = await h.pools.admin.query(sql, [id, ...params]);
  expect(done.rowCount, `the seed reached the dashboard's row: ${sql}`).toBe(1);
}

async function storedPeriod(d: Dashboard, period: { from: string; to: string }): Promise<void> {
  const at = d.widgets.findIndex((w) => w.type === 'number');
  await writeRow(d.id, `UPDATE report_dashboards SET widgets = jsonb_set(widgets, $2::text[], $3::jsonb) WHERE id = $1`, [[String(at), 'period'], JSON.stringify(period)]);
}

function sectionsOf(sections: Section[]): { kind: string; title: string | null; type: string | null }[] {
  return sections.map((s) => ({ kind: s.kind, title: s.title, type: s.widget?.type ?? null }));
}

describe('a dashboard holding the live lists', () => {
  it('regression: dashboards.get, .list and .preview answer it over REST, MCP and the CLI, each live list static and each figure computed', async () => {
    const d = await frontDesk();
    const before = h.unexpectedErrors.length;
    const answers: Record<string, unknown> = {};
    for (const surface of SURFACES) {
      const driver = as(surface);
      const got = await driver.call('dashboards.get', { id: d.id, period: { preset: 'last-30-days' } });
      const listed = await driver.call('dashboards.list', {});
      const previewed = await driver.call('dashboards.preview', { widgets: FRONT_DESK, period: { preset: 'last-30-days' } });
      const opened = got.ok ? (got.data as Opened) : null;
      const drawn = previewed.ok ? (previewed.data as { widgets: Widget[]; figures: Figure[] }) : null;
      answers[surface] = {
        get: opened ? statesOf({ widgets: opened.dashboard.widgets, figures: opened.figures }) : said(got),
        list: listed.ok ? (listed.data as { dashboards: { id: string }[] }).dashboards.some((x) => x.id === d.id) : said(listed),
        preview: drawn ? statesOf(drawn) : said(previewed),
      };
    }
    const want = { get: EXPECTED_STATES, list: true, preview: EXPECTED_STATES };
    expect(answers).toEqual({ rest: want, mcp: want, cli: want });
    expect(h.unexpectedErrors.slice(before).map((e) => `${e.tool}: ${String(e.error)}`), 'nothing failed inside').toEqual([]);
  }, 5 * 60_000);

  it('regression: with no id, dashboards.get opens the default holding the live lists', async () => {
    const d = await frontDesk();
    ok(await rest().call('dashboards.default.set', { id: d.id, scope: 'me' }), 'the default');
    try {
      const got = ok<Opened>(await rest().call('dashboards.get', {}), 'the default opened');
      expect({ id: got.dashboard.id, states: statesOf({ widgets: got.dashboard.widgets, figures: got.figures }) }).toEqual({ id: d.id, states: EXPECTED_STATES });
    } finally {
      await rest().call('dashboards.default.set', { id: null, scope: 'me' });
    }
  }, 120_000);

  it('regression: a retitle, the grid\'s move and dashboards.widgets.update keep the live lists, by id and type', async () => {
    const d = await frontDesk();
    const live = liveIds(d);
    const kept = (x: Dashboard) => x.widgets.filter((w) => live.includes(w.id)).map((w) => `${w.id}:${w.type}`);
    const want = d.widgets.filter((w) => live.includes(w.id)).map((w) => `${w.id}:${w.type}`);

    const renamed = ok<Dashboard>(await rest().call('dashboards.update', { id: d.id, version: d.version, name: unique('Front desk, mornings') }), 'a retitle');
    const line = renamed.widgets.find((w) => w.type === 'line');
    if (!line) throw new Error('no line widget');
    const order = [line, ...renamed.widgets.filter((w) => w.id !== line.id)];
    let y = 0;
    const places = order.map((w) => {
      const place = { x: 0, y, w: w.layout.w, h: w.layout.h };
      y += w.layout.h;
      return { id: w.id, type: w.type, layout: place };
    });
    const moved = ok<Dashboard>(await rest().call('dashboards.update', { id: d.id, version: renamed.version, widgets: places }), 'the grid moves the line chart first');
    const number = moved.widgets.find((w) => w.type === 'number');
    if (!number) throw new Error('no number widget');
    const resized = ok<Dashboard>(
      await rest().call('dashboards.widgets.update', { dashboardId: d.id, widgetId: number.id, version: moved.version, layout: { ...number.layout, w: 6 }, moveTo: 6 }),
      'the number widget widened and moved last',
    );
    const reopened = ok<Opened>(await rest().call('dashboards.get', { id: d.id }), 'reopened');
    expect({
      renamed: kept(renamed),
      moved: kept(moved),
      movedFirst: moved.widgets[0]?.id,
      resized: kept(resized),
      resizedLast: resized.widgets.at(-1)?.id,
      reopened: kept(reopened.dashboard),
      reopenedStatic: reopened.figures.filter((f) => live.includes(f.widgetId)).map((f) => f.state),
    }).toEqual({ renamed: want, moved: want, movedFirst: line.id, resized: want, resizedLast: number.id, reopened: want, reopenedStatic: ['static', 'static', 'static'] });
  }, 120_000);
});

describe('dates kept before the 1900 to 2999 bound still read beside the live lists', () => {
  async function readsEverywhere(d: Dashboard): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const surface of SURFACES) {
      for (const [label, input] of [
        ['stored', { id: d.id }],
        ['web', { id: d.id, period: { preset: 'last-30-days' } }],
      ] as const) {
        const got = await as(surface).call('dashboards.get', input);
        out[`${surface} ${label}`] = got.ok ? (got.data as Opened).figures.filter((f) => liveIds(d).includes(f.widgetId)).map((f) => f.state) : got.error.code;
      }
      const listed = await as(surface).call('dashboards.list', {});
      out[`${surface} list`] = listed.ok ? 'ok' : listed.error.code;
    }
    return out;
  }
  const everywhere: Record<string, unknown> = Object.fromEntries(
    SURFACES.flatMap((s): [string, unknown][] => [[`${s} stored`, ['static', 'static', 'static']], [`${s} web`, ['static', 'static', 'static']], [`${s} list`, 'ok']]),
  );

  it('regression: a dashboard made in the year 202 opens, its createdAt as kept', async () => {
    const d = await frontDesk();
    await writeRow(d.id, `UPDATE report_dashboards SET created_at = '0202-11-23T10:00:00Z' WHERE id = $1`);
    const before = h.unexpectedErrors.length;
    const got = await rest().call('dashboards.get', { id: d.id });
    const answers = await readsEverywhere(d);
    expect({ createdAt: got.ok ? (got.data as Opened).dashboard.createdAt.slice(0, 10) : said(got), answers }).toEqual({ createdAt: '0202-11-23', answers: everywhere });
    expect(h.unexpectedErrors.slice(before).map((e) => `${e.tool}: ${String(e.error)}`), 'nothing failed inside').toEqual([]);
  }, 5 * 60_000);

  it('regression: a figure whose stored period is in 1850 opens, the period as kept', async () => {
    const d = await frontDesk();
    await storedPeriod(d, { from: '1850-03-01T00:00:00.000Z', to: '1850-03-31T00:00:00.000Z' });
    const before = h.unexpectedErrors.length;
    const got = await rest().call('dashboards.get', { id: d.id });
    const answers = await readsEverywhere(d);
    const opened = got.ok ? (got.data as Opened) : null;
    const number = opened?.dashboard.widgets.find((w) => w.type === 'number');
    expect({ period: number?.period ?? said(got), answers }).toEqual({ period: { from: '1850-03-01T00:00:00.000Z', to: '1850-03-31T00:00:00.000Z' }, answers: everywhere });
    expect(h.unexpectedErrors.slice(before).map((e) => `${e.tool}: ${String(e.error)}`), 'nothing failed inside').toEqual([]);
  }, 5 * 60_000);

  it('regression: a figure whose stored period is in the year 202 opens and never answers internal', async () => {
    const d = await frontDesk();
    await storedPeriod(d, { from: '0202-11-01T00:00:00.000Z', to: '0202-11-30T00:00:00.000Z' });
    const before = h.unexpectedErrors.length;
    const got = await rest().call('dashboards.get', { id: d.id });
    const answers = await readsEverywhere(d);
    const opened = got.ok ? (got.data as Opened) : null;
    const number = opened?.dashboard.widgets.find((w) => w.type === 'number');
    expect({ period: number?.period ?? said(got), answers }).toEqual({ period: { from: '0202-11-01T00:00:00.000Z', to: '0202-11-30T00:00:00.000Z' }, answers: everywhere });
    expect(h.unexpectedErrors.slice(before).map((e) => `${e.tool}: ${String(e.error)}`), 'nothing failed inside').toEqual([]);
  }, 5 * 60_000);
});

describe('a report made from a dashboard or template leaves the live lists out', () => {
  it('regression: reports.create from the dashboard (its figure period kept from 1850) keeps the rest in order', async () => {
    const d = await frontDesk();
    await storedPeriod(d, { from: '1850-03-01T00:00:00.000Z', to: '1850-03-31T00:00:00.000Z' });
    const made = await rest().call('reports.create', { name: unique('Front desk report'), dashboardId: d.id });
    const report = ok<{ id: string; sections: Section[] }>(made, 'a report from the dashboard');
    const read = ok<{ sections: Section[] }>(await rest().call('reports.get', { id: report.id }), 'the report read back');
    expect({ made: sectionsOf(report.sections), read: sectionsOf(read.sections), period: read.sections.find((s) => s.widget?.type === 'number')?.widget?.period }).toEqual({
      made: KEPT,
      read: KEPT,
      period: { from: '1850-03-01T00:00:00.000Z', to: '1850-03-31T00:00:00.000Z' },
    });
  }, 120_000);

  it('regression: reports.create from a template that holds the live lists keeps the rest in order', async () => {
    const d = await frontDesk();
    const template = ok<{ id: string; widgets: Widget[] }>(await rest().call('dashboard-templates.create', { dashboardId: d.id, name: unique('Front desk template') }), 'a template');
    expect(template.widgets.map((w) => w.type), 'the template keeps every widget').toEqual(FRONT_DESK.map((w) => w.type));
    const report = ok<{ id: string; sections: Section[] }>(await rest().call('reports.create', { name: unique('From the template'), templateId: template.id }), 'a report from the template');
    expect(sectionsOf(report.sections)).toEqual(KEPT);
  }, 120_000);

  it('regression: the report reports.schedules.create builds from the dashboard leaves the live lists out', async () => {
    const d = await frontDesk();
    const schedule = ok<{ reportId: string }>(
      await rest().call('reports.schedules.create', {
        dashboardId: d.id,
        rule: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'America/Los_Angeles', startsOn: '2027-01-04', startsAt: '08:00' },
        recipients: { userIds: [h.world.user(ADMIN).id], emails: [] },
      }),
      'a schedule of the dashboard',
    );
    const read = ok<{ sections: Section[] }>(await rest().call('reports.get', { id: schedule.reportId }), 'its report');
    expect(sectionsOf(read.sections)).toEqual(KEPT);
  }, 120_000);
});

it('regression: an output failing its schema answers internal with nothing of the row, and its logged error names each path and code, never a value', async () => {
  const d = await frontDesk();
  const at = d.widgets.findIndex((w) => w.type === 'text');
  const type = 'recall-list-for-rosa-delgado-7731';
  const url = 'rosa.delgado.7731 private';
  await writeRow(d.id, `UPDATE report_dashboards SET widgets = jsonb_set(jsonb_set(widgets, $2::text[], to_jsonb($3::text)), $4::text[], $5::jsonb) WHERE id = $1`, [
    [String(at), 'type'],
    type,
    [String(at), 'embed'],
    JSON.stringify({ url }),
  ]);
  const before = h.unexpectedErrors.length;
  try {
    const got = await rest().call('dashboards.get', { id: d.id });
    const logged = h.unexpectedErrors.slice(before).filter((e) => e.tool === 'dashboards.get');
    const message = logged.map((e) => (e.error instanceof Error ? e.error.message : String(e.error))).join('\n');
    expect({ answer: got.ok ? 'ok' : got.error.code, logged: logged.length }, said(got)).toEqual({ answer: 'internal', logged: 1 });
    expect(message, 'the type issue named by path and code').toMatch(new RegExp(`dashboard\\.widgets\\.${at}\\.type [a-z_]+`));
    expect(message, 'the embed issue named by path and code').toMatch(new RegExp(`dashboard\\.widgets\\.${at}\\.embed\\.url [a-z_]+`));
    expect({ inMessage: [type, url, 'rosa', '7731'].filter((v) => message.toLowerCase().includes(v)), inAnswer: [type, url, '7731'].filter((v) => JSON.stringify(got).includes(v)) }, message).toEqual({ inMessage: [], inAnswer: [] });
  } finally {
    await writeRow(d.id, `UPDATE report_dashboards SET widgets = jsonb_set(jsonb_set(widgets, $2::text[], '"text"'::jsonb), $3::text[], 'null'::jsonb) WHERE id = $1`, [
      [String(at), 'type'],
      [String(at), 'embed'],
    ]);
  }
}, 120_000);

it('regression: Home opens with the live-list dashboard as the default, draws its figures and leaves the live lists out, with no error', async () => {
  const d = await frontDesk();
  ok(await rest().call('dashboards.default.set', { id: d.id, scope: 'me' }), 'the default');
  const browser = await h.browser();
  const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
  const failed: string[] = [];
  const errors: string[] = [];
  page.on('response', (r) => {
    if (r.status() >= 500) failed.push(`${r.status()} ${r.url()}`);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(browser.path('Acme', 'home'));
    const grid = page.getByTestId('dashboard-grid');
    await grid.waitFor({ state: 'visible', timeout: WAIT });
    const drawn: Record<string, boolean> = {};
    for (const id of figureIds(d)) drawn[id] = await grid.getByTestId(`widget-${id}`).waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    const live: Record<string, number> = {};
    for (const id of liveIds(d)) live[id] = await page.getByTestId(`widget-${id}`).count();
    const heading = await grid.getByTestId('widget-heading').innerText().catch(() => '');
    const readError = await page.getByText(READ_ERROR).count();
    expect({
      drawn: Object.values(drawn),
      live: Object.values(live),
      heading: heading.includes('Bayside Dental front desk'),
      readError,
      failed,
      errors,
    }).toEqual({ drawn: [true, true], live: [0, 0, 0], heading: true, readError: 0, failed: [], errors: [] });
    const still = ok<Opened>(await rest().call('dashboards.get', { id: d.id }), 'the dashboard after Home');
    expect(liveIds(still.dashboard)).toEqual(liveIds(d));
  } finally {
    await page.close();
    await rest().call('dashboards.default.set', { id: null, scope: 'me' });
  }
}, 5 * 60_000);
