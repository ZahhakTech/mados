// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, asAssigned, code, contact, entryAbout, fresh, ok, pipeline, rest, said, undo, userId, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, drain, job, type JobResult } from './attack-records.ts';
import { download } from './attack-contacts.ts';
import { csvCells } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
});
afterAll(async () => {
  await h.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const kim = () => rest(h, 'Kim');
const mcp = (who = OWNER) => h.assistant(who, { subAccount: 'Acme' }).driver('mcp');
const cli = (who = OWNER) => h.as(who, { subAccount: 'Acme' }).driver('cli');

const DAY = 86_400_000;
const EVER = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const FIGURES = ['weightedValue', 'daysToWin', 'stagesEntered', 'closeDateSlips', 'closeDateLast'] as const;
const ON: Record<(typeof FIGURES)[number], Record<string, unknown>> = {
  weightedValue: { field: 'weightedValue', op: 'more_than', value: -1 },
  daysToWin: { field: 'daysToWin', op: 'more_than', value: -1 },
  stagesEntered: { field: 'stagesEntered', op: 'not_empty' },
  closeDateSlips: { field: 'closeDateSlips', op: 'more_than', value: -1 },
  closeDateLast: { field: 'closeDateLast', op: 'not_empty' },
};
const REFUSED = FIGURES.filter((f) => f !== 'closeDateSlips');
const READER = { contacts: STAFF_ACTIONS, opportunities: ['view'] as const, reporting: ['view'] as const };

interface Money {
  amountMicros: number;
  currency: string;
}
interface Forecast {
  pipelineId: string | null;
  months?: { month: string; open: Money; weighted: Money; won: Money }[];
  undated?: { open: Money; weighted: Money; opportunityIds: string[] };
  statuses: Record<'open' | 'won' | 'lost' | 'abandoned', { count: number; total: Money }>;
  atRisk: Record<'high' | 'medium' | 'low', { count: number; value: Money; opportunities: { id: string; slips?: number }[] }>;
}
interface Report {
  pipelineId: string;
  total: number;
  stages: { stageId: string; reached: number; movedOn: number }[];
  statuses: Record<'open' | 'won' | 'lost' | 'abandoned', number>;
  winRate: number | null;
  lostReasons: { reason: string | null; count: number; value: Money }[];
  averageWon: Money | null;
  averageDaysToWin: number | null;
}
interface Figure {
  value: number | null;
  byCurrency?: { amountMicros: number; currency: string }[];
}
interface Answer {
  total: Figure;
  rows: (Figure & { key: Record<string, string | null> })[];
}
type Deal = OpportunityOut & { createdAt: string; expectedCloseDate?: string | null; probability?: number | null };
type StageSpec = { name: string; probability?: number | null; inReports?: boolean };

async function freshPlace(): Promise<{ id: string; d: Driver }> {
  const made = ok<{ id: string }>(
    await rest(h, OWNER, null).call('clients.create', { name: fresh('Harbour Plumbing'), timeZone: 'America/New_York', country: 'US', currency: 'USD' }),
    'adding a Sub-account',
  );
  const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
  return { id: made.id, d };
}

async function pipe(d: Driver, stages: StageSpec[], ownProbability = false): Promise<PipelineOut> {
  const p = ok<PipelineOut>(await d.call('pipelines.create', { name: fresh('Pipeline'), stages }), 'making a pipeline');
  if (ownProbability) ok(await d.call('pipelines.update', { id: p.id, ownProbability: true }), 'using each Opportunity’s own win %');
  return p;
}

const stageOf = (p: PipelineOut, name: string): string => {
  const found = p.stages.find((s) => s.name === name);
  if (!found) throw new Error(`no stage ${name}`);
  return found.id;
};

async function deal(d: Driver, p: PipelineOut, input: Record<string, unknown> = {}): Promise<Deal> {
  const c = await contact(h, {}, d);
  return ok<Deal>(await d.call('opportunities.create', { name: fresh('Deal'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id, ...input }), `adding ${JSON.stringify(input)}`);
}

const forecastOf = async (d: Driver, pipelineId?: string): Promise<Forecast> =>
  ok<Forecast>(await d.call('opportunities.forecast', pipelineId === undefined ? {} : { pipelineId }), `reading the forecast ${pipelineId ?? 'of every pipeline'}`);

const reportOf = async (d: Driver, pipelineId: string): Promise<Report> => ok<Report>(await d.call('opportunities.report', { pipelineId }), 'reading the report');

const pipelineIs = (id: string) => ({ field: 'pipelineId', op: 'is', value: id });
const statusIs = (status: string) => ({ field: 'status', op: 'is', value: status });
const all = (...parts: Record<string, unknown>[]) => ({ all: parts });

async function query(d: Driver, metric: string, filter: unknown, breakdowns: string[] = []): Promise<Answer> {
  return ok<Answer>(await queryOutcome(d, metric, filter, breakdowns), `reading ${metric}`);
}
function queryOutcome(d: Driver, metric: string, filter: unknown, breakdowns: string[] = []): Promise<Outcome> {
  return d.call('metrics.query', { metric, period: EVER, timeZone: 'UTC', ...(filter === null ? {} : { filter }), ...(breakdowns.length ? { breakdowns } : {}) });
}

function refusal(o: Outcome, field: string): string {
  if (o.ok) return 'ok';
  return `${code(o)}${o.error.message.includes(`"${field}"`) ? ' naming it' : ` for another reason: ${o.error.message}`}`;
}

const micros = (f: Figure): number => f.byCurrency?.[0]?.amountMicros ?? f.value ?? 0;

async function behind(d: Driver, metric: string, filter: unknown): Promise<{ kind: string; id: string }[]> {
  return ok<{ records: { kind: string; id: string }[] }>(await d.call('metrics.records', { metric, period: EVER, timeZone: 'UTC', filter, limit: 500 }), `listing the Records behind ${metric}`).records;
}

async function rowBehind(d: Driver, metric: string, filter: unknown, key: Readonly<Record<string, string | null>>): Promise<{ ids: string[]; count: number } | string> {
  const o = await d.call('metrics.records', { metric, period: EVER, timeZone: 'UTC', ...(filter === null ? {} : { filter }), key, limit: 500 });
  if (!o.ok) return `${code(o)}: ${o.error.message}`;
  const data = o.data as { records: { id: string }[]; count: number };
  return { ids: data.records.map((r) => r.id).sort(), count: data.count };
}
const listed = (...ids: string[]) => ({ ids: [...ids].sort(), count: ids.length });

function exactWeigh(amountMicros: number, percent: number): number {
  const scaled = BigInt(Math.round(percent * 10_000));
  return Number((BigInt(amountMicros) * scaled + 500_000n) / 1_000_000n);
}

async function bulk(d: Driver, ids: readonly string[], action: Record<string, unknown>): Promise<{ started: Outcome; job: JobResult | null }> {
  const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids }, action });
  await drain(h);
  return { started, job: started.ok ? await job(d, (started.data as { id: string }).id) : null };
}

const plusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

function forecastFigures(f: Forecast) {
  return {
    months: Object.fromEntries((f.months ?? []).map((m) => [m.month, [m.open.amountMicros, m.weighted.amountMicros, m.won.amountMicros]])),
    undated: f.undated ? [f.undated.open.amountMicros, f.undated.weighted.amountMicros] : null,
    statuses: Object.fromEntries(Object.entries(f.statuses).map(([s, v]) => [s, [v.count, v.total.amountMicros]])),
  };
}

