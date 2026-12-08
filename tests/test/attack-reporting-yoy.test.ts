// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { OWNER, type Clock, at, bootReporting, code, facts, ok, rest, said, subAccountId, won } from './attack-reporting.ts';

let h: Harness;
let clock: Clock;
let zoneRead: { value: unknown; source: string } | null = null;

const ZONE = 'America/New_York';
const owner = (): Driver => rest(h, OWNER, 'Acme');
const account = (): Driver => rest(h, OWNER, null);

beforeAll(async () => {
  ({ h, clock } = await bootReporting());
  ok(await owner().call('settings.general.set', { key: 'general.time-zone', value: ZONE }), 'Acme on New York time');
  zoneRead = ok<{ value: unknown; source: string }>(await owner().call('settings.get', { key: 'general.time-zone' }), "reading Acme's time zone back");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Figure {
  value: number | null;
  currency: string | null;
  byCurrency: { amountMicros: number; currency: string }[];
}
interface Span {
  from: string;
  to: string;
}
type Series = (Figure & { date: string })[];
interface Result {
  metric: string;
  period: Span;
  timeZone: string;
  unit: string;
  exact: boolean;
  total: Figure;
  previous: { compare: string; period: Span; total: Figure; series: Series; change: number | null; trend: string } | null;
  rows: unknown[];
  series: Series;
  gaps: unknown[];
}
interface WidgetFigure {
  widgetId: string;
  state: string;
  problem: string | null;
  result: Result | null;
}
type Period = { preset: string } | Span;

function rang(source: string, startedAt: string, talkSeconds = 90): { type: string; data: Record<string, unknown>; factId: string } {
  const id = randomUUID();
  return { type: 'calls.ended', data: { callId: id, startedAt, direction: 'inbound', status: 'answered', source, talkSeconds }, factId: id };
}

const fromSource = (source: string) => ({ field: 'source', op: 'is', value: source });

const sourceFor = (name: string) => `${name} ${randomUUID().slice(0, 6)}`;

async function query(input: Record<string, unknown>, nowIso?: string): Promise<Result> {
  const run = async () => ok<Result>(await owner().call('metrics.query', input), `metrics.query ${JSON.stringify(input)}`);
  return nowIso ? at(clock, nowIso, run) : run();
}

function yearEarlier(nowIso: string, period: Period, source: string): Promise<Result> {
  return query({ metric: 'calls.count', period, compare: 'previous-year', filter: fromSource(source), interval: 'day' }, nowIso);
}

function spans(r: Result) {
  return { period: r.period, previous: r.previous?.period ?? null, compare: r.previous?.compare ?? null, counts: [r.total.value, r.previous?.total.value ?? null] };
}

async function againstPlain(r: Result, base: Record<string, unknown>) {
  if (!r.previous) throw new Error(`no comparison in ${JSON.stringify(r).slice(0, 300)}`);
  const now = await query({ ...base, period: r.period });
  const before = await query({ ...base, period: r.previous.period });
  return {
    answered: { total: r.total, series: r.series, previous: r.previous.total, previousSeries: r.previous.series },
    plain: { total: now.total, series: now.series, previous: before.total, previousSeries: before.series },
  };
}

async function check(cases: Record<string, { r: Result; source: string; want: ReturnType<typeof spans> }>): Promise<void> {
  const got: Record<string, ReturnType<typeof spans>> = {};
  const want: Record<string, ReturnType<typeof spans>> = {};
  for (const [name, c] of Object.entries(cases)) {
    got[name] = spans(c.r);
    want[name] = c.want;
  }
  expect(got).toEqual(want);
  for (const [name, c] of Object.entries(cases)) {
    const { answered, plain } = await againstPlain(c.r, { metric: 'calls.count', filter: fromSource(c.source), interval: 'day' });
    expect(answered, `${name}: both spans' figures, as metrics.query answers each plainly`).toEqual(plain);
  }
}

const span = (from: string, to: string): Span => ({ from, to });

describe("Reporting › the same period last year, in a Sub-account's time zone", () => {
  it("guard: Acme's figures follow its own time zone, New York, with none named in the call", async () => {
    expect(zoneRead).toMatchObject({ value: ZONE });
    const r = await query({ metric: 'calls.count', period: { preset: 'today' } }, '2027-07-04T16:00:00Z');
    expect({ timeZone: r.timeZone, period: r.period }).toEqual({ timeZone: ZONE, period: span('2027-07-04T04:00:00.000Z', '2027-07-05T04:00:00.000Z') });
  });

  it('a leap day: 29 February 2028 is compared with 28 February 2027, February 2028 with February 2027, and February 2029 with all of February 2028', async () => {
    const s = sourceFor('Spring mailer');
    await facts(h, [
      rang(s, '2027-02-01T04:59:59.999Z'),
      rang(s, '2027-02-01T05:00:00.000Z'),
      rang(s, '2027-02-28T04:59:59.999Z'),
      rang(s, '2027-02-28T05:00:00.000Z'),
      rang(s, '2027-03-01T04:59:59.999Z'),
      rang(s, '2027-03-01T05:00:00.000Z'),
      rang(s, '2028-02-01T05:00:00.000Z'),
      rang(s, '2028-02-29T17:00:00.000Z'),
      rang(s, '2028-03-01T05:00:00.000Z'),
    ]);
    const leapDay = span('2028-02-29T05:00:00.000Z', '2028-03-01T05:00:00.000Z');
    const feb28th2027 = span('2027-02-28T05:00:00.000Z', '2027-03-01T05:00:00.000Z');
    await check({
      'today on 29 February 2028': { r: await yearEarlier('2028-02-29T17:00:00Z', { preset: 'today' }, s), source: s, want: { period: leapDay, previous: feb28th2027, compare: 'previous-year', counts: [1, 2] } },
      'yesterday on 1 March 2028': { r: await yearEarlier('2028-03-01T17:00:00Z', { preset: 'yesterday' }, s), source: s, want: { period: leapDay, previous: feb28th2027, compare: 'previous-year', counts: [1, 2] } },
      'this month in February 2028': {
        r: await yearEarlier('2028-02-29T17:00:00Z', { preset: 'this-month' }, s),
        source: s,
        want: { period: span('2028-02-01T05:00:00.000Z', '2028-03-01T05:00:00.000Z'), previous: span('2027-02-01T05:00:00.000Z', '2027-03-01T05:00:00.000Z'), compare: 'previous-year', counts: [2, 4] },
      },
      'a custom period from 10:30 on 29 February 2028': {
        r: await yearEarlier('2028-03-05T17:00:00Z', span('2028-02-29T15:30:00.250Z', '2028-03-02T15:30:00.000Z'), s),
        source: s,
        want: { period: span('2028-02-29T15:30:00.250Z', '2028-03-02T15:30:00.000Z'), previous: span('2027-02-28T15:30:00.250Z', '2027-03-02T15:30:00.000Z'), compare: 'previous-year', counts: [2, 2] },
      },
      'this month in February 2029': {
        r: await yearEarlier('2029-02-14T17:00:00Z', { preset: 'this-month' }, s),
        source: s,
        want: { period: span('2029-02-01T05:00:00.000Z', '2029-03-01T05:00:00.000Z'), previous: span('2028-02-01T05:00:00.000Z', '2028-03-01T05:00:00.000Z'), compare: 'previous-year', counts: [0, 2] },
      },
    });
  });

  it('month ends: 31 March 2027 is compared with 31 March 2026, March with March, the last 12 months with the 12 before, and a period from the 31st keeps its wall-clock times', async () => {
    const s = sourceFor('Radio spot');
    await facts(h, [
      rang(s, '2025-04-01T03:59:59.999Z'),
      rang(s, '2025-04-01T04:00:00.000Z'),
      rang(s, '2026-01-31T14:59:59.999Z'),
      rang(s, '2026-01-31T15:00:00.000Z'),
      rang(s, '2026-03-01T04:59:59.999Z'),
      rang(s, '2026-03-01T05:00:00.000Z'),
      rang(s, '2026-03-31T03:59:59.999Z'),
      rang(s, '2026-03-31T04:00:00.000Z'),
      rang(s, '2026-03-31T13:59:59.999Z'),
      rang(s, '2026-03-31T14:00:00.000Z'),
      rang(s, '2026-04-01T03:59:59.999Z'),
      rang(s, '2026-04-01T04:00:00.000Z'),
      rang(s, '2027-03-31T16:00:00.000Z'),
    ]);
    const now = '2027-03-31T16:00:00Z';
    await check({
      'today on 31 March 2027': {
        r: await yearEarlier(now, { preset: 'today' }, s),
        source: s,
        want: { period: span('2027-03-31T04:00:00.000Z', '2027-04-01T04:00:00.000Z'), previous: span('2026-03-31T04:00:00.000Z', '2026-04-01T04:00:00.000Z'), compare: 'previous-year', counts: [1, 4] },
      },
      'this month in March 2027': {
        r: await yearEarlier(now, { preset: 'this-month' }, s),
        source: s,
        want: { period: span('2027-03-01T05:00:00.000Z', '2027-04-01T04:00:00.000Z'), previous: span('2026-03-01T05:00:00.000Z', '2026-04-01T04:00:00.000Z'), compare: 'previous-year', counts: [1, 6] },
      },
      'the last 12 months on 31 March 2027': {
        r: await yearEarlier(now, { preset: 'last-12-months' }, s),
        source: s,
        want: { period: span('2026-04-01T04:00:00.000Z', '2027-04-01T04:00:00.000Z'), previous: span('2025-04-01T04:00:00.000Z', '2026-04-01T04:00:00.000Z'), compare: 'previous-year', counts: [2, 10] },
      },
      'a custom period from 31 January to 31 March 2027': {
        r: await yearEarlier(now, span('2027-01-31T15:00:00.000Z', '2027-03-31T14:00:00.000Z'), s),
        source: s,
        want: { period: span('2027-01-31T15:00:00.000Z', '2027-03-31T14:00:00.000Z'), previous: span('2026-01-31T15:00:00.000Z', '2026-03-31T14:00:00.000Z'), compare: 'previous-year', counts: [0, 6] },
      },
    });
  });

  it("New York's clock changes: the same wall-clock times a year earlier, to the millisecond, never 365 days of milliseconds", async () => {
    const s = sourceFor('Billboard on Route 9');
    await facts(h, [
      rang(s, '2026-03-08T04:59:59.999Z'),
      rang(s, '2026-03-08T05:00:00.000Z'),
      rang(s, '2026-03-10T04:30:00.000Z'),
      rang(s, '2026-03-10T15:59:59.999Z'),
      rang(s, '2026-03-10T16:00:00.000Z'),
      rang(s, '2026-03-10T16:30:00.000Z'),
      rang(s, '2026-03-11T04:30:00.000Z'),
      rang(s, '2026-03-15T03:59:59.999Z'),
      rang(s, '2026-03-15T04:00:00.000Z'),
      rang(s, '2026-03-15T16:30:00.122Z'),
      rang(s, '2026-03-15T16:30:00.123Z'),
      rang(s, '2026-11-05T04:30:00.000Z'),
      rang(s, '2026-11-06T04:30:00.000Z'),
      rang(s, '2027-03-10T17:00:00.000Z'),
    ]);
    await check({
      'a custom period across the change': {
        r: await yearEarlier('2027-03-20T16:00:00Z', span('2027-03-10T17:00:00.000Z', '2027-03-15T16:30:00.123Z'), s),
        source: s,
        want: { period: span('2027-03-10T17:00:00.000Z', '2027-03-15T16:30:00.123Z'), previous: span('2026-03-10T16:00:00.000Z', '2026-03-15T16:30:00.123Z'), compare: 'previous-year', counts: [1, 6] },
      },
      'this week holding the change (8 to 14 March 2027)': {
        r: await yearEarlier('2027-03-10T17:00:00Z', { preset: 'this-week' }, s),
        source: s,
        want: { period: span('2027-03-08T05:00:00.000Z', '2027-03-15T04:00:00.000Z'), previous: span('2026-03-08T05:00:00.000Z', '2026-03-15T04:00:00.000Z'), compare: 'previous-year', counts: [1, 7] },
      },
      'today on 10 March 2027 (EST), a year after 10 March 2026 (EDT)': {
        r: await yearEarlier('2027-03-10T17:00:00Z', { preset: 'today' }, s),
        source: s,
        want: { period: span('2027-03-10T05:00:00.000Z', '2027-03-11T05:00:00.000Z'), previous: span('2026-03-10T04:00:00.000Z', '2026-03-11T04:00:00.000Z'), compare: 'previous-year', counts: [1, 4] },
      },
      'today on 5 November 2027 (EDT), a year after 5 November 2026 (EST)': {
        r: await yearEarlier('2027-11-05T16:00:00Z', { preset: 'today' }, s),
        source: s,
        want: { period: span('2027-11-05T04:00:00.000Z', '2027-11-06T04:00:00.000Z'), previous: span('2026-11-05T05:00:00.000Z', '2026-11-06T05:00:00.000Z'), compare: 'previous-year', counts: [0, 1] },
      },
    });
  });

  it('the year boundary on the harness clock: this year and the last 12 months turn over at midnight in New York, not in UTC', async () => {
    const s = sourceFor('Holiday flyer');
    await facts(h, [
      rang(s, '2026-01-01T04:59:59.999Z'),
      rang(s, '2026-01-01T05:00:00.000Z'),
      rang(s, '2026-01-02T04:59:59.999Z'),
      rang(s, '2026-01-02T05:00:00.000Z'),
      rang(s, '2027-01-01T04:59:59.999Z'),
      rang(s, '2027-01-01T05:00:00.000Z'),
    ]);
    const lastMoment = '2027-01-01T04:59:59.999Z';
    const newYear = '2027-01-01T05:00:00.000Z';
    const y2025 = span('2025-01-01T05:00:00.000Z', '2026-01-01T05:00:00.000Z');
    const y2026 = span('2026-01-01T05:00:00.000Z', '2027-01-01T05:00:00.000Z');
    const y2027 = span('2027-01-01T05:00:00.000Z', '2028-01-01T05:00:00.000Z');
    await check({
      'this year at the last moment of 2026': { r: await yearEarlier(lastMoment, { preset: 'this-year' }, s), source: s, want: { period: y2026, previous: y2025, compare: 'previous-year', counts: [4, 1] } },
      'the last 12 months at the last moment of 2026': { r: await yearEarlier(lastMoment, { preset: 'last-12-months' }, s), source: s, want: { period: y2026, previous: y2025, compare: 'previous-year', counts: [4, 1] } },
      'this year at the first moment of 2027': { r: await yearEarlier(newYear, { preset: 'this-year' }, s), source: s, want: { period: y2027, previous: y2026, compare: 'previous-year', counts: [1, 4] } },
      'the last 12 months at the first moment of 2027': {
        r: await yearEarlier(newYear, { preset: 'last-12-months' }, s),
        source: s,
        want: { period: span('2026-01-02T05:00:00.000Z', '2027-01-02T05:00:00.000Z'), previous: span('2025-01-02T05:00:00.000Z', '2026-01-02T05:00:00.000Z'), compare: 'previous-year', counts: [3, 3] },
      },
    });
    const utcYear = await query({ metric: 'calls.count', period: { preset: 'this-year' }, timeZone: 'UTC', compare: 'previous-year', filter: fromSource(s) }, lastMoment);
    const utc12 = await query({ metric: 'calls.count', period: { preset: 'last-12-months' }, timeZone: 'UTC', compare: 'previous-year', filter: fromSource(s) }, lastMoment);
    expect({ year: spans(utcYear), months: spans(utc12) }).toEqual({
      year: { period: span('2027-01-01T00:00:00.000Z', '2028-01-01T00:00:00.000Z'), previous: span('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'), compare: 'previous-year', counts: [2, 4] },
      months: { period: span('2026-01-02T00:00:00.000Z', '2027-01-02T00:00:00.000Z'), previous: span('2025-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'), compare: 'previous-year', counts: [4, 2] },
    });
    const before = await query({ metric: 'calls.count', period: { preset: 'this-year' }, compare: 'previous-period', filter: fromSource(s) }, newYear);
    expect(spans(before)).toEqual({ period: y2027, previous: y2026, compare: 'previous-period', counts: [1, 4] });
  });
});

describe('Reporting › every tool that compares answers what metrics.query does', () => {
  const now = '2028-02-29T17:00:00Z';
  const feb2028 = span('2028-02-01T05:00:00.000Z', '2028-03-01T05:00:00.000Z');
  const feb2027 = span('2027-02-01T05:00:00.000Z', '2027-03-01T05:00:00.000Z');
  const january2028 = span('2028-01-03T05:00:00.000Z', '2028-02-01T05:00:00.000Z');
  const month = { preset: 'this-month' };
  let s = '';
  let widgets: Record<string, unknown>[] = [];

  beforeAll(async () => {
    s = sourceFor('Valpak coupon');
    await facts(h, [
      rang(s, '2027-02-01T04:59:59.999Z', 600),
      rang(s, '2027-02-03T15:00:00.000Z', 90),
      rang(s, '2027-02-28T22:00:00.000Z', 30),
      rang(s, '2027-03-01T05:00:00.000Z', 600),
      rang(s, '2028-01-20T15:00:00.000Z', 300),
      rang(s, '2028-02-10T15:00:00.000Z', 45),
      rang(s, '2028-02-29T15:00:00.000Z', 75),
      rang(s, '2028-02-29T20:00:00.000Z', 120),
      won('2027-01-31', 400_000_000),
      won('2027-02-28', 1_250_000_000),
      won('2027-03-01', 999_000_000),
      won('2028-02-29', 2_000_000_000),
    ]);
    const filter = fromSource(s);
    widgets = [
      { type: 'number', title: 'Calls', metric: 'calls.count', compare: true, filter },
      { type: 'line', title: 'Calls by day', metric: 'calls.count', compare: true, filter },
      { type: 'number', title: 'Talk time', metric: 'calls.talk-seconds', compare: true, filter },
      { type: 'number', title: 'Average talk time', metric: 'calls.average-talk-seconds', compare: true, filter },
      { type: 'number', title: 'Won revenue', metric: 'opportunities.won-revenue', compare: true },
      { type: 'number', title: 'Calls, no comparison', metric: 'calls.count', filter },
    ];
  }, 5 * 60_000);

  const asked = (w: Record<string, unknown>, compare: string) => query({ metric: w['metric'], period: month, compare, interval: 'day', ...(w['filter'] ? { filter: w['filter'] } : {}) }, now);

  it("guard: metrics.query's own figures for February 2028 and 2027, a count, a sum, a formula and money, each as plainly asked", async () => {
    const want = { count: [3, 2], talk: [240, 120], average: [80, 60], revenue: [2_000_000_000, 1_250_000_000] };
    const got: Record<string, (number | null)[]> = {};
    for (const [name, w] of [
      ['count', widgets[0]],
      ['talk', widgets[2]],
      ['average', widgets[3]],
      ['revenue', widgets[4]],
    ] as const) {
      const r = await asked(w ?? {}, 'previous-year');
      expect(spans(r).previous, `${name}: February 2027`).toEqual(feb2027);
      expect(r.period, `${name}: February 2028`).toEqual(feb2028);
      const { answered, plain } = await againstPlain(r, { metric: w?.['metric'], interval: 'day', ...(w?.['filter'] ? { filter: w['filter'] } : {}) });
      expect(answered, `${name}: both spans as metrics.query answers each plainly`).toEqual(plain);
      got[name] = [r.total.value ?? r.total.byCurrency[0]?.amountMicros ?? null, r.previous?.total.value ?? r.previous?.total.byCurrency[0]?.amountMicros ?? null];
    }
    expect(got).toEqual(want);
  });

  it("dashboards.get and dashboards.preview with compareTo previous-year: each widget that compares is metrics.query's figure against February 2027, and the one that does not compares with nothing", async () => {
    const board = ok<{ id: string; widgets: { id: string }[] }>(await owner().call('dashboards.create', { name: `Front desk year on year ${s.slice(-6)}`, widgets }), 'the dashboard');
    const opened = await at(clock, now, async () => ok<{ figures: WidgetFigure[] }>(await owner().call('dashboards.get', { id: board.id, period: month, compareTo: 'previous-year' }), 'opening it against last year'));
    const previewed = await at(clock, now, async () => ok<{ figures: WidgetFigure[] }>(await owner().call('dashboards.preview', { widgets, period: month, compareTo: 'previous-year' }), 'previewing it against last year'));
    for (const [tool, figures] of [
      ['dashboards.get', opened.figures],
      ['dashboards.preview', previewed.figures],
    ] as const) {
      expect(figures.map((f) => f.state), tool).toEqual(widgets.map(() => 'ok'));
      for (const [i, w] of widgets.slice(0, 5).entries()) {
        const result = figures[i]?.result ?? null;
        expect(result?.previous?.period, `${tool} ${String(w['title'])}: February 2027`).toEqual(feb2027);
        expect(result, `${tool} ${String(w['title'])}: as metrics.query answers it`).toEqual(await asked(w, 'previous-year'));
      }
      expect(figures[5]?.result?.previous, `${tool}: a widget that does not compare`).toBeNull();
    }
  });

  it('reports.run with compareTo previous-year: each section that compares is metrics.query\'s figure against February 2027', async () => {
    const report = ok<{ id: string }>(
      await owner().call('reports.create', {
        name: `Front desk year on year ${s.slice(-6)}`,
        period: month,
        compare: false,
        sections: widgets.map((w) => ({ kind: 'figure', title: w['title'], widget: w })),
      }),
      'the report',
    );
    const run = await at(clock, now, async () => ok<{ period: Span; sections: { state: string; result: Result | null }[] }>(await owner().call('reports.run', { id: report.id, compareTo: 'previous-year' }), 'running it against last year'));
    expect(run.period).toEqual(feb2028);
    expect(run.sections.map((x) => x.state)).toEqual(widgets.map(() => 'ok'));
    for (const [i, w] of widgets.slice(0, 5).entries()) expect(run.sections[i]?.result, String(w['title'])).toEqual(await asked(w, 'previous-year'));
    expect(run.sections[5]?.result?.previous).toBeNull();
  });

  it("at Account level: the sum over Acme alone, and an Account report run for Acme, against last year are Acme's own figures", async () => {
    const acme = subAccountId(h, 'Acme');
    const filter = fromSource(s);
    const own = await query({ metric: 'calls.count', period: month, compare: 'previous-year', filter, interval: 'day' }, now);
    const summed = await at(clock, now, async () =>
      ok<Result>(await account().call('metrics.query', { metric: 'calls.count', period: month, timeZone: ZONE, compare: 'previous-year', filter, interval: 'day', clientIds: [acme] }), 'the sum over Acme'),
    );
    expect(spans(summed)).toEqual({ period: feb2028, previous: feb2027, compare: 'previous-year', counts: [3, 2] });
    expect({ total: summed.total, previous: summed.previous }).toEqual({ total: own.total, previous: own.previous });
    const report = ok<{ id: string }>(
      await account().call('reports.create', { name: `Clients year on year ${s.slice(-6)}`, period: month, sections: [{ kind: 'figure', title: 'Calls', widget: { type: 'number', metric: 'calls.count', compare: true, filter } }] }),
      'an Account report',
    );
    const run = await at(clock, now, async () =>
      ok<{ sections: { result: Result | null }[]; clients: { clientId: string; sections: { result: Result | null }[] }[] }>(
        await account().call('reports.run', { id: report.id, clientIds: [acme], timeZone: ZONE, compareTo: 'previous-year' }),
        'running it for Acme',
      ),
    );
    const mine = run.clients.find((c) => c.clientId === acme)?.sections[0]?.result ?? null;
    for (const [which, r] of [
      ['summed', run.sections[0]?.result ?? null],
      ["Acme's own", mine],
    ] as const) {
      expect(r ? spans(r) : null, which).toEqual({ period: feb2028, previous: feb2027, compare: 'previous-year', counts: [3, 2] });
      expect({ total: r?.total, previous: r?.previous?.total }, which).toEqual({ total: own.total, previous: own.previous?.total });
    }
  });

  it('a year preset reads by week on a dashboard, this year and last year in Mondays, the same number of weeks', async () => {
    const board = ok<{ id: string }>(await owner().call('dashboards.create', { name: `Calls this year ${s.slice(-6)}`, widgets: [{ type: 'number', title: 'Calls', metric: 'calls.count', compare: true, filter: fromSource(s) }] }), 'the dashboard');
    const opened = await at(clock, now, async () => ok<{ figures: WidgetFigure[] }>(await owner().call('dashboards.get', { id: board.id, period: { preset: 'this-year' }, compareTo: 'previous-year' }), 'this year against last'));
    const r = opened.figures[0]?.result;
    if (!r?.previous) throw new Error(`no comparison: ${JSON.stringify(opened).slice(0, 300)}`);
    const mondays = (series: Series) => series.every((p) => new Date(`${p.date}T00:00:00Z`).getUTCDay() === 1);
    expect({ period: r.period, previous: r.previous.period, weeks: r.series.length, lastYearWeeks: r.previous.series.length, mondays: mondays(r.series) && mondays(r.previous.series) }).toEqual({
      period: span('2028-01-01T05:00:00.000Z', '2029-01-01T05:00:00.000Z'),
      previous: span('2027-01-01T05:00:00.000Z', '2028-01-01T05:00:00.000Z'),
      weeks: 53,
      lastYearWeeks: 53,
      mondays: true,
    });
    expect(r).toEqual(await query({ metric: 'calls.count', period: { preset: 'this-year' }, compare: 'previous-year', filter: fromSource(s), interval: 'week' }, now));
  });

  it('a dashboard and a report saved before, a widget that compares and no compareTo, still compare with the period before, as metrics.query does', async () => {
    const board = ok<{ id: string }>(await owner().call('dashboards.create', { name: `Saved before ${s.slice(-6)}`, widgets: widgets.slice(0, 5) }), 'a dashboard as saved before');
    const report = ok<{ id: string }>(await owner().call('reports.create', { name: `Saved before ${s.slice(-6)}`, period: month, compare: true, sections: [{ kind: 'figure', title: 'Calls', widget: { type: 'number', metric: 'calls.count', filter: fromSource(s) } }] }), 'a report as saved before');
    const opened = await at(clock, now, async () => ok<{ figures: WidgetFigure[] }>(await owner().call('dashboards.get', { id: board.id, period: month }), 'opening it as before'));
    const named = await at(clock, now, async () => ok<{ figures: WidgetFigure[] }>(await owner().call('dashboards.get', { id: board.id, period: month, compareTo: 'previous-period' }), 'opening it naming the period before'));
    const run = await at(clock, now, async () => ok<{ sections: { result: Result | null }[] }>(await owner().call('reports.run', { id: report.id }), 'running it as before'));
    for (const [i, w] of widgets.slice(0, 5).entries()) {
      const result = opened.figures[i]?.result ?? null;
      expect({ compare: result?.previous?.compare, period: result?.previous?.period }, String(w['title'])).toEqual({ compare: 'previous-period', period: january2028 });
      expect(result, String(w['title'])).toEqual(await asked(w, 'previous-period'));
      expect(named.figures[i]?.result, `${String(w['title'])}, naming the period before`).toEqual(result);
    }
    const section = run.sections[0]?.result ?? null;
    expect(section ? spans(section) : null).toEqual({ period: feb2028, previous: january2028, compare: 'previous-period', counts: [3, 1] });
  });

  it('guard: a comparison the tools do not know is refused at its field, on every tool that takes one', async () => {
    const board = ok<{ id: string }>(await owner().call('dashboards.create', { name: `Refusals ${s.slice(-6)}`, widgets: widgets.slice(0, 1) }), 'a dashboard');
    const report = ok<{ id: string }>(await owner().call('reports.create', { name: `Refusals ${s.slice(-6)}`, library: 'monthly-summary' }), 'a report');
    const tries: [string, string, Record<string, unknown>][] = [
      ['metrics.query', 'compare', { metric: 'calls.count', period: month, compare: 'previous-month' }],
      ['metrics.query', 'compare', { metric: 'calls.count', period: month, compare: 'same-period-last-year' }],
      ['dashboards.get', 'compareTo', { id: board.id, compareTo: 'last-year' }],
      ['dashboards.preview', 'compareTo', { widgets: widgets.slice(0, 1), compareTo: 'previous-week' }],
      ['reports.run', 'compareTo', { id: report.id, compareTo: 'true' }],
    ];
    for (const [tool, field, input] of tries) {
      const outcome = await owner().call(tool, input);
      expect({ code: code(outcome), names: !outcome.ok && JSON.stringify(outcome.error).includes(field) }, `${tool} ${JSON.stringify(input).slice(0, 120)}: ${said(outcome)}`).toEqual({ code: 'invalid_input', names: true });
    }
  });
});

describe('Reporting › leap years at the end of a period', () => {
  it('regression: a period whose last day is 28 February 2028 is compared with a year earlier that leaves 28 February 2027 out (the last 7 days, the last 12 months, 1 to 28 February)', async () => {
    const s = sourceFor('Newspaper insert');
    await facts(h, [
      rang(s, '2026-03-01T17:00:00.000Z'),
      rang(s, '2027-02-01T17:00:00.000Z'),
      rang(s, '2027-02-22T17:00:00.000Z'),
      rang(s, '2027-02-28T17:00:00.000Z'),
    ]);
    const now = '2028-02-28T17:00:00Z';
    const ends = async (period: Period) => {
      const r = await yearEarlier(now, period, s);
      return { lastYearEnds: r.previous?.period.to ?? null, lastYearCalls: r.previous?.total.value ?? null };
    };
    expect({
      'the last 7 days (22 to 28 February 2028)': await ends({ preset: 'last-7-days' }),
      'the last 12 months (1 March 2027 to 28 February 2028)': await ends({ preset: 'last-12-months' }),
      '1 to 28 February 2028, as the picker sends a custom range': await ends(span('2028-02-01T05:00:00.000Z', '2028-02-29T05:00:00.000Z')),
    }).toEqual({
      'the last 7 days (22 to 28 February 2028)': { lastYearEnds: '2027-03-01T05:00:00.000Z', lastYearCalls: 2 },
      'the last 12 months (1 March 2027 to 28 February 2028)': { lastYearEnds: '2027-03-01T05:00:00.000Z', lastYearCalls: 4 },
      '1 to 28 February 2028, as the picker sends a custom range': { lastYearEnds: '2027-03-01T05:00:00.000Z', lastYearCalls: 3 },
    });
  });

  it('guard: a single day before the leap day, and a week starting on it, keep 28 February 2027', async () => {
    const s = sourceFor('Church bulletin');
    await facts(h, [rang(s, '2027-02-28T17:00:00.000Z')]);
    await check({
      'yesterday on 29 February 2028 (28 February 2028)': {
        r: await yearEarlier('2028-02-29T17:00:00Z', { preset: 'yesterday' }, s),
        source: s,
        want: { period: span('2028-02-28T05:00:00.000Z', '2028-02-29T05:00:00.000Z'), previous: span('2027-02-28T05:00:00.000Z', '2027-03-01T05:00:00.000Z'), compare: 'previous-year', counts: [0, 1] },
      },
      'this week from Monday 28 February 2028': {
        r: await yearEarlier('2028-02-28T17:00:00Z', { preset: 'this-week' }, s),
        source: s,
        want: { period: span('2028-02-28T05:00:00.000Z', '2028-03-06T05:00:00.000Z'), previous: span('2027-02-28T05:00:00.000Z', '2027-03-06T05:00:00.000Z'), compare: 'previous-year', counts: [0, 1] },
      },
    });
  });

  it('regression: on 28 February 2029 the last 12 months and the same period last year overlap, so a call on 29 February 2028 counts in both', async () => {
    const s = sourceFor('Trade show booth');
    await facts(h, [rang(s, '2028-02-29T17:00:00.000Z')]);
    const r = await yearEarlier('2029-02-28T17:00:00Z', { preset: 'last-12-months' }, s);
    expect({ overlaps: r.previous ? Date.parse(r.previous.period.to) > Date.parse(r.period.from) : null, countedTimes: (r.total.value ?? 0) + (r.previous?.total.value ?? 0) }, JSON.stringify(spans(r))).toEqual({ overlaps: false, countedTimes: 1 });
    expect(spans(r)).toEqual({
      period: span('2028-02-29T05:00:00.000Z', '2029-03-01T05:00:00.000Z'),
      previous: span('2027-02-28T05:00:00.000Z', '2028-02-29T05:00:00.000Z'),
      compare: 'previous-year',
      counts: [1, 0],
    });
  });
});