describe('parity: the forecast and the report against metrics.query and by hand', () => {
  it("weighs each Opportunity by its stage's win %, rounded half up to the micro one by one, and metrics.query answers the same figures", async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [{ name: 'New', probability: 10 }, { name: 'Mid', probability: 12.5 }, { name: 'Late', probability: 85 }, { name: 'Unknown' }]);
    const month = '2033-05-10';
    await deal(d, p, { value: { amountMicros: 5 }, expectedCloseDate: month });
    await deal(d, p, { value: { amountMicros: 5 }, expectedCloseDate: month });
    await deal(d, p, { value: { amountMicros: 4 }, expectedCloseDate: month });
    await deal(d, p, { stageId: stageOf(p, 'Mid'), value: { amountMicros: 3 }, expectedCloseDate: month });
    await deal(d, p, { stageId: stageOf(p, 'Mid'), value: { amountMicros: 4 }, expectedCloseDate: month });
    await deal(d, p, { stageId: stageOf(p, 'Late'), value: { amountMicros: 1_000_001 }, expectedCloseDate: '2033-06-01' });
    await deal(d, p, { stageId: stageOf(p, 'Unknown'), value: { amountMicros: 7_000_000 }, expectedCloseDate: '2033-06-02' });
    const u1 = await deal(d, p, { stageId: stageOf(p, 'Late'), value: { amountMicros: 999_999 } });
    const u2 = await deal(d, p, { value: { amountMicros: 15 } });
    const won = await deal(d, p, { value: { amountMicros: 2_500_000 }, expectedCloseDate: month });
    ok(await d.call('opportunities.status.set', { id: won.id, status: 'won', closedOn: '2033-05-20' }), 'winning one');

    const f = await forecastOf(d, p.id);
    const hand = {
      months: {
        '2033-05': [5 + 5 + 4 + 3 + 4, 1 + 1 + 0 + 0 + 1, 2_500_000],
        '2033-06': [1_000_001 + 7_000_000, 850_001, 0],
      },
      undated: [999_999 + 15, 849_999 + 2],
      statuses: { open: [9, 21 + 8_000_001 + 1_000_014], won: [1, 2_500_000], lost: [0, 0], abandoned: [0, 0] },
    };
    expect(forecastFigures(f), 'worked by hand').toEqual(hand);
    expect([...(f.undated?.opportunityIds ?? [])].sort(), 'the undated ones by id').toEqual([u1.id, u2.id].sort());

    const open = all(pipelineIs(p.id), statusIs('open'));
    const value = await query(d, 'opportunities.value', open, ['expectedCloseDate']);
    const weighted = await query(d, 'opportunities.weighted-value', open, ['expectedCloseDate']);
    const byMonth = (a: Answer) => {
      const out: Record<string, number> = {};
      for (const r of a.rows) {
        const key = r.key['expectedCloseDate']?.slice(0, 7) ?? 'undated';
        out[key] = (out[key] ?? 0) + micros(r);
      }
      return out;
    };
    expect({ value: byMonth(value), weighted: byMonth(weighted) }).toEqual({
      value: { '2033-05': 21, '2033-06': 8_000_001, undated: 1_000_014 },
      weighted: { '2033-05': 3, '2033-06': 850_001, undated: 849_999 + 2 },
    });
    const statusValue = await query(d, 'opportunities.value', pipelineIs(p.id), ['status']);
    const statusCount = await query(d, 'opportunities.new', pipelineIs(p.id), ['status']);
    const byStatus = (a: Answer, of: (r: Figure) => number) => Object.fromEntries(a.rows.map((r) => [r.key['status'] ?? 'none', of(r)]));
    expect({ value: byStatus(statusValue, micros), count: byStatus(statusCount, (r) => r.value ?? 0) }).toEqual({ value: { open: 9_000_036, won: 2_500_000 }, count: { open: 9, won: 1 } });
    expect(forecastFigures(await forecastOf(d))).toEqual(hand);
  });

  it("weighs by each Opportunity's own win % only where its pipeline uses them: 0 weighs nothing, none falls back to its stage's", async () => {
    const { d } = await freshPlace();
    const own = await pipe(d, [{ name: 'Talk', probability: 40 }], true);
    const off = await pipe(d, [{ name: 'Talk', probability: 40 }]);
    await deal(d, own, { value: { amountMicros: 9_000_000 }, probability: 0 });
    await deal(d, own, { value: { amountMicros: 5 } });
    await deal(d, own, { value: { amountMicros: 5 }, probability: 33 });
    await deal(d, own, { value: { amountMicros: 1 }, probability: 50 });
    await deal(d, own, { value: { amountMicros: 1_000_003 }, probability: 99 });
    await deal(d, off, { value: { amountMicros: 1_000_000 }, probability: 90 });
    const ownWeighted = 0 + 2 + 2 + 1 + 990_003;
    const read = async (pipelineId: string) => {
      const f = await forecastOf(d, pipelineId);
      const m = await query(d, 'opportunities.weighted-value', all(pipelineIs(pipelineId), statusIs('open')));
      return { forecast: f.undated?.weighted.amountMicros, metric: micros(m.total) };
    };
    expect({ own: await read(own.id), off: await read(off.id), every: (await forecastOf(d)).undated?.weighted.amountMicros }).toEqual({
      own: { forecast: ownWeighted, metric: ownWeighted },
      off: { forecast: 400_000, metric: 400_000 },
      every: ownWeighted + 400_000,
    });
  });

  it('regression: a stage win % with three decimal places weighs as stored: 1,000,000 micros at 12.345% weighs 123,450 in the forecast and the Metric', async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [{ name: 'Odd', probability: 12.345 }]);
    await deal(d, p, { value: { amountMicros: 1_000_000 } });
    const f = await forecastOf(d, p.id);
    const m = await query(d, 'opportunities.weighted-value', all(pipelineIs(p.id), statusIs('open')));
    expect({ forecast: f.undated?.weighted.amountMicros, metric: micros(m.total) }).toEqual({ forecast: 123_450, metric: 123_450 });
    expect(exactWeigh(1_000_000, 12.345), 'guard: the by-hand weighing agrees').toBe(123_450);
  });

  it('weighs a decimal win % on a value that is no round number exactly, in the forecast and in opportunities.weighted-value alike', async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [{ name: 'Third', probability: 33.333 }]);
    const stored = ok<{ stages: { name: string; probability?: number | null }[] }>(await d.call('pipelines.get', { id: p.id }), 'reading the pipeline').stages.map((s) => s.probability);
    expect(stored, 'the win % is kept as sent').toEqual([33.333]);
    await deal(d, p, { value: { amountMicros: 1_234_567 }, expectedCloseDate: '2034-09-09' });
    await deal(d, p, { value: { amountMicros: 1_234_567 } });
    const f = await forecastOf(d, p.id);
    const every = await forecastOf(d);
    const open = all(pipelineIs(p.id), statusIs('open'));
    const m = await query(d, 'opportunities.weighted-value', open);
    const byDate = await query(d, 'opportunities.weighted-value', open, ['expectedCloseDate']);
    expect({
      month: f.months?.find((x) => x.month === '2034-09')?.weighted.amountMicros,
      undated: f.undated?.weighted.amountMicros,
      every: [every.months?.find((x) => x.month === '2034-09')?.weighted.amountMicros, every.undated?.weighted.amountMicros],
      metric: micros(m.total),
      rows: byDate.rows.map((r) => micros(r)),
    }).toEqual({ month: 411_518, undated: 411_518, every: [411_518, 411_518], metric: 823_036, rows: [411_518, 411_518] });
  });

  it('counts days to win from the day each was added (UTC) to its close date, 0 for a close date before it, and the report averages them over the won', async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [{ name: 'New', probability: 10 }]);
    const a = await deal(d, p, { value: { amountMicros: 3_000_000 } });
    const b = await deal(d, p, { value: { amountMicros: 1_000_000 } });
    const c = await deal(d, p, { value: { amountMicros: 2_000_001 } });
    const lost = await deal(d, p, { value: { amountMicros: 9_000_000 } });
    const added = a.createdAt.slice(0, 10);
    ok(await d.call('opportunities.status.set', { id: a.id, status: 'won', closedOn: plusDays(added, 10) }), 'winning A ten days on');
    ok(await d.call('opportunities.status.set', { id: b.id, status: 'won', closedOn: plusDays(b.createdAt.slice(0, 10), 3) }), 'winning B three days on');
    ok(await d.call('opportunities.status.set', { id: c.id, status: 'won', closedOn: '2012-01-01' }), 'winning C on a day before it was added');
    ok(await d.call('opportunities.status.set', { id: lost.id, status: 'lost', lostReason: 'Price', closedOn: plusDays(added, 30) }), 'losing one, which has no days to win');
    const r = await reportOf(d, p.id);
    const days = await query(d, 'opportunities.days-to-win', all(pipelineIs(p.id), statusIs('won')));
    const daysAll = await query(d, 'opportunities.days-to-win', pipelineIs(p.id));
    expect({
      statuses: r.statuses,
      winRate: r.winRate,
      averageWon: r.averageWon?.amountMicros,
      averageDaysToWin: r.averageDaysToWin,
      metricWon: days.total.value,
      metricAll: daysAll.total.value,
    }).toEqual({
      statuses: { open: 0, won: 3, lost: 1, abandoned: 0 },
      winRate: 0.75,
      averageWon: 2_000_000,
      averageDaysToWin: 4.3,
      metricWon: 13,
      metricAll: 13,
    });
  });

  it("counts the stages reached from the stages each entered: a stage left out of reports is no progress, a move back keeps the furthest, a won one went the whole way", async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [
      { name: 'New', probability: 10 },
      { name: 'Qualified', probability: 30 },
      { name: 'Archive', inReports: false },
      { name: 'Proposal', probability: 60 },
      { name: 'Parked', inReports: false },
    ]);
    const move = async (id: string, ...stages: string[]) => {
      for (const s of stages) ok(await d.call('opportunities.move', { id, stageId: stageOf(p, s) }), `moving to ${s}`);
    };
    await deal(d, p, {});
    const archived = await deal(d, p, {});
    await move(archived.id, 'Archive');
    const back = await deal(d, p, {});
    await move(back.id, 'Qualified', 'Proposal', 'New');
    const parked = await deal(d, p, {});
    await move(parked.id, 'Parked');
    const wonEarly = await deal(d, p, {});
    ok(await d.call('opportunities.status.set', { id: wonEarly.id, status: 'won', closedOn: '2033-01-01' }), 'winning one from the first stage');
    const lost = await deal(d, p, {});
    await move(lost.id, 'Qualified');
    ok(await d.call('opportunities.status.set', { id: lost.id, status: 'lost', lostReason: 'Price' }), 'losing one from Qualified');
    const r = await reportOf(d, p.id);
    const named = r.stages.map((s) => [p.stages.find((x) => x.id === s.stageId)?.name, s.reached, s.movedOn]);
    expect({ named, total: r.total, statuses: r.statuses }).toEqual({
      named: [
        ['New', 6, 3],
        ['Qualified', 3, 2],
        ['Proposal', 2, 1],
      ],
      total: 6,
      statuses: { open: 4, won: 1, lost: 1, abandoned: 0 },
    });
    const entered = await query(d, 'opportunities.new', pipelineIs(p.id), ['stagesEntered']);
    const ofBack = entered.rows.find((row) => (row.key['stagesEntered'] ?? '').split(',').length === 3);
    expect({ count: entered.rows.reduce((n, row) => n + (row.value ?? 0), 0), back: ofBack?.key['stagesEntered']?.split(',').sort() }).toEqual({
      count: 6,
      back: [stageOf(p, 'New'), stageOf(p, 'Qualified'), stageOf(p, 'Proposal')].sort(),
    });
  });
});

describe('the figures straight after a write', () => {
  it('follow a bulk win, its undo, a win and a reopen with no wait', async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [{ name: 'New', probability: 50 }]);
    const deals = [await deal(d, p, { value: { amountMicros: 1_000_000 }, expectedCloseDate: '2034-02-01' }), await deal(d, p, { value: { amountMicros: 2_000_000 }, expectedCloseDate: '2034-02-02' }), await deal(d, p, { value: { amountMicros: 3_000_001 }, expectedCloseDate: '2034-03-01' })];
    const ids = deals.map((o) => o.id);
    const snap = async () => {
      const f = await forecastOf(d, p.id);
      const r = await reportOf(d, p.id);
      const v = await query(d, 'opportunities.value', all(pipelineIs(p.id), statusIs('won')));
      const w = await query(d, 'opportunities.weighted-value', all(pipelineIs(p.id), statusIs('open')));
      return {
        open: [f.statuses.open.count, f.statuses.open.total.amountMicros],
        won: [f.statuses.won.count, f.statuses.won.total.amountMicros, r.statuses.won, micros(v.total)],
        wonInMonths: (f.months ?? []).reduce((n, m) => n + m.won.amountMicros, 0),
        weighted: [(f.months ?? []).reduce((n, m) => n + m.weighted.amountMicros, 0), micros(w.total)],
      };
    };
    const allOpen = { open: [3, 6_000_001], won: [0, 0, 0, 0], wonInMonths: 0, weighted: [500_000 + 1_000_000 + 1_500_001, 3_000_001] };
    const seen: Record<string, unknown> = { before: await snap() };
    const winAll = await bulk(d, ids, { type: 'update', field: 'status', value: { status: 'won' } });
    expect(winAll.job?.done, said(winAll.started)).toBe(3);
    seen['bulk win'] = await snap();
    const entry = await entryAbout(h, 'records.bulk.start', ids[0] ?? '');
    ok(await undo(d, entry), 'undoing the bulk win');
    seen['undo'] = await snap();
    const one = deals[2];
    if (!one) throw new Error('no third deal');
    ok(await d.call('opportunities.status.set', { id: one.id, status: 'won', closedOn: '2034-04-04' }), 'winning one');
    seen['win one'] = await snap();
    ok(await d.call('opportunities.status.set', { id: one.id, status: 'open' }), 'reopening it');
    seen['reopen'] = await snap();
    expect(seen).toEqual({
      before: allOpen,
      'bulk win': { open: [0, 0], won: [3, 6_000_001, 3, 6_000_001], wonInMonths: 6_000_001, weighted: [0, 0] },
      undo: allOpen,
      'win one': { open: [2, 3_000_000], won: [1, 3_000_001, 1, 3_000_001], wonInMonths: 3_000_001, weighted: [1_500_000, 1_500_000] },
      reopen: allOpen,
    });
  });
});

describe('who sees which figures', () => {
  it('Kim, on "assigned to me only", is counted, summed and listed only her own Opportunity in the forecast, the report and the Metrics', async () => {
    const p = await pipeline(h, ['New', 'Proposal']);
    const hers = await deal(owner(), p, { ownerId: userId(h, 'Kim'), value: { amountMicros: 1_000 }, expectedCloseDate: '2035-01-01' });
    const his = await deal(owner(), p, { ownerId: userId(h, 'Sam'), value: { amountMicros: 7_000_000 }, expectedCloseDate: '2035-01-02' });
    const wonHis = await deal(owner(), p, { ownerId: userId(h, 'Sam'), value: { amountMicros: 5_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: wonHis.id, status: 'won', closedOn: plusDays(wonHis.createdAt.slice(0, 10), 20) }), "winning Sam's");
    const seen = await asAssigned(h, 'Kim', async () => {
      const f = await forecastOf(kim(), p.id);
      const every = await forecastOf(kim());
      const r = await reportOf(kim(), p.id);
      const scope = pipelineIs(p.id);
      return {
        forecast: forecastFigures(f),
        everyHasHis: JSON.stringify(every).includes(his.id),
        report: [r.total, r.statuses.won, r.averageDaysToWin],
        value: micros((await query(kim(), 'opportunities.value', scope)).total),
        weighted: micros((await query(kim(), 'opportunities.weighted-value', scope)).total),
        days: (await query(kim(), 'opportunities.days-to-win', scope)).total.value ?? 0,
        behind: (await behind(kim(), 'opportunities.value', scope)).map((x) => x.id),
      };
    });
    expect(seen).toEqual({
      forecast: { months: { '2035-01': [1_000, 0, 0] }, undated: [0, 0], statuses: { open: [1, 1_000], won: [0, 0], lost: [0, 0], abandoned: [0, 0] } },
      everyHasHis: false,
      report: [1, 0, null],
      value: 1_000,
      weighted: 0,
      days: 0,
      behind: [hers.id],
    });
  });

  it('a pipeline limited to Kim stays out of every figure and list Sam reads, and the report of it is not found for him', async () => {
    const p = await pipeline(h, ['New']);
    const source = fresh('Limited source');
    const bySource = { field: 'source', op: 'is', value: source };
    const secret = await deal(owner(), p, { value: { amountMicros: 4_400_000 }, source, ownerId: userId(h, 'Kim'), expectedCloseDate: '2036-01-01' });
    ok(await owner().call('opportunities.status.set', { id: secret.id, status: 'won', closedOn: plusDays(secret.createdAt.slice(0, 10), 2) }), 'winning it');
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
    const asSam = {
      report: code(await sam().call('opportunities.report', { pipelineId: p.id })),
      forecast: code(await sam().call('opportunities.forecast', { pipelineId: p.id })),
      every: JSON.stringify(await forecastOf(sam())).includes(secret.id),
      value: micros((await query(sam(), 'opportunities.value', bySource)).total),
      weighted: micros((await query(sam(), 'opportunities.weighted-value', bySource)).total),
      days: (await query(sam(), 'opportunities.days-to-win', bySource)).total.value ?? 0,
      count: (await query(sam(), 'opportunities.new', bySource)).total.value ?? 0,
      behind: (await behind(sam(), 'opportunities.new', bySource)).map((r) => r.id),
      byPipeline: code(await queryOutcome(sam(), 'opportunities.value', pipelineIs(p.id))),
    };
    const asOwner = { value: micros((await query(owner(), 'opportunities.value', bySource)).total), behind: (await behind(owner(), 'opportunities.new', bySource)).map((r) => r.id) };
    expect({ asSam: { ...asSam, byPipeline: ['ok', 'invalid_input', 'not_found'].includes(asSam.byPipeline) }, asOwner }).toEqual({
      asSam: { report: 'not_found', forecast: 'not_found', every: false, value: 0, weighted: 0, days: 0, count: 0, behind: [], byPipeline: true },
      asOwner: { value: 4_400_000, behind: [secret.id] },
    });
    if (asSam.byPipeline === 'ok') expect(micros((await query(sam(), 'opportunities.value', pipelineIs(p.id))).total), 'Sam filtering by the limited pipeline counts nothing').toBe(0);
  });

  it("never counts another Sub-account's Opportunities: Birch's forecast and Metrics stay as they were", async () => {
    const birch = rest(h, 'Birch Admin', 'Birch');
    const ownerInBirch = rest(h, OWNER, 'Birch');
    const source = fresh('Acme only');
    const bySource = { field: 'source', op: 'is', value: source };
    const read = async (d: Driver) => ({
      forecast: forecastFigures(await forecastOf(d)),
      value: micros((await query(d, 'opportunities.value', null)).total),
      weighted: micros((await query(d, 'opportunities.weighted-value', null)).total),
      days: (await query(d, 'opportunities.days-to-win', null)).total.value ?? 0,
      bySource: (await behind(d, 'opportunities.new', bySource)).length,
    });
    const before = { birch: await read(birch), owner: await read(ownerInBirch) };
    const p = await pipeline(h, ['New']);
    const o = await deal(owner(), p, { value: { amountMicros: 8_800_000 }, source, expectedCloseDate: '2037-01-01' });
    const w = await deal(owner(), p, { value: { amountMicros: 1_100_000 }, source });
    ok(await owner().call('opportunities.status.set', { id: w.id, status: 'won', closedOn: plusDays(w.createdAt.slice(0, 10), 9) }), 'winning one in Acme');
    expect({ birch: await read(birch), owner: await read(ownerInBirch) }).toEqual(before);
    expect(micros((await query(owner(), 'opportunities.value', bySource)).total), 'Acme counts both').toBe(9_900_000);
    expect(o.status).toBe('open');
  });
});

describe('a Role that hides a field', () => {
  it('hiding the value is refused the value and weighted-value sums (saying the Role hides the field), the forecast and the report, and still counts', async () => {
    const p = await pipeline(h, ['New']);
    await deal(owner(), p, { value: { amountMicros: 1_000_000 } });
    const seen = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['value'] }, async () => {
      const value = await queryOutcome(sam(), 'opportunities.value', pipelineIs(p.id));
      const weighted = await queryOutcome(sam(), 'opportunities.weighted-value', pipelineIs(p.id));
      return {
        value: [code(value), /hides/i.test(said(value))],
        weighted: [code(weighted), /hides/i.test(said(weighted))],
        weightedCli: code(await cli('Sam').call('metrics.query', { metric: 'opportunities.weighted-value', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id) })),
        forecast: code(await sam().call('opportunities.forecast', { pipelineId: p.id })),
        report: code(await sam().call('opportunities.report', { pipelineId: p.id })),
        count: (await query(sam(), 'opportunities.new', pipelineIs(p.id))).total.value,
        listSort: refusal(await sam().call('opportunities.list', { pipelineId: p.id, sort: [{ field: 'weightedValue', direction: 'desc' }] }), 'weightedValue'),
        listFilter: refusal(await sam().call('opportunities.list', { filter: { field: 'weightedValue', op: 'more_than', value: 0 } }), 'weightedValue'),
      };
    });
    expect(seen).toEqual({
      value: ['forbidden', true],
      weighted: ['forbidden', true],
      weightedCli: 'forbidden',
      forecast: 'forbidden',
      report: 'forbidden',
      count: 1,
      listSort: 'invalid_input naming it',
      listFilter: 'invalid_input naming it',
    });
  });

  it('hiding the close date gets no days to win: the Metric is refused, the report answers none, and closedOn is no breakdown', async () => {
    const p = await pipeline(h, ['New']);
    const w = await deal(owner(), p, { value: { amountMicros: 1_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: w.id, status: 'won', closedOn: plusDays(w.createdAt.slice(0, 10), 5) }), 'winning it');
    const seen = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['closedOn'] }, async () => {
      const days = await queryOutcome(sam(), 'opportunities.days-to-win', pipelineIs(p.id));
      const r = await reportOf(sam(), p.id);
      return {
        days: [code(days), /hides/i.test(said(days))],
        report: [r.statuses.won, r.averageDaysToWin],
        breakdown: refusal(await queryOutcome(sam(), 'opportunities.value', pipelineIs(p.id), ['closedOn']), 'closedOn'),
        listSort: refusal(await sam().call('opportunities.list', { pipelineId: p.id, sort: [{ field: 'daysToWin', direction: 'desc' }] }), 'daysToWin'),
        value: micros((await query(sam(), 'opportunities.value', pipelineIs(p.id))).total),
      };
    });
    expect(seen).toEqual({ days: ['forbidden', true], report: [1, null], breakdown: 'invalid_input naming it', listSort: 'invalid_input naming it', value: 1_000_000 });
    expect((await reportOf(owner(), p.id)).averageDaysToWin, 'the Owner is told the days').toBe(5);
  });

  it('hiding the expected close date gets no slips: no breakdown, filter or row key by them, no slips in the tiers', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(owner(), p, { value: { amountMicros: 1_000_000 }, expectedCloseDate: '2040-01-01' });
    for (const day of ['2040-02-01', '2040-03-01']) ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: day }), 'slipping');
    const ownerRows = (await query(owner(), 'opportunities.new', pipelineIs(p.id), ['closeDateSlips'])).rows.map((r) => [r.key['closeDateSlips'], r.value]);
    expect(ownerRows, 'the Owner reads two slips').toEqual([['2', 1]]);
    const seen = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['expectedCloseDate'] }, async () => {
      const base = { metric: 'opportunities.new', period: EVER, timeZone: 'UTC' };
      const f = await forecastOf(sam(), p.id);
      return {
        breakdown: refusal(await sam().call('metrics.query', { ...base, filter: pipelineIs(p.id), breakdowns: ['closeDateSlips'] }), 'closeDateSlips'),
        filter: refusal(await sam().call('metrics.query', { ...base, filter: all(pipelineIs(p.id), { field: 'closeDateSlips', op: 'more_than', value: 0 }) }), 'closeDateSlips'),
        rowKey: refusal(await sam().call('metrics.records', { ...base, filter: pipelineIs(p.id), key: { closeDateSlips: '2' } }), 'closeDateSlips'),
        listFilter: refusal(await sam().call('opportunities.list', { filter: { field: 'closeDateSlips', op: 'more_than', value: 0 } }), 'closeDateSlips'),
        tiers: [...f.atRisk.high.opportunities, ...f.atRisk.medium.opportunities, ...f.atRisk.low.opportunities].filter((x) => x.id === o.id).map((x) => x.slips),
        months: f.months,
        count: (await query(sam(), 'opportunities.new', pipelineIs(p.id))).total.value,
      };
    });
    const no = 'invalid_input naming it';
    expect(seen).toEqual({ breakdown: no, filter: no, rowKey: no, listFilter: no, tiers: [], months: undefined, count: 1 });
  });

  it("hiding the expected close date leaves the date, the last date kept and the slips out of the Opportunity's Activity log", async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(owner(), p, { expectedCloseDate: '2041-01-11' });
    ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: '2041-02-22' }), 'slipping');
    ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: null }), 'clearing it');
    const ownerLog = JSON.stringify(ok(await owner().call('activity-log.list', { recordId: o.id }), 'the Owner reading its log'));
    expect(ownerLog.includes('2041-02-22'), 'guard: the Owner reads the dates in the log').toBe(true);
    const log = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['expectedCloseDate'] }, async () => JSON.stringify(ok(await sam().call('activity-log.list', { recordId: o.id }), 'Sam reading its log')));
    expect({ dates: ['2041-01-11', '2041-02-22'].filter((day) => log.includes(day)), keys: ['closeDateLast', 'closeDateSlips', 'expectedCloseDate'].filter((k) => log.includes(k)) }).toEqual({ dates: [], keys: [] });
  });
});

async function slipping(): Promise<{ p: PipelineOut; two: string; one: string; none: string }> {
  const p = await pipeline(h, ['New']);
  const two = await deal(owner(), p, { expectedCloseDate: '2047-01-01' });
  for (const day of ['2047-02-01', '2047-03-01']) ok(await owner().call('opportunities.update', { id: two.id, expectedCloseDate: day }), 'slipping');
  const one = await deal(owner(), p, { expectedCloseDate: '2047-01-01' });
  ok(await owner().call('opportunities.update', { id: one.id, expectedCloseDate: '2047-01-15' }), 'slipping once');
  const none = await deal(owner(), p, { expectedCloseDate: '2047-01-01' });
  return { p, two: two.id, one: one.id, none: none.id };
}

describe('the computed and kept figures are no field anyone picks', () => {
  it('regression: opportunities.list refuses a filter on each figure, naming it, and still takes a real field; closeDateSlips filters exactly', async () => {
    expect(code(await owner().call('opportunities.list', { filter: { field: 'value', op: 'more_than', value: -1 }, limit: 1 })), 'guard: a real field filters').toBe('ok');
    const out: Record<string, string> = {};
    for (const field of REFUSED) out[field] = refusal(await owner().call('opportunities.list', { filter: ON[field], limit: 1 }), field);
    expect(out, JSON.stringify(out)).toEqual(Object.fromEntries(REFUSED.map((f) => [f, 'invalid_input naming it'])));
    const { p, two, one, none } = await slipping();
    const ids = async (condition: Record<string, unknown>) =>
      ok<{ opportunities: { id: string }[] }>(await owner().call('opportunities.list', { filter: all(pipelineIs(p.id), condition) }), `filtering by ${JSON.stringify(condition)}`)
        .opportunities.map((o) => o.id)
        .sort();
    expect({
      moreThan0: await ids({ field: 'closeDateSlips', op: 'more_than', value: 0 }),
      is2: await ids({ field: 'closeDateSlips', op: 'is', value: 2 }),
      lessThan1: await ids({ field: 'closeDateSlips', op: 'less_than', value: 1 }),
      any: await ids(ON.closeDateSlips),
    }).toEqual({ moreThan0: [two, one].sort(), is2: [two], lessThan1: [none], any: [two, one, none].sort() });
  });

  it('regression: opportunities.list refuses a sort by each figure, naming it, and still sorts by a real field; closeDateSlips sorts both ways', async () => {
    expect(code(await owner().call('opportunities.list', { sort: [{ field: 'value', direction: 'desc' }], limit: 1 })), 'guard: a real field sorts').toBe('ok');
    const out: Record<string, string> = {};
    for (const field of REFUSED) out[field] = refusal(await owner().call('opportunities.list', { sort: [{ field, direction: 'desc' }], limit: 1 }), field);
    expect(out, JSON.stringify(out)).toEqual(Object.fromEntries(REFUSED.map((f) => [f, 'invalid_input naming it'])));
    const { p, two, one, none } = await slipping();
    const order = async (direction: 'asc' | 'desc') =>
      ok<{ opportunities: { id: string }[] }>(await owner().call('opportunities.list', { filter: pipelineIs(p.id), sort: [{ field: 'closeDateSlips', direction }] }), `sorting ${direction}`).opportunities.map((o) => o.id);
    expect({ desc: await order('desc'), asc: await order('asc') }).toEqual({ desc: [two, one, none], asc: [none, one, two] });
  });

  it('regression: opportunities.list refuses each figure as a column over REST and MCP, naming it, and answers no closeDateSlips in fields unless asked; asked, it is the slips kept', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(owner(), p, { expectedCloseDate: '2042-01-01' });
    ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: '2042-02-01' }), 'slipping');
    const out: Record<string, unknown> = {};
    const plain: Record<string, string> = {};
    for (const [surface, d] of [
      ['rest', owner()],
      ['mcp', mcp()],
    ] as const) {
      const control = await d.call('opportunities.list', { filter: pipelineIs(p.id), columns: ['value'] });
      const listed = control.ok ? (control.data as { opportunities: { id: string; fields: Record<string, unknown> }[] }).opportunities : [];
      plain[surface] = control.ok ? `ok, ${listed.length} listed${listed.some((x) => 'closeDateSlips' in (x.fields ?? {})) ? ' with closeDateSlips' : ''}` : code(control);
      for (const field of REFUSED) {
        const refused = await d.call('opportunities.list', { filter: pipelineIs(p.id), columns: [field] });
        out[`${surface} ${field}`] = refusal(refused, field);
      }
      const asked = ok<{ opportunities: { id: string; fields: Record<string, unknown> }[] }>(await d.call('opportunities.list', { filter: pipelineIs(p.id), columns: ['closeDateSlips'] }), `closeDateSlips as a column over ${surface}`);
      out[`${surface} closeDateSlips`] = asked.opportunities.map((x) => [x.id, x.fields['closeDateSlips']]);
    }
    expect(plain, 'a real column lists the Opportunity, with no closeDateSlips in its fields').toEqual({ rest: 'ok, 1 listed', mcp: 'ok, 1 listed' });
    expect(out, JSON.stringify(out)).toEqual({
      ...Object.fromEntries(['rest', 'mcp'].flatMap((s) => REFUSED.map((f) => [`${s} ${f}`, 'invalid_input naming it']))),
      'rest closeDateSlips': [[o.id, 1]],
      'mcp closeDateSlips': [[o.id, 1]],
    });
  });

  it("regression: an unknown field's refusal leaves weightedValue, daysToWin, stagesEntered and closeDateLast out of the fields it offers, and names closeDateSlips", async () => {
    const refused = await owner().call('opportunities.list', { filter: { field: 'noSuchField', op: 'not_empty' } });
    expect(code(refused)).toBe('invalid_input');
    expect(['pipelineId', 'stageId', 'value'].filter((f) => said(refused).includes(f)), `guard: the hint names the real fields: ${said(refused)}`).toEqual(['pipelineId', 'stageId', 'value']);
    expect(REFUSED.filter((f) => said(refused).includes(f)), said(refused)).toEqual([]);
    expect(said(refused).includes('closeDateSlips'), said(refused)).toBe(true);
  });

  it('regression: a smart list of Opportunities refuses each figure as a column, a filter and a sort, naming it, and saves a real field', async () => {
    const control = {
      column: code(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Values'), filter: null, columns: ['value'], sort: [] })),
      filter: code(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Values'), filter: { field: 'value', op: 'more_than', value: -1 }, columns: [], sort: [] })),
      sort: code(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Values'), filter: null, columns: [], sort: [{ field: 'value', direction: 'desc' }] })),
    };
    expect(control, 'guard: a real field saves as each').toEqual({ column: 'ok', filter: 'ok', sort: 'ok' });
    const out: Record<string, string> = {};
    for (const field of REFUSED) {
      out[`column ${field}`] = refusal(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Figures'), filter: null, columns: [field], sort: [] }), field);
      out[`filter ${field}`] = refusal(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Figures'), filter: ON[field], columns: [], sort: [] }), field);
      out[`sort ${field}`] = refusal(await owner().call('records.smart-lists.save', { kind: 'opportunity', name: fresh('Figures'), filter: null, columns: [], sort: [{ field, direction: 'desc' }] }), field);
    }
    expect(out, JSON.stringify(out)).toEqual(Object.fromEntries(REFUSED.flatMap((f) => [`column ${f}`, `filter ${f}`, `sort ${f}`].map((k) => [k, 'invalid_input naming it']))));
    const { p, two, one } = await slipping();
    const saved = ok<{ id: string }>(
      await owner().call('records.smart-lists.save', {
        kind: 'opportunity',
        name: fresh('Slipped'),
        filter: all(pipelineIs(p.id), { field: 'closeDateSlips', op: 'more_than', value: 0 }),
        columns: ['closeDateSlips'],
        sort: [{ field: 'closeDateSlips', direction: 'desc' }],
      }),
      'saving a smart list on closeDateSlips',
    );
    const viaList = ok<{ opportunities: { id: string; fields: Record<string, unknown> }[] }>(await owner().call('opportunities.list', { smartListId: saved.id }), 'listing it');
    expect(viaList.opportunities.map((o) => [o.id, o.fields['closeDateSlips']])).toEqual([
      [two, 2],
      [one, 1],
    ]);
  });

  it('regression: a workflow trigger on a field change of an Opportunity gets, for each figure, the problem a missing field gets', async () => {
    const problemsFor = async (field: string): Promise<string[]> => {
      const start = `s${Math.random().toString(36).slice(2, 8)}`;
      const definition = {
        format: 1,
        triggers: [{ id: `t${start}`, kind: 'record.field-changed', options: { kind: 'opportunity', field }, filter: null, start }],
        steps: [{ id: start, kind: 'note', body: 'Changed', next: null }],
        settings: {},
      };
      const wf = ok<{ id: string }>(await owner().call('workflows.create', { name: fresh(`On ${field}`), type: 'marketing', from: definition }), `making a workflow on ${field}`);
      const v = ok<{ problems: { message: string }[] }>(await owner().call('workflows.validate', { id: wf.id }), 'checking it');
      return v.problems.map((x) => x.message).filter((m) => m.includes(field));
    };
    const missing = await problemsFor('noSuchField');
    expect({ value: (await problemsFor('value')).length, missing: missing.length }, 'guard: a real field has no problem, a missing one has').toEqual({ value: 0, missing: 1 });
    const out: Record<string, string[]> = {};
    for (const field of FIGURES) out[field] = await problemsFor(field);
    expect(out, JSON.stringify(out)).toEqual({ ...Object.fromEntries(REFUSED.map((f) => [f, missing.map((m) => m.replaceAll('noSuchField', f))])), closeDateSlips: [] });
  });

  it('opportunities.export.start refuses each as a column, and exports closeDateSlips with the slips kept', async () => {
    const out: Record<string, string> = {};
    for (const field of REFUSED) out[field] = refusal(await owner().call('opportunities.export.start', { selection: { filter: { field: 'status', op: 'is', value: 'open' } }, columns: ['name', field] }), field);
    expect(out, JSON.stringify(out)).toEqual(Object.fromEntries(REFUSED.map((f) => [f, 'invalid_input naming it'])));
    const { two, one, none } = await slipping();
    const done = ok<{ count: number; fileId: string | null }>(await owner().call('opportunities.export.start', { selection: { ids: [two, one, none] }, columns: ['closeDateSlips'] }), 'exporting closeDateSlips');
    const rows = (await download(h, owner(), done.fileId ?? ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => csvCells(`${line}\n`));
    expect({ count: done.count, header: rows[0], cells: rows.slice(1).map((r) => r[0]).sort() }).toEqual({ count: 3, header: ['closeDateSlips'], cells: ['0', '1', '2'] });
  });

  it("board cards and a pipeline's add panel offer none of them and refuse each; cards offer and take closeDateSlips", async () => {
    const p = await pipeline(h, ['New']);
    const offered = ok<{ offered: string[] }>(await owner().call('opportunities.board.cards.set', { fields: ['value'] }), 'choosing cards').offered;
    const out: Record<string, string> = {};
    for (const field of FIGURES) {
      out[`cards ${field}`] = refusal(await owner().call('opportunities.board.cards.set', { fields: [field] }), field);
      out[`panel ${field}`] = refusal(await owner().call('opportunities.add-panel.set', { pipelineId: p.id, fields: ['name', field] }), field);
    }
    const chosen = ok<{ fields: string[] }>(await owner().call('opportunities.board.cards.set', { fields: ['closeDateSlips'] }), 'choosing closeDateSlips').fields;
    ok(await owner().call('opportunities.board.cards.set', { fields: ['value'] }), 'choosing the value again');
    expect({ offered: FIGURES.filter((f) => offered.includes(f)), out, chosen }).toEqual({
      offered: ['closeDateSlips'],
      out: { ...Object.fromEntries(REFUSED.flatMap((f) => [`cards ${f}`, `panel ${f}`].map((k) => [k, 'invalid_input naming it']))), 'cards closeDateSlips': 'ok', 'panel closeDateSlips': 'ok' },
      chosen: ['closeDateSlips'],
    });
  });

  it('a bulk update refuses to set any of them', async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(owner(), p, {});
    const out: Record<string, string> = {};
    for (const field of FIGURES) {
      const started = await owner().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [o.id] }, action: { type: 'update', field, value: 3 } });
      await drain(h);
      out[field] = started.ok ? `started, ${JSON.stringify((await job(owner(), (started.data as { id: string }).id)).done)} done` : refusal(started, field);
    }
    expect(out, JSON.stringify(out)).toEqual(Object.fromEntries(FIGURES.map((f) => [f, 'invalid_input naming it'])));
  });
});

describe("the figures still reach a Metric's sum and breakdown", () => {
  async function figured() {
    const { d } = await freshPlace();
    const p = await pipe(d, [
      { name: 'Talk', probability: 50 },
      { name: 'Quote', probability: 20 },
    ]);
    const talk = stageOf(p, 'Talk');
    const quote = stageOf(p, 'Quote');
    const slipped = await deal(d, p, { value: { amountMicros: 2_000_001 }, expectedCloseDate: '2035-01-01' });
    for (const day of ['2035-02-01', '2035-03-01']) ok(await d.call('opportunities.update', { id: slipped.id, expectedCloseDate: day }), 'slipping');
    const moved = await deal(d, p, { value: { amountMicros: 3_000_003 } });
    ok(await d.call('opportunities.move', { id: moved.id, stageId: quote }), 'moving to Quote');
    ok(await d.call('opportunities.status.set', { id: moved.id, status: 'won', closedOn: plusDays(moved.createdAt.slice(0, 10), 4) }), 'winning it four days on');
    return { d, talk, both: [talk, quote].sort().join(','), slipped, moved, of: pipelineIs(p.id) };
  }

  it('a Metric sums the weighted value and the days to win and breaks down by close-date slips and stages entered; no Metric filters by any figure', async () => {
    const { d, talk, both, of } = await figured();
    const stages = (k: string | null | undefined) => (k ?? 'none').split(',').sort().join(',');
    const bySlips = await query(d, 'opportunities.weighted-value', of, ['closeDateSlips']);
    const daysByStages = await query(d, 'opportunities.days-to-win', of, ['stagesEntered']);
    const valueByStages = await query(d, 'opportunities.value', of, ['stagesEntered']);
    expect({
      weighted: micros((await query(d, 'opportunities.weighted-value', of)).total),
      days: (await query(d, 'opportunities.days-to-win', of)).total.value,
      weightedBySlips: Object.fromEntries(bySlips.rows.map((r) => [r.key['closeDateSlips'] ?? 'none', micros(r)])),
      daysByStages: Object.fromEntries(daysByStages.rows.filter((r) => (r.value ?? 0) > 0).map((r) => [stages(r.key['stagesEntered']), r.value])),
      valueByStages: Object.fromEntries(valueByStages.rows.map((r) => [stages(r.key['stagesEntered']), micros(r)])),
    }).toEqual({
      weighted: 1_000_001 + 600_001,
      days: 4,
      weightedBySlips: { '2': 1_000_001, '0': 600_001 },
      daysByStages: { [both]: 4 },
      valueByStages: { [talk]: 2_000_001, [both]: 3_000_003 },
    });
    const filters: Record<string, string> = {};
    for (const field of REFUSED) filters[field] = refusal(await queryOutcome(d, 'opportunities.new', all(of, ON[field])), field);
    expect(filters, JSON.stringify(filters)).toEqual(Object.fromEntries(REFUSED.map((f) => [f, 'invalid_input naming it'])));
    const slipped = all(of, { field: 'closeDateSlips', op: 'more_than', value: 0 });
    expect({
      count: (await query(d, 'opportunities.new', slipped)).total.value,
      weighted: micros((await query(d, 'opportunities.weighted-value', slipped)).total),
      every: (await query(d, 'opportunities.new', all(of, ON.closeDateSlips))).total.value,
    }).toEqual({ count: 1, weighted: 1_000_001, every: 2 });
  });

  it('regression: metrics.records lists exactly the Records behind each breakdown row by closeDateSlips and by stagesEntered, the 0 and the empty row included', async () => {
    const { d } = await freshPlace();
    const p = await pipe(d, [
      { name: 'Talk', probability: 50 },
      { name: 'Quote', probability: 20 },
      { name: 'Close', probability: 10 },
    ]);
    const [talk, quote, close] = [stageOf(p, 'Talk'), stageOf(p, 'Quote'), stageOf(p, 'Close')];
    const slip = async (id: string, ...days: string[]) => {
      for (const day of days) ok(await d.call('opportunities.update', { id, expectedCloseDate: day }), `moving the close date to ${day}`);
    };
    const move = async (id: string, ...stages: string[]) => {
      for (const s of stages) ok(await d.call('opportunities.move', { id, stageId: s }), 'moving it on');
    };
    const a = await deal(d, p, { expectedCloseDate: '2035-01-01' });
    await slip(a.id, '2035-02-01', '2035-03-01');
    const b = await deal(d, p, { expectedCloseDate: '2035-01-01' });
    await slip(b.id, '2035-04-01');
    await move(b.id, quote);
    const c = await deal(d, p, {});
    await move(c.id, quote);
    ok(await d.call('opportunities.status.set', { id: c.id, status: 'won', closedOn: plusDays(c.createdAt.slice(0, 10), 4) }), 'winning c');
    const e = await deal(d, p, {});
    const f = await deal(d, p, { expectedCloseDate: '2035-05-01' });
    await slip(f.id, '2035-04-01');
    await move(f.id, quote, close);
    const n = await deal(d, p, {});
    await h.pools.migrator.query(`UPDATE opportunities SET stage_history = '[]'::jsonb WHERE id = $1`, [n.id]);
    const of = pipelineIs(p.id);
    const joined = (...ids: string[]) => [...ids].sort().join(',');

    const out: Record<string, Record<string, unknown>> = {};
    for (const field of ['closeDateSlips', 'stagesEntered'] as const) {
      const rows: Record<string, unknown> = {};
      for (const row of (await query(d, 'opportunities.new', of, [field])).rows) {
        rows[row.key[field] ?? 'null'] = { counted: row.value, behind: await rowBehind(d, 'opportunities.new', of, row.key) };
      }
      out[field] = rows;
    }
    const rowOf = (...ids: string[]) => ({ counted: ids.length, behind: listed(...ids) });
    expect(out).toEqual({
      closeDateSlips: { '2': rowOf(a.id), '1': rowOf(b.id), '0': rowOf(c.id, e.id, f.id, n.id) },
      stagesEntered: {
        [talk]: rowOf(a.id, e.id),
        [joined(talk, quote)]: rowOf(b.id, c.id),
        [joined(talk, quote, close)]: rowOf(f.id),
        null: rowOf(n.id),
      },
    });

    expect({
      wonQuote: await rowBehind(d, 'opportunities.new', of, { status: 'won', stagesEntered: joined(talk, quote) }),
      openNoSlips: await rowBehind(d, 'opportunities.new', of, { status: 'open', closeDateSlips: '0' }),
      slipsAndStages: await rowBehind(d, 'opportunities.new', of, { closeDateSlips: '1', stagesEntered: joined(talk, quote) }),
      noRow: await rowBehind(d, 'opportunities.new', of, { closeDateSlips: '7' }),
      valueMetric: await rowBehind(d, 'opportunities.value', of, { closeDateSlips: '2' }),
    }).toEqual({
      wonQuote: listed(c.id),
      openNoSlips: listed(e.id, f.id, n.id),
      slipsAndStages: listed(b.id),
      noRow: listed(),
      valueMetric: listed(a.id),
    });

    const filters: Record<string, string> = {};
    for (const field of REFUSED) {
      const ask = { metric: 'opportunities.new', period: EVER, timeZone: 'UTC', filter: all(of, ON[field]), limit: 5 };
      filters[`records ${field}`] = refusal(await d.call('metrics.records', ask), field);
      filters[`records with a key ${field}`] = refusal(await d.call('metrics.records', { ...ask, key: { closeDateSlips: '2' } }), field);
      filters[`query ${field}`] = refusal(await queryOutcome(d, 'opportunities.new', all(of, ON[field])), field);
      filters[`list ${field}`] = refusal(await d.call('opportunities.list', { filter: ON[field], limit: 1 }), field);
    }
    expect(filters, JSON.stringify(filters)).toEqual(Object.fromEntries(Object.keys(filters).map((k) => [k, 'invalid_input naming it'])));
    const slipped = all(of, { field: 'closeDateSlips', op: 'more_than', value: 0 });
    const ask = { metric: 'opportunities.new', period: EVER, timeZone: 'UTC', filter: slipped, limit: 50 };
    const idsOf = (o: Outcome) => (o.ok ? (o.data as { records: { id: string }[] }).records.map((r) => r.id).sort() : code(o));
    expect({
      records: idsOf(await d.call('metrics.records', ask)),
      withKey: idsOf(await d.call('metrics.records', { ...ask, key: { closeDateSlips: '2' } })),
      query: (await query(d, 'opportunities.new', slipped)).total.value,
      list: ok<{ opportunities: { id: string }[] }>(await d.call('opportunities.list', { filter: slipped }), 'listing the slipped').opportunities.map((o) => o.id).sort(),
    }).toEqual({ records: [a.id, b.id].sort(), withKey: [a.id], query: 2, list: [a.id, b.id].sort() });
  });

  it('a Role that hides the expected close date is refused the closeDateSlips row key as a field it does not have, and still lists by stagesEntered; the same Role with nothing hidden and the Owner list it', async () => {
    const p = await pipeline(h, ['New']);
    const source = fresh('Slipping source');
    const bySource = { field: 'source', op: 'is', value: source };
    const o = await deal(owner(), p, { source, expectedCloseDate: '2044-01-01' });
    for (const day of ['2044-02-01', '2044-03-01']) ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: day }), 'slipping');
    const first = p.stages[0]?.id ?? '';
    const lists = async (d: Driver) => ({ slips: await rowBehind(d, 'opportunities.new', bySource, { closeDateSlips: '2' }), stages: await rowBehind(d, 'opportunities.new', bySource, { stagesEntered: first }) });
    const asOwner = await lists(owner());
    const plain = await asRole(h, 'Sam', { rights: READER }, async () => lists(sam()));
    const hidden = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['expectedCloseDate'] }, async () => {
      const ask = (key: Record<string, string>) => sam().call('metrics.records', { metric: 'opportunities.new', period: EVER, timeZone: 'UTC', filter: bySource, key, limit: 50 });
      const slips = await ask({ closeDateSlips: '2' });
      const missing = await ask({ noSuchField: '2' });
      const both = await ask({ stagesEntered: first, closeDateSlips: '2' });
      const message = slips.ok ? 'ok' : slips.error.message;
      return {
        slips: code(slips),
        both: code(both),
        asMissing: message === (missing.ok ? 'ok' : missing.error.message.replaceAll('noSuchField', 'closeDateSlips')),
        namesIt: message.includes('"closeDateSlips"'),
        notBreakdown: !/cannot be broken down/i.test(message),
        offersHidden: ['expectedCloseDate', 'closeDateLast'].filter((k) => message.includes(k)),
        stages: await rowBehind(sam(), 'opportunities.new', bySource, { stagesEntered: first }),
      };
    });
    expect({ asOwner, plain, hidden }).toEqual({
      asOwner: { slips: listed(o.id), stages: listed(o.id) },
      plain: { slips: listed(o.id), stages: listed(o.id) },
      hidden: { slips: 'invalid_input', both: 'invalid_input', asMissing: true, namesIt: true, notBreakdown: true, offersHidden: [], stages: listed(o.id) },
    });
  });

  it('a figure the Metric does not break down by is refused as a row key, saying the Metric cannot be broken down by it', async () => {
    const p = await pipeline(h, ['New']);
    const w = await deal(owner(), p, { value: { amountMicros: 1_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: w.id, status: 'won', closedOn: plusDays(w.createdAt.slice(0, 10), 6) }), 'winning it six days on');
    const of = pipelineIs(p.id);
    const out: Record<string, string> = {};
    const asks: [string, Record<string, string | null>][] = [
      ['opportunities.new', { daysToWin: '6' }],
      ['opportunities.days-to-win', { daysToWin: '6' }],
      ['opportunities.value', { daysToWin: '6', status: 'won' }],
      ['opportunities.weighted-value', { weightedValue: '0' }],
    ];
    for (const [metric, key] of asks) {
      const field = Object.keys(key)[0] ?? '';
      const o = await owner().call('metrics.records', { metric, period: EVER, timeZone: 'UTC', filter: of, key, limit: 5 });
      out[`${metric} ${field}`] = o.ok ? 'ok' : `${code(o)}${o.error.message.includes(`cannot be broken down by "${field}"`) ? ' as no breakdown' : `: ${o.error.message}`}`;
    }
    expect(out).toEqual({
      'opportunities.new daysToWin': 'invalid_input as no breakdown',
      'opportunities.days-to-win daysToWin': 'invalid_input as no breakdown',
      'opportunities.value daysToWin': 'invalid_input as no breakdown',
      'opportunities.weighted-value weightedValue': 'invalid_input as no breakdown',
    });
    expect(await rowBehind(owner(), 'opportunities.value', of, { status: 'won' }), 'guard: a row by a real field lists it').toEqual(listed(w.id));
  });

  it('a row key by a figure never lists an Opportunity of another Sub-account, one assigned to another User for Kim on "assigned to me only", or one in a pipeline limited to others', async () => {
    const p = await pipeline(h, ['New']);
    const first = p.stages[0]?.id ?? '';
    const source = fresh('Shared source');
    const bySource = { field: 'source', op: 'is', value: source };
    const slipped = async (input: Record<string, unknown>) => {
      const o = await deal(owner(), p, { expectedCloseDate: '2045-01-01', ...input });
      for (const day of ['2045-02-01', '2045-03-01']) ok(await owner().call('opportunities.update', { id: o.id, expectedCloseDate: day }), 'slipping');
      return o;
    };
    const hers = await slipped({ source, ownerId: userId(h, 'Kim') });
    const his = await slipped({ source, ownerId: userId(h, 'Sam') });
    const keys = { slips: { closeDateSlips: '2' }, stages: { stagesEntered: first }, both: { closeDateSlips: '2', stagesEntered: first } };
    const read = async (d: Driver, filter: unknown) => ({
      slips: await rowBehind(d, 'opportunities.new', filter, keys.slips),
      stages: await rowBehind(d, 'opportunities.new', filter, keys.stages),
      both: await rowBehind(d, 'opportunities.new', filter, keys.both),
      counted: (await query(d, 'opportunities.new', filter, ['closeDateSlips'])).rows.find((r) => r.key['closeDateSlips'] === '2')?.value ?? 0,
    });
    const kimSees = await asAssigned(h, 'Kim', async () => read(kim(), bySource));
    const ownerSees = await read(owner(), bySource);
    expect({ kimSees, ownerSees }).toEqual({
      kimSees: { slips: listed(hers.id), stages: listed(hers.id), both: listed(hers.id), counted: 1 },
      ownerSees: { slips: listed(hers.id, his.id), stages: listed(hers.id, his.id), both: listed(hers.id, his.id), counted: 2 },
    });
    expect({ mcp: await rowBehind(mcp(), 'opportunities.new', bySource, keys.both), cli: await rowBehind(cli(), 'opportunities.new', bySource, keys.both) }).toEqual({
      mcp: listed(hers.id, his.id),
      cli: listed(hers.id, his.id),
    });

    const limited = await pipeline(h, ['New']);
    const limitedFirst = limited.stages[0]?.id ?? '';
    const secretSource = fresh('Limited source');
    const bySecret = { field: 'source', op: 'is', value: secretSource };
    const secret = await deal(owner(), limited, { source: secretSource, ownerId: userId(h, 'Kim'), expectedCloseDate: '2046-01-01' });
    for (const day of ['2046-02-01', '2046-03-01']) ok(await owner().call('opportunities.update', { id: secret.id, expectedCloseDate: day }), 'slipping');
    ok(await owner().call('pipelines.visibility.set', { id: limited.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
    const samLimited = {
      slips: await rowBehind(sam(), 'opportunities.new', bySecret, { closeDateSlips: '2' }),
      stages: await rowBehind(sam(), 'opportunities.new', bySecret, { stagesEntered: limitedFirst }),
      unfiltered: await rowBehind(sam(), 'opportunities.new', null, { stagesEntered: limitedFirst }),
      noRow: await rowBehind(sam(), 'opportunities.new', bySecret, { closeDateSlips: '99' }),
    };
    expect({ samLimited, owner: await rowBehind(owner(), 'opportunities.new', bySecret, { closeDateSlips: '2' }) }).toEqual({
      samLimited: { slips: listed(), stages: listed(), unfiltered: listed(), noRow: listed() },
      owner: listed(secret.id),
    });

    const acme = [hers.id, his.id, secret.id];
    const inBirch = async (d: Driver) => {
      const bySlips = await rowBehind(d, 'opportunities.new', null, { closeDateSlips: '2' });
      return {
        bySource: await rowBehind(d, 'opportunities.new', bySource, { closeDateSlips: '2' }),
        stages: await rowBehind(d, 'opportunities.new', null, { stagesEntered: first }),
        anyOfAcme: typeof bySlips === 'string' ? bySlips : bySlips.ids.filter((id) => acme.includes(id)),
      };
    };
    expect({ birch: await inBirch(rest(h, 'Birch Admin', 'Birch')), owner: await inBirch(rest(h, OWNER, 'Birch')) }).toEqual({
      birch: { bySource: listed(), stages: listed(), anyOfAcme: [] },
      owner: { bySource: listed(), stages: listed(), anyOfAcme: [] },
    });
  });

  it('a Role that hides the close date cannot break down, filter or list a row by days to win, nor sum it; the same Role with nothing hidden sums it, and nobody breaks down by it', async () => {
    const p = await pipeline(h, ['New']);
    const w = await deal(owner(), p, { value: { amountMicros: 1_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: w.id, status: 'won', closedOn: plusDays(w.createdAt.slice(0, 10), 6) }), 'winning it six days on');
    const of = pipelineIs(p.id);
    const base = { period: EVER, timeZone: 'UTC', filter: of };
    const probe = async (d: Driver) => ({
      newBy: refusal(await queryOutcome(d, 'opportunities.new', of, ['daysToWin']), 'daysToWin'),
      valueBy: refusal(await queryOutcome(d, 'opportunities.value', of, ['daysToWin']), 'daysToWin'),
      rowKey: refusal(await d.call('metrics.records', { ...base, metric: 'opportunities.new', key: { daysToWin: '6' } }), 'daysToWin'),
      filter: refusal(await queryOutcome(d, 'opportunities.new', all(of, ON.daysToWin)), 'daysToWin'),
    });
    const asOwner = { ...(await probe(owner())), sum: (await query(owner(), 'opportunities.days-to-win', of)).total.value };
    const plain = await asRole(h, 'Sam', { rights: READER }, async () => ({ ...(await probe(sam())), sum: (await query(sam(), 'opportunities.days-to-win', of)).total.value }));
    const hidden = await asRole(h, 'Sam', { rights: READER, hiddenFields: ['closedOn'] }, async () => {
      const sum = await queryOutcome(sam(), 'opportunities.days-to-win', of);
      return {
        ...(await probe(sam())),
        sum: [code(sum), /hides/i.test(said(sum))],
        cliBy: refusal(await cli('Sam').call('metrics.query', { ...base, metric: 'opportunities.new', breakdowns: ['daysToWin'] }), 'daysToWin'),
      };
    });
    const no = 'invalid_input naming it';
    expect({ asOwner, plain, hidden }).toEqual({
      asOwner: { newBy: no, valueBy: no, rowKey: no, filter: no, sum: 6 },
      plain: { newBy: no, valueBy: no, rowKey: no, filter: no, sum: 6 },
      hidden: { newBy: no, valueBy: no, rowKey: no, filter: no, sum: ['forbidden', true], cliBy: no },
    });
  });
});

describe("Opportunities' migration 0009 over Opportunities whose close date moved before it", () => {
  const MIGRATION = path.join(workspaceRoot(), 'packages/modules/opportunities/migrations/0009_close_date_slips.sql');
  const backfill = async (): Promise<void> => {
    const sql = readFileSync(MIGRATION, 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    const updates = sql
      .split(';')
      .map((s) => s.trim())
      .filter((s) => /^UPDATE\b/i.test(s));
    expect(updates.length, 'the migration backfills with two UPDATE statements').toBe(2);
    for (const statement of updates) await h.pools.migrator.query(statement);
  };
  const asBefore = async (ids: readonly string[]) => {
    await h.pools.migrator.query('UPDATE opportunities SET close_date_slips = 0, close_date_last = NULL WHERE id = ANY ($1::uuid[])', [[...ids]]);
  };
  const kept = async (id: string) =>
    (await h.pools.migrator.query<{ slips: number; last: string | null }>("SELECT close_date_slips AS slips, to_char(close_date_last, 'YYYY-MM-DD') AS last FROM opportunities WHERE id = $1", [id])).rows[0];

  it('counts two slips for an Opportunity whose date moved later twice, none for an undone slip or an earlier date, and the forecast reads them', async () => {
    const p = await pipeline(h, ['New']);
    const twice = await deal(owner(), p, { expectedCloseDate: '2043-01-10' });
    for (const day of ['2043-02-10', '2043-03-10']) ok(await owner().call('opportunities.update', { id: twice.id, expectedCloseDate: day }), 'slipping');
    const undone = await deal(owner(), p, { expectedCloseDate: '2043-01-10' });
    ok(await owner().call('opportunities.update', { id: undone.id, expectedCloseDate: '2043-02-10' }), 'slipping');
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', undone.id)), 'undoing the slip');
    const earlier = await deal(owner(), p, { expectedCloseDate: '2043-05-10' });
    ok(await owner().call('opportunities.update', { id: earlier.id, expectedCloseDate: '2043-04-10' }), 'pulling it in');
    const viaBulk = await deal(owner(), p, { expectedCloseDate: '2043-01-10' });
    const moved = await bulk(owner(), [viaBulk.id], { type: 'update', field: 'expectedCloseDate', value: '2043-06-01' });
    expect(moved.job?.done, said(moved.started)).toBe(1);
    ok(await owner().call('opportunities.update', { id: viaBulk.id, expectedCloseDate: '2043-07-01' }), 'slipping it again singly');
    const ids = [twice.id, undone.id, earlier.id, viaBulk.id];
    const live = await Promise.all(ids.map(kept));
    await asBefore(ids);
    await backfill();
    const migrated = await Promise.all(ids.map(kept));
    const f = await forecastOf(owner(), p.id);
    const slips = Object.fromEntries([...f.atRisk.high.opportunities, ...f.atRisk.medium.opportunities].map((x) => [x.id, x.slips]));
    const rows = (await query(owner(), 'opportunities.new', pipelineIs(p.id), ['closeDateSlips'])).rows.map((r) => [r.key['closeDateSlips'], r.value]).sort();
    expect({ live, migrated }).toEqual({
      live: [
        { slips: 2, last: '2043-03-10' },
        { slips: 0, last: '2043-01-10' },
        { slips: 0, last: '2043-04-10' },
        { slips: 2, last: '2043-07-01' },
      ],
      migrated: [
        { slips: 2, last: '2043-03-10' },
        { slips: 0, last: '2043-01-10' },
        { slips: 0, last: '2043-04-10' },
        { slips: 2, last: '2043-07-01' },
      ],
    });
    expect({ slips, rows }).toEqual({
      slips: { [twice.id]: 2, [viaBulk.id]: 2 },
      rows: [
        ['0', 2],
        ['2', 2],
      ],
    });
  });
});
