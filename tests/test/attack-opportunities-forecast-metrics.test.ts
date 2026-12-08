// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, asAssigned, code, contact, entryAbout, fresh, ok, opportunity, pipeline, rest, said, stage, undo, userId, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, b64, bootRecords, drain, job, type JobResult } from './attack-records.ts';
import { merge } from './attack-contacts.ts';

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
const cli = (who = OWNER) => h.as(who, { subAccount: 'Acme' }).driver('cli');
const mcp = (who = OWNER) => h.assistant(who, { subAccount: 'Acme' }).driver('mcp');

const DAY = 86_400_000;
const EVER = { from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' };
const DEFAULT_RISK = { slipsHigh: 2, daysHigh: 14, slipsMedium: 1, daysMedium: 7 };
const DEFAULT_OWNERS = { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false };
const STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;
const TIERS = ['high', 'medium', 'low'] as const;

interface Money {
  amountMicros: number;
  currency: string;
}
interface RiskEntry {
  id: string;
  name: string;
  slips?: number;
  daysInStage: number;
  overdue?: boolean;
}
interface Tier {
  count: number;
  value: Money;
  opportunities: RiskEntry[];
}
interface Thresholds {
  slipsHigh: number;
  daysHigh: number;
  slipsMedium: number;
  daysMedium: number;
}
interface Forecast {
  pipelineId: string | null;
  months: { month: string; open: Money; weighted: Money; won: Money }[];
  undated: { open: Money; weighted: Money; opportunityIds: string[] };
  statuses: Record<(typeof STATUSES)[number], { count: number; total: Money }>;
  atRisk: { thresholds: Thresholds; high: Tier; medium: Tier; low: Tier };
}
interface Settings {
  severalOpen: boolean;
  atRisk: Thresholds;
  allowDifferentOwners: boolean;
  ownerFollowsContact: boolean;
  contactOwnerFollows: boolean;
}
type Deal = OpportunityOut & { probability?: number | null; expectedCloseDate?: string | null; stageEnteredAt?: string };
type Pipe = PipelineOut & { ownProbability?: boolean };

const forecastOf = async (d: Driver, pipelineId?: string): Promise<Forecast> =>
  ok<Forecast>(await d.call('opportunities.forecast', pipelineId === undefined ? {} : { pipelineId }), `reading the forecast ${pipelineId ?? 'of every pipeline'}`);

const settingsOf = async (d: Driver): Promise<Settings> => ok<Settings>(await d.call('opportunities.settings.get', {}), 'reading the Opportunities settings');

function weigh(amountMicros: number | bigint, percent: number): bigint {
  const written = String(percent);
  if (!/^\d+(\.\d+)?$/.test(written)) throw new Error(`weigh takes a plain decimal win %, not ${written}`);
  const [whole = '0', places = ''] = written.split('.');
  const scale = 10n ** BigInt(places.length);
  return (BigInt(amountMicros) * BigInt(whole + places) + 50n * scale) / (100n * scale);
}

function tiersOf(f: Forecast, ids?: readonly string[]): Record<(typeof TIERS)[number], string[]> {
  const pick = (t: Tier) => t.opportunities.filter((o) => ids === undefined || ids.includes(o.id)).map((o) => o.id);
  return { high: pick(f.atRisk.high), medium: pick(f.atRisk.medium), low: pick(f.atRisk.low) };
}

function figuresOf(f: Forecast) {
  return {
    months: Object.fromEntries(f.months.map((m) => [m.month, [m.open.amountMicros, m.weighted.amountMicros, m.won.amountMicros]])),
    undated: [f.undated.open.amountMicros, f.undated.weighted.amountMicros],
    undatedIds: [...f.undated.opportunityIds].sort(),
    statuses: Object.fromEntries(STATUSES.map((s) => [s, [f.statuses[s].count, f.statuses[s].total.amountMicros]])),
    risk: Object.fromEntries(TIERS.map((t) => [t, [f.atRisk[t].count, f.atRisk[t].value.amountMicros]])),
  };
}

function addedUp(list: readonly Forecast[]): ReturnType<typeof figuresOf> {
  const months = new Map<string, [bigint, bigint, bigint]>();
  const undated: [bigint, bigint] = [0n, 0n];
  const ids: string[] = [];
  const statuses = new Map<string, [number, bigint]>(STATUSES.map((s) => [s, [0, 0n]]));
  const risk = new Map<string, [number, bigint]>(TIERS.map((t) => [t, [0, 0n]]));
  for (const f of list) {
    for (const m of f.months) {
      const v = months.get(m.month) ?? [0n, 0n, 0n];
      months.set(m.month, [v[0] + BigInt(m.open.amountMicros), v[1] + BigInt(m.weighted.amountMicros), v[2] + BigInt(m.won.amountMicros)]);
    }
    undated[0] += BigInt(f.undated.open.amountMicros);
    undated[1] += BigInt(f.undated.weighted.amountMicros);
    ids.push(...f.undated.opportunityIds);
    for (const s of STATUSES) {
      const v = statuses.get(s) ?? [0, 0n];
      statuses.set(s, [v[0] + f.statuses[s].count, v[1] + BigInt(f.statuses[s].total.amountMicros)]);
    }
    for (const t of TIERS) {
      const v = risk.get(t) ?? [0, 0n];
      risk.set(t, [v[0] + f.atRisk[t].count, v[1] + BigInt(f.atRisk[t].value.amountMicros)]);
    }
  }
  return {
    months: Object.fromEntries([...months.entries()].map(([m, v]) => [m, v.map(Number)])),
    undated: undated.map(Number),
    undatedIds: ids.sort(),
    statuses: Object.fromEntries([...statuses.entries()].map(([s, v]) => [s, [v[0], Number(v[1])]])),
    risk: Object.fromEntries([...risk.entries()].map(([t, v]) => [t, [v[0], Number(v[1])]])),
  };
}

async function freshPlace(currency = 'USD'): Promise<{ id: string; d: Driver }> {
  const made = ok<{ id: string }>(
    await rest(h, OWNER, null).call('clients.create', { name: fresh('Lakeside Roofing'), timeZone: 'America/New_York', country: 'US', currency }),
    'adding a Sub-account',
  );
  const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
  return { id: made.id, d };
}

async function weighted(d: Driver, stages: [string, number | null][]): Promise<Pipe> {
  return ok<Pipe>(await d.call('pipelines.create', { name: fresh('Forecast'), stages: stages.map(([name, probability]) => (probability === null ? { name } : { name, probability })) }), 'making a weighted pipeline');
}

async function deal(p: PipelineOut, input: Record<string, unknown>, d: Driver = owner()): Promise<Deal> {
  return opportunity(h, p, input, d);
}

async function setDate(id: string, expectedCloseDate: string | null, d: Driver = owner()): Promise<void> {
  ok(await d.call('opportunities.update', { id, expectedCloseDate }), `setting the close date of ${id} to ${String(expectedCloseDate)}`);
}

async function dates(id: string, ...each: (string | null)[]): Promise<void> {
  for (const day of each) await setDate(id, day);
}

async function bulk(d: Driver, ids: readonly string[], action: Record<string, unknown>): Promise<{ started: Outcome; job: JobResult | null }> {
  const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids }, action });
  await drain(h);
  return { started, job: started.ok ? await job(d, (started.data as { id: string }).id) : null };
}

const entryIdOf = (outcome: Outcome, what: string) => ok<{ entryId: string }>(outcome, what).entryId;

async function newestIn(subAccountId: string, action: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [subAccountId, action]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`no ${action} entry`);
  return id;
}

async function entriesIn(subAccountId: string): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [subAccountId])).rows[0]?.n);
}

async function closedEvents(entryId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string | null }>(
    "SELECT record_id FROM outbox_events WHERE activity_id = $1 AND kind = 'business' AND event_type = 'opportunities.closed-changed' ORDER BY seq",
    [entryId],
  );
  return rows.map((r) => r.record_id ?? '').sort();
}

interface ClosedFact {
  rows: number;
  deleted: boolean | null;
  on: string | null;
  status: string | null;
  lostReason: string | null;
  ownerId: string | null;
  contactId: string | null;
}

async function closedFact(id: string): Promise<ClosedFact> {
  const { rows } = await h.pools.admin.query<{ deleted: boolean; on_date: string | null; dims: Record<string, string | null>; contact_id: string | null }>(
    "SELECT deleted, to_char(on_date, 'YYYY-MM-DD') AS on_date, dims, contact_id FROM metric_facts WHERE metric = 'closed' AND id = $1",
    [id],
  );
  const r = rows[0];
  return {
    rows: rows.length,
    deleted: r?.deleted ?? null,
    on: r?.on_date ?? null,
    status: r?.dims['status'] ?? null,
    lostReason: r?.dims['lostReason'] ?? null,
    ownerId: r?.dims['ownerId'] ?? null,
    contactId: r?.contact_id ?? null,
  };
}

interface Closed {
  won: number | null;
  lost: number | null;
  rate: number | null;
}

const pipelineIs = (pipelineId: string) => ({ field: 'pipelineId', op: 'is', value: pipelineId });

async function closedFigures(d: Driver, pipelineId: string): Promise<Closed> {
  const read = async (metric: string) =>
    ok<{ total: { value: number | null } }>(await d.call('metrics.query', { metric, period: EVER, timeZone: 'UTC', filter: pipelineIs(pipelineId) }), `reading ${metric}`).total.value;
  const rate = await read('opportunities.win-rate');
  return { won: (await read('opportunities.won')) ?? 0, lost: (await read('opportunities.lost')) ?? 0, rate: rate === null ? null : Math.round(rate * 1000) / 1000 };
}

async function settled(d: Driver, pipelineId: string, want: Closed): Promise<Closed> {
  const until = Date.now() + 15_000;
  for (;;) {
    const now = await closedFigures(d, pipelineId);
    if (JSON.stringify(now) === JSON.stringify(want) || Date.now() > until) return now;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function factSettled(id: string, want: (f: ClosedFact) => boolean): Promise<ClosedFact> {
  const until = Date.now() + 15_000;
  for (;;) {
    const f = await closedFact(id);
    if (want(f) || Date.now() > until) return f;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const OPPORTUNITY_RIGHTS = { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS, reporting: ['view'] as const };

describe('the forecast of every pipeline', () => {
  it("equals the sum of each pipeline's forecast, each Opportunity weighted by its own pipeline's stage win %, with each status counted", async () => {
    const { d } = await freshPlace();
    const p = await weighted(d, [
      ['New', 10],
      ['Proposal', 55],
    ]);
    const q = await weighted(d, [
      ['Start', 25],
      ['Closing', 85],
    ]);
    const a = await deal(p, { stageId: stage(p, 'New'), value: { amountMicros: 1_000_005 }, expectedCloseDate: '2031-03-10' }, d);
    const b = await deal(p, { stageId: stage(p, 'Proposal'), value: { amountMicros: 3_333_333 }, expectedCloseDate: '2031-03-20' }, d);
    const c = await deal(p, { stageId: stage(p, 'New'), value: { amountMicros: 7 } }, d);
    const e = await deal(q, { stageId: stage(q, 'Start'), value: { amountMicros: 2_000_003 }, expectedCloseDate: '2031-03-05' }, d);
    const g = await deal(q, { stageId: stage(q, 'Closing'), value: { amountMicros: 999_999 } }, d);
    const w = await deal(q, { stageId: stage(q, 'Closing'), value: { amountMicros: 5_000_000 } }, d);
    ok(await d.call('opportunities.status.set', { id: w.id, status: 'won', closedOn: '2031-04-12' }), 'winning one in Q');
    const l = await deal(p, { value: { amountMicros: 4_000_000 } }, d);
    ok(await d.call('opportunities.status.set', { id: l.id, status: 'lost', lostReason: 'Price' }), 'losing one in P');
    const x = await deal(q, { value: { amountMicros: 1_500_000 } }, d);
    ok(await d.call('opportunities.status.set', { id: x.id, status: 'abandoned' }), 'abandoning one in Q');

    const all = await forecastOf(d);
    const each = [await forecastOf(d, p.id), await forecastOf(d, q.id)];
    expect({ all: all.pipelineId, each: each.map((f) => f.pipelineId) }).toEqual({ all: null, each: [p.id, q.id] });
    expect(figuresOf(all), 'every pipeline is the sum of each one').toEqual(addedUp(each));
    const march = [1_000_005 + 3_333_333 + 2_000_003, Number(weigh(1_000_005, 10) + weigh(3_333_333, 55) + weigh(2_000_003, 25)), 0];
    expect(figuresOf(all)).toEqual({
      months: { '2031-03': march, '2031-04': [0, 0, 5_000_000] },
      undated: [7 + 999_999, Number(weigh(7, 10) + weigh(999_999, 85))],
      undatedIds: [c.id, g.id].sort(),
      statuses: { open: [5, 1_000_005 + 3_333_333 + 7 + 2_000_003 + 999_999], won: [1, 5_000_000], lost: [1, 4_000_000], abandoned: [1, 1_500_000] },
      risk: { high: [0, 0], medium: [0, 0], low: [0, 0] },
    });
    expect([a, b, e].every((o) => o.status === 'open')).toBe(true);
  });

  it('weighs a decimal win % on values that are no round number as weigh does, the forecast and opportunities.weighted-value alike', async () => {
    const { d } = await freshPlace();
    const p = await weighted(d, [
      ['Third', 33.333],
      ['Odd', 12.345],
    ]);
    expect([weigh(1_234_567, 33.333), weigh(7_777_777, 12.345)], 'guard: weigh worked by hand').toEqual([411_518n, 960_167n]);
    await deal(p, { stageId: stage(p, 'Third'), value: { amountMicros: 1_234_567 }, expectedCloseDate: '2036-04-04' }, d);
    await deal(p, { stageId: stage(p, 'Third'), value: { amountMicros: 1_234_567 } }, d);
    await deal(p, { stageId: stage(p, 'Odd'), value: { amountMicros: 7_777_777 }, expectedCloseDate: '2036-04-05' }, d);
    const f = await forecastOf(d, p.id);
    const metric = ok<{ total: { value: number | null; byCurrency?: { amountMicros: number }[] } }>(
      await d.call('metrics.query', { metric: 'opportunities.weighted-value', period: EVER, timeZone: 'UTC', filter: { all: [pipelineIs(p.id), { field: 'status', op: 'is', value: 'open' }] } }),
      'reading opportunities.weighted-value',
    ).total;
    expect({
      april: f.months.find((m) => m.month === '2036-04')?.weighted.amountMicros,
      undated: f.undated.weighted.amountMicros,
      metric: metric.byCurrency?.[0]?.amountMicros ?? metric.value,
    }).toEqual({ april: 411_518 + 960_167, undated: 411_518, metric: 411_518 * 2 + 960_167 });
  });

  it("leaves out, for Sam, a pipeline limited to Kim (an Opportunity he owns there included), and Sam's figures are the sum of the forecasts he may read", async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const secret = await deal(p, { name: fresh('Limited deal'), value: { amountMicros: 9_999_000 }, expectedCloseDate: '2039-06-01' });
    const samOwns = await deal(p, { ownerId: userId(h, 'Sam'), value: { amountMicros: 1_000 }, expectedCloseDate: '2039-06-02' });
    await deal(q, { value: { amountMicros: 5_000 }, expectedCloseDate: '2039-06-03' });
    await dates(secret.id, '2039-06-10', '2039-06-20');
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting P to Kim');

    const june = (f: Forecast) => f.months.find((m) => m.month === '2039-06')?.open.amountMicros ?? 0;
    const seen = {
      sam: june(await forecastOf(sam())),
      kim: june(await forecastOf(kim())),
      admin: june(await forecastOf(rest(h, 'Acme Admin'))),
    };
    expect(seen).toEqual({ sam: 5_000, kim: 9_999_000 + 1_000 + 5_000, admin: 9_999_000 + 1_000 + 5_000 });
    const samAll = await forecastOf(sam());
    expect(samAll.atRisk.high.opportunities.map((o) => o.id)).not.toContain(secret.id);
    expect(code(await sam().call('opportunities.forecast', { pipelineId: p.id }))).toBe('not_found');
    const listed = ok<{ pipelines: { id: string }[] }>(await sam().call('pipelines.list', {}), 'Sam listing pipelines').pipelines;
    expect(listed.map((x) => x.id)).not.toContain(p.id);
    const each: Forecast[] = [];
    for (const x of listed) each.push(await forecastOf(sam(), x.id));
    expect(figuresOf(samAll), "Sam's forecast of every pipeline is the sum of each one he may read").toEqual(addedUp(each));
    expect(samOwns.ownerId).toBe(userId(h, 'Sam'));
  });

  it('never counts another Sub-account: a Birch User and the Owner working in Birch see none of an Acme Opportunity, and are refused an Acme pipeline', async () => {
    const p = await pipeline(h);
    const birch = [rest(h, 'Birch Admin', 'Birch'), rest(h, OWNER, 'Birch')];
    const before: unknown[] = [];
    for (const d of birch) before.push(figuresOf(await forecastOf(d)));
    const a = await deal(p, { value: { amountMicros: 7_777 }, expectedCloseDate: '2038-11-11' });
    await dates(a.id, '2038-11-20', '2038-11-25');
    const after: unknown[] = [];
    const refused: string[] = [];
    for (const d of birch) {
      after.push(figuresOf(await forecastOf(d)));
      refused.push(code(await d.call('opportunities.forecast', { pipelineId: p.id })));
    }
    expect(after).toEqual(before);
    expect(refused).toEqual(['not_found', 'not_found']);
    expect((await forecastOf(owner())).months.some((m) => m.month === '2038-11')).toBe(true);
  });

  it('is refused to a Role that hides the value, for every pipeline and for one, over REST and the CLI', async () => {
    const p = await pipeline(h);
    await deal(p, { value: { amountMicros: 3_000_000 } });
    const codes = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['value'] }, async () => {
      const out: string[] = [];
      for (const d of [sam(), cli('Sam')]) {
        out.push(code(await d.call('opportunities.forecast', {})));
        out.push(code(await d.call('opportunities.forecast', { pipelineId: p.id })));
      }
      return out;
    });
    expect(codes).toEqual(['forbidden', 'forbidden', 'forbidden', 'forbidden']);
  });

  it('sums exactly past 2^53 micros, across pipelines and statuses', async () => {
    const { d } = await freshPlace();
    const p = await weighted(d, [['New', 50]]);
    const q = await weighted(d, [['New', 33]]);
    const amounts: [Pipe, number][] = [
      [p, Number.MAX_SAFE_INTEGER],
      [p, 1],
      [q, 1],
      [q, Number.MAX_SAFE_INTEGER],
      [q, 3],
    ];
    for (const [x, amountMicros] of amounts) await deal(x, { value: { amountMicros } }, d);
    const all = await forecastOf(d);
    const exact = amounts.reduce((n, [, a]) => n + BigInt(a), 0n);
    const weightedExact = amounts.reduce((n, [x, a]) => n + weigh(a, x === p ? 50 : 33), 0n);
    expect({ open: all.undated.open.amountMicros, weighted: all.undated.weighted.amountMicros, status: all.statuses.open.total.amountMicros }).toEqual({
      open: Number(exact),
      weighted: Number(weightedExact),
      status: Number(exact),
    });
  });

  it("labels every figure in the Sub-account's currency after it changed, adding old and new values as they are (nothing converts)", async () => {
    const { id, d } = await freshPlace('USD');
    const p = await weighted(d, [['New', 50]]);
    const usd = await deal(p, { value: { amount: 100 }, expectedCloseDate: '2020-01-01' }, d);
    await h.pools.admin.query("UPDATE client_settings SET currency = 'GBP' WHERE sub_account_id = $1", [id]);
    const gbp = await deal(p, { value: { amount: 50 }, expectedCloseDate: '2020-01-02' }, d);
    expect([usd.value.currency, gbp.value.currency]).toEqual(['USD', 'GBP']);
    const all = await forecastOf(d);
    const labels = new Set([...all.months.flatMap((m) => [m.open.currency, m.weighted.currency, m.won.currency]), all.undated.open.currency, ...STATUSES.map((s) => all.statuses[s].total.currency), ...TIERS.map((t) => all.atRisk[t].value.currency)]);
    expect([...labels]).toEqual(['GBP']);
    expect({ open: all.statuses.open.total.amountMicros, low: all.atRisk.low.value.amountMicros, lowCount: all.atRisk.low.count }).toEqual({ open: 150_000_000, low: 150_000_000, lowCount: 2 });
  });
});

describe('at-risk tiers by close-date slips', () => {
  it('0 slips is no tier, 1 is medium and 2 is high; a first date and an earlier date are no slips; an earlier then later date is one', async () => {
    const p = await pipeline(h);
    const first = await deal(p, {});
    await setDate(first.id, '2040-01-10');
    const one = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(one.id, '2040-02-10', mcp());
    const two = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(two.id, '2040-02-10', cli());
    await setDate(two.id, '2040-03-10', cli());
    const earlier = await deal(p, { expectedCloseDate: '2040-03-10' });
    await setDate(earlier.id, '2040-01-10');
    const back = await deal(p, { expectedCloseDate: '2040-03-10' });
    await dates(back.id, '2040-01-10', '2040-02-10');
    const f = await forecastOf(owner(), p.id);
    expect(tiersOf(f)).toEqual({ high: [two.id], medium: [one.id, back.id].sort((x, y) => x.localeCompare(y)), low: [] });
    const slips = Object.fromEntries([...f.atRisk.high.opportunities, ...f.atRisk.medium.opportunities].map((o) => [o.id, [o.slips, o.overdue]]));
    expect(slips).toEqual({ [two.id]: [2, false], [one.id]: [1, false], [back.id]: [1, false] });
    expect(f.atRisk.thresholds).toEqual(DEFAULT_RISK);
    expect({ cli: figuresOf(await forecastOf(cli(), p.id)), mcp: figuresOf(await forecastOf(mcp(), p.id)) }, 'the CLI and MCP read the same forecast').toEqual({ cli: figuresOf(f), mcp: figuresOf(f) });
  });

  it('an undone slip does not count, and neither does an undo that moves the date later', async () => {
    const p = await pipeline(h);
    const slipped = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(slipped.id, '2040-02-10');
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', slipped.id)), 'undoing the slip');
    const pulledIn = await deal(p, { expectedCloseDate: '2040-02-10' });
    await setDate(pulledIn.id, '2040-01-10');
    ok(await undo(owner(), await entryAbout(h, 'opportunities.update', pulledIn.id)), 'undoing the earlier date, which moves it later again');
    const now = ok<Deal>(await owner().call('opportunities.get', { id: pulledIn.id }), 'reading it').expectedCloseDate;
    expect(now).toBe('2040-02-10');
    const f = await forecastOf(owner(), p.id);
    expect(tiersOf(f)).toEqual({ high: [], medium: [], low: [] });
  });

  it("an undo refused as a conflict leaves the slip, which still holds, counted", async () => {
    const p = await pipeline(h);
    const o = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(o.id, '2040-02-10');
    const slipEntry = await entryAbout(h, 'opportunities.update', o.id);
    ok(await owner().call('opportunities.update', { id: o.id, name: fresh('Renamed') }), 'renaming it');
    const undone = await undo(owner(), slipEntry);
    const date = ok<Deal>(await owner().call('opportunities.get', { id: o.id }), 'reading it').expectedCloseDate;
    const f = await forecastOf(owner(), p.id);
    expect({ undone: code(undone), date, slips: f.atRisk.medium.opportunities.find((x) => x.id === o.id)?.slips }).toEqual({ undone: 'invalid_input', date: '2040-02-10', slips: 1 });
  });

  it('regression: undoing the undo of a slip puts the later date back with its slip counted again', async () => {
    const p = await pipeline(h);
    const o = await deal(p, { expectedCloseDate: '2040-01-10' });
    await setDate(o.id, '2040-02-10');
    const undoEntry = entryIdOf(await undo(owner(), await entryAbout(h, 'opportunities.update', o.id)), 'undoing the slip');
    ok(await undo(owner(), undoEntry), 'undoing the undo');
    const date = ok<Deal>(await owner().call('opportunities.get', { id: o.id }), 'reading it').expectedCloseDate;
    expect(date, 'the later date is back').toBe('2040-02-10');
    const f = await forecastOf(owner(), p.id);
    expect(f.atRisk.medium.opportunities.find((x) => x.id === o.id)?.slips).toBe(1);
  });

  it('a bulk close-date change counts one slip for each Opportunity it moves later, and none for one that had no date', async () => {
    const p = await pipeline(h);
    const dated = [await deal(p, { expectedCloseDate: '2040-01-10' }), await deal(p, { expectedCloseDate: '2040-01-20' }), await deal(p, { expectedCloseDate: '2040-01-30' })];
    const undated = await deal(p, {});
    const ids = [...dated.map((o) => o.id), undated.id];
    const once = await bulk(owner(), ids, { type: 'update', field: 'expectedCloseDate', value: '2040-05-01' });
    expect({ done: once.job?.done, failed: once.job?.failed }, said(once.started)).toEqual({ done: 4, failed: 0 });
    const afterOne = tiersOf(await forecastOf(owner(), p.id));
    const twice = await bulk(owner(), ids, { type: 'update', field: 'expectedCloseDate', value: '2040-06-01' });
    expect(twice.job?.done).toBe(4);
    const afterTwo = await forecastOf(owner(), p.id);
    const sorted = (list: string[]) => [...list].sort((x, y) => x.localeCompare(y));
    expect({ afterOne: { ...afterOne, medium: sorted(afterOne.medium) }, afterTwo: { high: sorted(tiersOf(afterTwo).high), medium: tiersOf(afterTwo).medium } }).toEqual({
      afterOne: { high: [], medium: sorted(dated.map((o) => o.id)), low: [] },
      afterTwo: { high: sorted(dated.map((o) => o.id)), medium: [undated.id] },
    });
    expect(Object.fromEntries(afterTwo.atRisk.high.opportunities.map((o) => [o.id, o.slips]))).toEqual(Object.fromEntries(dated.map((o) => [o.id, 2])));
  });

  it('regression: clearing the expected close date and then setting a later one counts one slip', async () => {
    const p = await pipeline(h);
    const o = await deal(p, { expectedCloseDate: '2040-01-10' });
    await dates(o.id, null, '2040-03-10');
    const f = await forecastOf(owner(), p.id);
    expect(f.atRisk.medium.opportunities.find((x) => x.id === o.id)?.slips).toBe(1);
  });

  it('low is an Opportunity whose expected close date passed and that meets no other threshold; each tier counts, totals and names its first five, worst first', async () => {
    const p = await pipeline(h);
    const overdue = await deal(p, { value: { amountMicros: 11 }, expectedCloseDate: '2020-01-01' });
    const overdueSlipped = await deal(p, { value: { amountMicros: 13 }, expectedCloseDate: '2020-01-01' });
    await setDate(overdueSlipped.id, '2020-02-01');
    await deal(p, { value: { amountMicros: 17 }, expectedCloseDate: '2041-01-01' });
    const worst = await deal(p, { value: { amountMicros: 1 }, expectedCloseDate: '2040-01-01' });
    await dates(worst.id, '2040-02-01', '2040-03-01', '2040-04-01');
    const high: Deal[] = [];
    for (const amountMicros of [10, 60, 20, 50, 30, 40]) {
      const o = await deal(p, { value: { amountMicros }, expectedCloseDate: '2040-01-01' });
      await dates(o.id, '2040-02-01', '2040-03-01');
      high.push(o);
    }
    const f = await forecastOf(owner(), p.id);
    const byAmount = (n: number) => high.find((o) => o.value.amountMicros === n)?.id;
    expect({ count: f.atRisk.high.count, value: f.atRisk.high.value.amountMicros, names: f.atRisk.high.opportunities.map((o) => o.id) }).toEqual({
      count: 7,
      value: 1 + 10 + 60 + 20 + 50 + 30 + 40,
      names: [worst.id, byAmount(60), byAmount(50), byAmount(40), byAmount(30)],
    });
    expect(f.atRisk.high.opportunities[0]).toMatchObject({ id: worst.id, name: worst.name, slips: 3, daysInStage: 0, overdue: false });
    expect({ medium: tiersOf(f).medium, mediumValue: f.atRisk.medium.value.amountMicros, low: tiersOf(f).low, lowValue: f.atRisk.low.value.amountMicros }).toEqual({
      medium: [overdueSlipped.id],
      mediumValue: 13,
      low: [overdue.id],
      lowValue: 11,
    });
    expect(f.atRisk.low.opportunities[0]).toMatchObject({ slips: 0, overdue: true, daysInStage: 0 });
  });

  it('a Role that hides the expected close date is told no slips and no overdue: an Opportunity at risk only by those is in no tier for it', async () => {
    const { d } = await freshPlace();
    const p = await weighted(d, [['New', 10]]);
    const slipped = await deal(p, { expectedCloseDate: '2040-01-01' }, d);
    for (const day of ['2040-02-01', '2040-03-01']) ok(await d.call('opportunities.update', { id: slipped.id, expectedCloseDate: day }), 'slipping');
    const overdue = await deal(p, { expectedCloseDate: '2020-01-01' }, d);
    const seen = tiersOf(await forecastOf(d, p.id));
    expect(seen).toEqual({ high: [slipped.id], medium: [], low: [overdue.id] });
    const q = await pipeline(h, ['New']);
    const a = await deal(q, { expectedCloseDate: '2040-01-01' });
    await dates(a.id, '2040-02-01', '2040-03-01');
    const b = await deal(q, { expectedCloseDate: '2020-01-01' });
    const hidden = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['expectedCloseDate'] }, async () => {
      const f = await forecastOf(sam(), q.id);
      return { counts: TIERS.map((t) => f.atRisk[t].count), ids: tiersOf(f) };
    });
    expect(hidden).toEqual({ counts: [0, 0, 0], ids: { high: [], medium: [], low: [] } });
    expect(tiersOf(await forecastOf(owner(), q.id))).toEqual({ high: [a.id], medium: [], low: [b.id] });
  });

  it("regression: a Role that hides the expected close date is answered the forecast with no months and nothing undated", async () => {
    const p = await pipeline(h, ['New']);
    const o = await deal(p, { value: { amountMicros: 4_000_000 }, expectedCloseDate: '2040-07-15' });
    const answered = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['expectedCloseDate'] }, async () => {
      const read = ok<Deal>(await sam().call('opportunities.get', { id: o.id }), 'Sam reading it');
      expect(read.expectedCloseDate, 'the Role hides the date on the Opportunity itself').toBeUndefined();
      return ok<Partial<Pick<Forecast, 'months' | 'undated'>> & Omit<Forecast, 'months' | 'undated'>>(await sam().call('opportunities.forecast', { pipelineId: p.id }), 'Sam reading the forecast');
    });
    expect({ months: answered.months, undated: answered.undated, open: answered.statuses.open }).toEqual({ months: undefined, undated: undefined, open: { count: 1, total: { amountMicros: 4_000_000, currency: 'USD' } } });
  });

  it('names to Kim, on "assigned to me only", only her own Opportunity at risk, and counts and totals only hers', async () => {
    const p = await pipeline(h);
    const hers = await deal(p, { name: fresh('Kim deal'), ownerId: userId(h, 'Kim'), value: { amountMicros: 2_000 }, expectedCloseDate: '2040-01-01' });
    await dates(hers.id, '2040-02-01', '2040-03-01');
    const theirs: Deal[] = [];
    for (let i = 0; i < 6; i++) {
      const o = await deal(p, { name: fresh('Other deal'), ownerId: userId(h, 'Sam'), value: { amountMicros: 1_000_000 + i }, expectedCloseDate: '2040-01-01' });
      await dates(o.id, '2040-02-01', '2040-03-01');
      theirs.push(o);
    }
    const asKim = await asAssigned(h, 'Kim', async () => {
      const f = await forecastOf(kim(), p.id);
      const all = await forecastOf(kim());
      return {
        count: f.atRisk.high.count,
        value: f.atRisk.high.value.amountMicros,
        names: f.atRisk.high.opportunities.map((o) => o.name),
        others: [...all.atRisk.high.opportunities, ...all.atRisk.medium.opportunities, ...all.atRisk.low.opportunities].filter((o) => theirs.some((t) => t.id === o.id)).length,
      };
    });
    expect(asKim).toEqual({ count: 1, value: 2_000, names: [hers.name], others: 0 });
    const asSam = await forecastOf(sam(), p.id);
    expect({ count: asSam.atRisk.high.count, shown: asSam.atRisk.high.opportunities.length }).toEqual({ count: 7, shown: 5 });
  });
});

describe('at-risk thresholds', () => {
  it('read the defaults; a partial update changes only what it names and moves Opportunities between tiers; medium above high is refused and changes nothing', async () => {
    const { id, d } = await freshPlace();
    expect(await settingsOf(d)).toEqual({ severalOpen: false, atRisk: DEFAULT_RISK, ...DEFAULT_OWNERS });
    const p = await weighted(d, [['New', 10]]);
    const o = await deal(p, { expectedCloseDate: '2040-01-01' }, d);
    for (const day of ['2040-02-01', '2040-03-01']) ok(await d.call('opportunities.update', { id: o.id, expectedCloseDate: day }), 'slipping');
    expect(tiersOf(await forecastOf(d, p.id)).high).toEqual([o.id]);

    const changed = ok<Partial<Settings>>(await d.call('opportunities.settings.update', { atRisk: { slipsHigh: 3 } }), 'raising slipsHigh to 3');
    expect(changed.atRisk).toEqual({ ...DEFAULT_RISK, slipsHigh: 3 });
    expect(await settingsOf(d)).toEqual({ severalOpen: false, atRisk: { ...DEFAULT_RISK, slipsHigh: 3 }, ...DEFAULT_OWNERS });
    const moved = await forecastOf(d, p.id);
    expect({ tiers: tiersOf(moved), thresholds: moved.atRisk.thresholds }).toEqual({ tiers: { high: [], medium: [o.id], low: [] }, thresholds: { ...DEFAULT_RISK, slipsHigh: 3 } });

    ok(await d.call('opportunities.settings.update', { severalOpen: true }), 'allowing several open');
    expect(await settingsOf(d), 'severalOpen alone leaves the thresholds').toEqual({ severalOpen: true, atRisk: { ...DEFAULT_RISK, slipsHigh: 3 }, ...DEFAULT_OWNERS });

    const entries = await entriesIn(id);
    const refused = [
      code(await d.call('opportunities.settings.update', { atRisk: { slipsMedium: 4 } })),
      code(await d.call('opportunities.settings.update', { atRisk: { daysMedium: 15 } })),
      code(await d.call('opportunities.settings.update', { atRisk: { daysHigh: 6 } })),
      code(await d.call('opportunities.settings.update', { atRisk: { slipsHigh: 0 } })),
      code(await d.call('opportunities.settings.update', {})),
    ];
    expect(refused).toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
    expect({ settings: await settingsOf(d), entries: await entriesIn(id) }).toEqual({ settings: { severalOpen: true, atRisk: { ...DEFAULT_RISK, slipsHigh: 3 }, ...DEFAULT_OWNERS }, entries });
    ok(await d.call('opportunities.settings.update', { atRisk: { slipsMedium: 3, daysMedium: 14 } }), 'medium equal to high is allowed');
    expect((await settingsOf(d)).atRisk).toEqual({ slipsHigh: 3, daysHigh: 14, slipsMedium: 3, daysMedium: 14 });
  });

  it('undoing a threshold change puts the thresholds back', async () => {
    const { id, d } = await freshPlace();
    ok(await d.call('opportunities.settings.update', { atRisk: { daysHigh: 30, daysMedium: 10 } }), 'first change');
    const first = await newestIn(id, 'opportunities.settings.update');
    ok(await d.call('opportunities.settings.update', { atRisk: { slipsHigh: 5 } }), 'second change');
    const second = await newestIn(id, 'opportunities.settings.update');
    expect((await settingsOf(d)).atRisk).toEqual({ slipsHigh: 5, daysHigh: 30, slipsMedium: 1, daysMedium: 10 });
    ok(await undo(d, second), 'undoing the second change');
    expect((await settingsOf(d)).atRisk).toEqual({ ...DEFAULT_RISK, daysHigh: 30, daysMedium: 10 });
    ok(await undo(d, first), 'undoing the first change');
    expect(await settingsOf(d)).toEqual({ severalOpen: false, atRisk: DEFAULT_RISK, ...DEFAULT_OWNERS });
  });

  it('a Role without manage-settings in Opportunities may read but not change or undo them, over REST and the CLI; MCP reads them', async () => {
    const before = await settingsOf(owner());
    const out = {
      read: code(await sam().call('opportunities.settings.get', {})),
      restUpdate: code(await sam().call('opportunities.settings.update', { atRisk: { daysHigh: 99 } })),
      cliUpdate: code(await cli('Sam').call('opportunities.settings.update', { atRisk: { daysHigh: 99 } })),
    };
    expect(out).toEqual({ read: 'ok', restUpdate: 'forbidden', cliUpdate: 'forbidden' });
    expect(await settingsOf(cli())).toEqual(before);
    expect(await settingsOf(mcp())).toEqual(before);
    ok(await owner().call('opportunities.settings.update', { atRisk: { daysHigh: before.atRisk.daysHigh + 1 } }), 'the Owner changing Acme');
    const entry = await newestIn(h.world.subAccount('Acme').id, 'opportunities.settings.update');
    const samUndo = code(await undo(sam(), entry));
    ok(await undo(owner(), entry), 'the Owner undoing it');
    expect({ samUndo, acme: await settingsOf(owner()) }).toEqual({ samUndo: 'forbidden', acme: before });
  });

  it('regression: opportunities.settings.update answers the settings as they now hold', async () => {
    const { d } = await freshPlace();
    const answered = ok(await d.call('opportunities.settings.update', { atRisk: { daysHigh: 21 } }), 'changing daysHigh');
    expect(answered).toEqual(await settingsOf(d));
  });
});

describe("an Opportunity's own win %", () => {
  it('is set on create and upsert, changed and cleared on update over REST, the CLI and MCP, and refused outside 0 to 100', async () => {
    const p = await pipeline(h);
    const made = await deal(p, { probability: 30 });
    expect(made.probability).toBe(30);
    const c = await contact(h);
    const upserted = ok<{ opportunity: Deal }>(await owner().call('opportunities.upsert', { pipelineId: p.id, contactId: c.id, name: fresh('Upserted'), probability: 40 }), 'upserting').opportunity;
    expect(upserted.probability).toBe(40);
    const viaCli = ok<Deal>(await cli().call('opportunities.update', { id: made.id, probability: 80 }), 'changing it over the CLI');
    expect(viaCli.probability).toBe(80);
    const viaMcp = ok<Deal>(await mcp().call('opportunities.update', { id: made.id, probability: null }), 'clearing it over MCP');
    expect(viaMcp.probability).toBeNull();
    const bad = [101, -1, 50.5, '50'];
    const codes: string[] = [];
    for (const probability of bad) {
      codes.push(code(await owner().call('opportunities.create', { name: fresh('Bad'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: (await contact(h)).id, probability })));
      codes.push(code(await owner().call('opportunities.update', { id: made.id, probability })));
    }
    expect(codes).toEqual(bad.flatMap(() => ['invalid_input', 'invalid_input']));
    expect(ok<Deal>(await owner().call('opportunities.get', { id: made.id }), 'reading it').probability).toBeNull();
    ok(await owner().call('opportunities.update', { id: made.id, probability: 0 }), 'setting 0');
    expect(ok<Deal>(await owner().call('opportunities.get', { id: made.id }), 'reading it').probability).toBe(0);
  });

  it("weighs the forecast only where the pipeline uses it: off, every Opportunity weighs by its stage; on, by its own (0 included), its stage's where it has none; undo turns it off again", async () => {
    const { id, d } = await freshPlace();
    const p = await weighted(d, [['New', 10]]);
    const q = await weighted(d, [['New', 10]]);
    const own90 = await deal(p, { value: { amountMicros: 1_000_000 }, probability: 90 }, d);
    await deal(p, { value: { amountMicros: 1_000_000 } }, d);
    await deal(p, { value: { amountMicros: 1_000_000 }, probability: 0 }, d);
    await deal(q, { value: { amountMicros: 1_000_000 }, probability: 90 }, d);
    const undatedWeighted = async (pipelineId?: string) => (await forecastOf(d, pipelineId)).undated.weighted.amountMicros;
    expect({ p: await undatedWeighted(p.id), all: await undatedWeighted() }).toEqual({ p: 300_000, all: 400_000 });
    const on = ok<Pipe>(await d.call('pipelines.update', { id: p.id, ownProbability: true }), 'using own win % in P');
    expect(on.ownProbability).toBe(true);
    expect(ok<Pipe>(await d.call('pipelines.get', { id: p.id }), 'reading P').ownProbability).toBe(true);
    expect({ p: await undatedWeighted(p.id), q: await undatedWeighted(q.id), all: await undatedWeighted() }).toEqual({ p: 900_000 + 100_000 + 0, q: 100_000, all: 1_000_000 + 100_000 });
    ok(await d.call('opportunities.update', { id: own90.id, probability: null }), 'clearing its own win %');
    expect(await undatedWeighted(p.id)).toBe(100_000 + 100_000 + 0);
    ok(await undo(d, await newestIn(id, 'opportunities.update')), 'undoing the clear');
    ok(await undo(d, await newestIn(id, 'pipelines.update')), 'undoing the choice');
    expect({ flag: ok<Pipe>(await d.call('pipelines.get', { id: p.id }), 'reading P').ownProbability, p: await undatedWeighted(p.id) }).toEqual({ flag: false, p: 300_000 });
  });

  it('leaves the forecast refused to a Role that hides the value, own win % or not', async () => {
    const p = await pipeline(h);
    ok(await owner().call('pipelines.update', { id: p.id, ownProbability: true }), 'using own win %');
    await deal(p, { value: { amountMicros: 1_000_000 }, probability: 70 });
    const codes = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['value'] }, async () => [
      code(await sam().call('opportunities.forecast', { pipelineId: p.id })),
      code(await sam().call('opportunities.forecast', {})),
    ]);
    expect(codes).toEqual(['forbidden', 'forbidden']);
  });
});

describe('won, lost and win rate', () => {
  it('follow a win, a loss, a reopening, the trash, a restore and the undo of a win, each step raising one closed-changed event and keeping one fact', async () => {
    const p = await pipeline(h);
    const a = await deal(p, { value: { amountMicros: 5_000_000 } });
    const b = await deal(p, { value: { amountMicros: 3_000_000 } });
    const steps: { step: string; figures: Closed; events: string[] }[] = [];
    const step = async (name: string, action: string, id: string, call: () => Promise<Outcome>, want: Closed) => {
      const outcome = await call();
      ok(outcome, name);
      const entry = action === 'activity-log.undo' ? entryIdOf(outcome, name) : await entryAbout(h, action, id);
      steps.push({ step: name, figures: await settled(owner(), p.id, want), events: await closedEvents(entry) });
    };
    await step('win A', 'opportunities.status.set', a.id, () => owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-05-05' }), { won: 1, lost: 0, rate: 1 });
    await step('lose B', 'opportunities.status.set', b.id, () => owner().call('opportunities.status.set', { id: b.id, status: 'lost', lostReason: 'Price' }), { won: 1, lost: 1, rate: 0.5 });
    await step('reopen A', 'opportunities.status.set', a.id, () => owner().call('opportunities.status.set', { id: a.id, status: 'open' }), { won: 0, lost: 1, rate: 0 });
    await step('win A again', 'opportunities.status.set', a.id, () => owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-05-06' }), { won: 1, lost: 1, rate: 0.5 });
    await step('trash A', 'opportunities.delete', a.id, () => owner().call('opportunities.delete', { id: a.id }), { won: 0, lost: 1, rate: 0 });
    await step('restore A', 'opportunities.restore', a.id, () => owner().call('opportunities.restore', { id: a.id }), { won: 1, lost: 1, rate: 0.5 });
    await step('reopen B', 'opportunities.status.set', b.id, () => owner().call('opportunities.status.set', { id: b.id, status: 'open' }), { won: 1, lost: 0, rate: 1 });
    await step('win B', 'opportunities.status.set', b.id, () => owner().call('opportunities.status.set', { id: b.id, status: 'won', closedOn: '2012-05-07' }), { won: 2, lost: 0, rate: 1 });
    const winB = await entryAbout(h, 'opportunities.status.set', b.id);
    await step('undo the win of B', 'activity-log.undo', b.id, () => undo(owner(), winB), { won: 1, lost: 0, rate: 1 });
    expect(steps).toEqual([
      { step: 'win A', figures: { won: 1, lost: 0, rate: 1 }, events: [a.id] },
      { step: 'lose B', figures: { won: 1, lost: 1, rate: 0.5 }, events: [b.id] },
      { step: 'reopen A', figures: { won: 0, lost: 1, rate: 0 }, events: [a.id] },
      { step: 'win A again', figures: { won: 1, lost: 1, rate: 0.5 }, events: [a.id] },
      { step: 'trash A', figures: { won: 0, lost: 1, rate: 0 }, events: [a.id] },
      { step: 'restore A', figures: { won: 1, lost: 1, rate: 0.5 }, events: [a.id] },
      { step: 'reopen B', figures: { won: 1, lost: 0, rate: 1 }, events: [b.id] },
      { step: 'win B', figures: { won: 2, lost: 0, rate: 1 }, events: [b.id] },
      { step: 'undo the win of B', figures: { won: 1, lost: 0, rate: 1 }, events: [b.id] },
    ]);
    expect([(await closedFact(a.id)).rows, (await closedFact(b.id)).rows]).toEqual([1, 1]);
    expect(await closedFact(a.id)).toMatchObject({ deleted: false, on: '2012-05-06', status: 'won' });
  });

  it("raise no closed-changed event for a won Opportunity's rename, value edit or move to another stage of its pipeline", async () => {
    const p = await pipeline(h);
    const a = await deal(p, { value: { amountMicros: 1_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-06-01' }), 'winning');
    const raised: Record<string, string[]> = {};
    ok(await owner().call('opportunities.update', { id: a.id, name: fresh('Renamed') }), 'renaming');
    raised['rename'] = await closedEvents(await entryAbout(h, 'opportunities.update', a.id));
    ok(await owner().call('opportunities.update', { id: a.id, value: { amountMicros: 2_000_000 } }), 'editing the value');
    raised['value'] = await closedEvents(await entryAbout(h, 'opportunities.update', a.id));
    ok(await owner().call('opportunities.move', { id: a.id, stageId: stage(p, 'Proposal') }), 'moving');
    raised['move'] = await closedEvents(await entryAbout(h, 'opportunities.move', a.id));
    expect(raised).toEqual({ rename: [], value: [], move: [] });
    expect(await settled(owner(), p.id, { won: 1, lost: 0, rate: 1 })).toEqual({ won: 1, lost: 0, rate: 1 });
  });

  it('a Contact merge moving a won and a lost Opportunity to the kept Contact keeps both counted once, and its undo puts their Contacts back', async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const kept = await contact(h);
    const gone = await contact(h);
    const a = await deal(p, { contactId: kept.id, value: { amountMicros: 1_000_000 } });
    const b = await deal(p, { contactId: gone.id, value: { amountMicros: 2_000_000 } });
    const c = await deal(q, { contactId: gone.id, value: { amountMicros: 3_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-07-01' }), 'winning A');
    ok(await owner().call('opportunities.status.set', { id: b.id, status: 'lost', lostReason: 'Timing' }), 'losing B');
    ok(await owner().call('opportunities.status.set', { id: c.id, status: 'won', closedOn: '2012-07-02' }), 'winning C');
    expect(await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 })).toEqual({ won: 1, lost: 1, rate: 0.5 });
    await merge(owner(), kept.id, gone.id);
    const entry = await entryAbout(h, 'contacts.merge.apply', b.id);
    const events = await closedEvents(entry);
    const moved = [await factSettled(b.id, (f) => f.contactId === kept.id), await factSettled(c.id, (f) => f.contactId === kept.id)];
    const afterMerge = { p: await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }), q: await settled(owner(), q.id, { won: 1, lost: 0, rate: 1 }) };
    ok(await undo(owner(), entry), 'undoing the merge');
    const back = [await factSettled(b.id, (f) => f.contactId === gone.id), await factSettled(c.id, (f) => f.contactId === gone.id)];
    expect({
      events,
      moved: moved.map((f) => [f.contactId, f.rows, f.deleted]),
      afterMerge,
      back: back.map((f) => f.contactId),
      afterUndo: await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }),
    }).toEqual({
      events: [b.id, c.id].sort(),
      moved: [
        [kept.id, 1, false],
        [kept.id, 1, false],
      ],
      afterMerge: { p: { won: 1, lost: 1, rate: 0.5 }, q: { won: 1, lost: 0, rate: 1 } },
      back: [gone.id, gone.id],
      afterUndo: { won: 1, lost: 1, rate: 0.5 },
    });
  });

  it('a bulk win, a bulk loss and its undo count each Opportunity once, with one closed-changed event each', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await deal(p, { value: { amountMicros: (i + 1) * 1_000_000 } })).id);
    const sorted = [...ids].sort();
    const won = await bulk(owner(), ids, { type: 'update', field: 'status', value: { status: 'won' } });
    expect(won.job?.done, said(won.started)).toBe(3);
    const wonEntry = await entryAbout(h, 'records.bulk.start', ids[0] ?? '');
    const afterWin = { figures: await settled(owner(), p.id, { won: 3, lost: 0, rate: 1 }), events: await closedEvents(wonEntry) };
    const lost = await bulk(owner(), ids, { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'Price' } });
    expect(lost.job?.done).toBe(3);
    const lostEntry = await entryAbout(h, 'records.bulk.start', ids[0] ?? '');
    const afterLoss = { figures: await settled(owner(), p.id, { won: 0, lost: 3, rate: 0 }), events: await closedEvents(lostEntry) };
    const undoEntry = entryIdOf(await undo(owner(), lostEntry), 'undoing the bulk loss');
    const afterUndo = { figures: await settled(owner(), p.id, { won: 3, lost: 0, rate: 1 }), events: await closedEvents(undoEntry) };
    expect({ afterWin, afterLoss, afterUndo }).toEqual({
      afterWin: { figures: { won: 3, lost: 0, rate: 1 }, events: sorted },
      afterLoss: { figures: { won: 0, lost: 3, rate: 0 }, events: sorted },
      afterUndo: { figures: { won: 3, lost: 0, rate: 1 }, events: sorted },
    });
    const facts = await Promise.all(ids.map((id) => closedFact(id)));
    expect(facts.map((f) => [f.rows, f.status, f.deleted])).toEqual(ids.map(() => [1, 'won', false]));
  });

  it("an import of won, lost and open rows counts the closed ones once each, and the import's undo takes them away", async () => {
    const p = await pipeline(h);
    const addr = (w: string) => `${fresh(w).replace(/ /g, '-')}@example.com`;
    const csv = `name,email,status\nWon row,${addr('won')},won\nLost row,${addr('lost')},lost\nOpen row,${addr('open')},open\n`;
    const job = ok<{ added: number }>(
      await owner().call('opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(csv), pipelineId: p.id, mapping: { name: 'name', email: 'email', status: 'status' } }),
      'importing',
    );
    expect(job.added).toBe(3);
    const entry = await newestIn(h.world.subAccount('Acme').id, 'opportunities.import.start');
    const { rows } = await h.pools.admin.query<{ id: string; status: string }>('SELECT id, status FROM opportunities WHERE pipeline_id = $1', [p.id]);
    const closedIds = rows.filter((r) => r.status !== 'open').map((r) => r.id).sort();
    const imported = { figures: await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }), events: await closedEvents(entry) };
    ok(await undo(owner(), entry), 'undoing the import');
    expect({ imported, undone: await settled(owner(), p.id, { won: 0, lost: 0, rate: null }) }).toEqual({
      imported: { figures: { won: 1, lost: 1, rate: 0.5 }, events: closedIds },
      undone: { won: 0, lost: 0, rate: null },
    });
  });

  it('drop a closed Opportunity trashed with its Contact or its pipeline, or in a bulk delete, and count it again once restored', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const viaContact = await deal(p, { contactId: c.id, value: { amountMicros: 1_000_000 } });
    const viaBulk = await deal(p, { value: { amountMicros: 2_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: viaContact.id, status: 'won', closedOn: '2012-08-01' }), 'winning one');
    ok(await owner().call('opportunities.status.set', { id: viaBulk.id, status: 'lost', lostReason: 'Price' }), 'losing one');
    const seen: Closed[] = [await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 })];
    ok(await owner().call('contacts.delete', { id: c.id }), 'trashing the Contact');
    seen.push(await settled(owner(), p.id, { won: 0, lost: 1, rate: 0 }));
    ok(await owner().call('contacts.restore', { id: c.id }), 'restoring the Contact');
    seen.push(await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }));
    await bulk(owner(), [viaBulk.id], { type: 'delete' });
    seen.push(await settled(owner(), p.id, { won: 1, lost: 0, rate: 1 }));
    ok(await owner().call('opportunities.restore', { id: viaBulk.id }), 'restoring the bulk-deleted one');
    seen.push(await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }));
    ok(await owner().call('pipelines.delete', { id: p.id }), 'trashing the pipeline');
    const trashedPipeline = await closedFigures(owner(), p.id).catch(() => null);
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring the pipeline');
    seen.push(await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 }));
    expect({ seen, trashedPipeline }).toEqual({
      seen: [
        { won: 1, lost: 1, rate: 0.5 },
        { won: 0, lost: 1, rate: 0 },
        { won: 1, lost: 1, rate: 0.5 },
        { won: 1, lost: 0, rate: 1 },
        { won: 1, lost: 1, rate: 0.5 },
        { won: 1, lost: 1, rate: 0.5 },
      ],
      trashedPipeline: trashedPipeline === null ? null : { won: 0, lost: 0, rate: null },
    });
  });

  it('count for Kim, on "assigned to me only", only her own; the Owner counts every one', async () => {
    const p = await pipeline(h);
    const kimId = userId(h, 'Kim');
    const a = await deal(p, { ownerId: kimId });
    const b = await deal(p, { ownerId: kimId });
    const c = await deal(p, { ownerId: userId(h, 'Sam') });
    const d = await deal(p, { ownerId: userId(h, 'Sam') });
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-09-01' }), 'winning hers');
    ok(await owner().call('opportunities.status.set', { id: b.id, status: 'lost', lostReason: 'Timing' }), 'losing hers');
    ok(await owner().call('opportunities.status.set', { id: c.id, status: 'won', closedOn: '2012-09-02' }), "winning Sam's");
    ok(await owner().call('opportunities.status.set', { id: d.id, status: 'won', closedOn: '2012-09-03' }), "winning Sam's other");
    const all = await settled(owner(), p.id, { won: 3, lost: 1, rate: 0.75 });
    const asKim = await asAssigned(h, 'Kim', async () => {
      const figures = await closedFigures(kim(), p.id);
      const behind = ok<{ records: { kind: string; id: string }[]; count: number }>(
        await kim().call('metrics.records', { metric: 'opportunities.won', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id) }),
        'Kim listing the Records behind won',
      );
      return { figures, count: behind.count };
    });
    expect({ all, asKim }).toEqual({ all: { won: 3, lost: 1, rate: 0.75 }, asKim: { figures: { won: 1, lost: 1, rate: 0.5 }, count: 1 } });
  });

  it('regression: metrics.records on opportunities.won names to Kim, on "assigned to me only", her own Opportunity and no Contact she may not open', async () => {
    const p = await pipeline(h);
    const a = await deal(p, { ownerId: userId(h, 'Kim') });
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-09-11' }), 'winning hers');
    await settled(owner(), p.id, { won: 1, lost: 0, rate: 1 });
    const seen = await asAssigned(h, 'Kim', async () => {
      const behind = ok<{ records: { kind: string; id: string; name: string }[] }>(
        await kim().call('metrics.records', { metric: 'opportunities.won', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id) }),
        'Kim listing the Records behind won',
      ).records;
      const opens: string[] = [];
      for (const r of behind) opens.push(code(await kim().call(r.kind === 'contact' ? 'contacts.get' : 'opportunities.get', { id: r.id })));
      return { listed: behind.map((r) => [r.kind, r.id]), opens };
    });
    expect(seen, 'the one Record listed to Kim is her Opportunity, which she may open').toEqual({ listed: [['opportunity', a.id]], opens: ['ok'] });
  });

  it("regression: a won Opportunity given to another owner counts under its new owner in won broken down by owner", async () => {
    const p = await pipeline(h);
    const kimId = userId(h, 'Kim');
    const samId = userId(h, 'Sam');
    const a = await deal(p, { ownerId: samId });
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-10-01' }), 'winning it');
    await factSettled(a.id, (f) => f.status === 'won');
    ok(await owner().call('records.owner.set', { recordId: a.id, ownerId: kimId }), 'giving it to Kim');
    expect(await closedEvents(await entryAbout(h, 'records.owner.set', a.id)), 'records.owner.set raises no closed-changed event').toEqual([]);
    const mine = await asAssigned(h, 'Kim', () => closedFigures(kim(), p.id));
    const byOwner = async () => {
      const result = ok<{ rows: { key: Record<string, string | null>; value: number | null }[] }>(
        await owner().call('metrics.query', { metric: 'opportunities.won', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id), breakdowns: ['ownerId'] }),
        'breaking won down by owner',
      );
      return Object.fromEntries(result.rows.filter((r) => (r.value ?? 0) > 0).map((r) => [r.key['ownerId'] ?? 'none', r.value]));
    };
    const until = Date.now() + 5_000;
    let rows = await byOwner();
    while (rows[kimId] === undefined && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      rows = await byOwner();
    }
    const named = Object.fromEntries(Object.entries(rows).map(([id, n]) => [id === kimId ? 'Kim' : id === samId ? 'Sam' : id, n]));
    expect(mine, 'Kim counts it, as she now sees it').toEqual({ won: 1, lost: 0, rate: 1 });
    expect(named).toEqual({ Kim: 1 });
  });

  it('refuse a Role that hides the lost reason a breakdown, a filter and a row key by it, and still count lost Opportunities for it', async () => {
    const p = await pipeline(h);
    const a = await deal(p, {});
    const b = await deal(p, {});
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'lost', lostReason: 'Price' }), 'losing A on price');
    ok(await owner().call('opportunities.status.set', { id: b.id, status: 'lost', lostReason: 'Timing' }), 'losing B on timing');
    await settled(owner(), p.id, { won: 0, lost: 2, rate: 0 });
    const ownerRows = ok<{ rows: { key: Record<string, string | null>; value: number | null }[] }>(
      await owner().call('metrics.query', { metric: 'opportunities.lost', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id), breakdowns: ['lostReason'] }),
      'the Owner breaking lost down by reason',
    ).rows;
    expect(Object.fromEntries(ownerRows.map((r) => [r.key['lostReason'] ?? 'none', r.value]))).toEqual({ Price: 1, Timing: 1 });
    const base = { metric: 'opportunities.lost', period: EVER, timeZone: 'UTC' };
    const seen = await asRole(h, 'Kim', { rights: OPPORTUNITY_RIGHTS, hiddenFields: ['lostReason'] }, async () => {
      const out: Record<string, string> = {};
      for (const [surface, d] of [
        ['rest', kim()],
        ['cli', cli('Kim')],
      ] as const) {
        out[`${surface} breakdown`] = code(await d.call('metrics.query', { ...base, filter: pipelineIs(p.id), breakdowns: ['lostReason'] }));
        out[`${surface} filter`] = code(await d.call('metrics.query', { ...base, filter: { all: [pipelineIs(p.id), { field: 'lostReason', op: 'is', value: 'Price' }] } }));
        out[`${surface} records filter`] = code(await d.call('metrics.records', { ...base, filter: { field: 'lostReason', op: 'is', value: 'Price' } }));
        out[`${surface} row key`] = code(await d.call('metrics.records', { ...base, filter: pipelineIs(p.id), key: { lostReason: 'Price' } }));
      }
      const count = ok<{ total: { value: number | null } }>(await kim().call('metrics.query', { ...base, filter: pipelineIs(p.id) }), 'Kim counting lost').total.value;
      const byPipeline = code(await kim().call('metrics.query', { ...base, filter: pipelineIs(p.id), breakdowns: ['pipelineId'] }));
      return { out, count, byPipeline };
    });
    expect(seen).toEqual({
      out: {
        'rest breakdown': 'invalid_input',
        'rest filter': 'invalid_input',
        'rest records filter': 'invalid_input',
        'rest row key': 'invalid_input',
        'cli breakdown': 'invalid_input',
        'cli filter': 'invalid_input',
        'cli records filter': 'invalid_input',
        'cli row key': 'invalid_input',
      },
      count: 2,
      byPipeline: 'ok',
    });
  });

  it("never count another Sub-account's Opportunities: Birch's figures stay as they were when an Acme Opportunity is won", async () => {
    const p = await pipeline(h);
    const birch = rest(h, 'Birch Admin', 'Birch');
    const total = async (d: Driver, metric: string) => ok<{ total: { value: number | null } }>(await d.call('metrics.query', { metric, period: EVER, timeZone: 'UTC' }), `reading ${metric}`).total.value;
    const before = [await total(birch, 'opportunities.won'), await total(birch, 'opportunities.lost'), await total(rest(h, OWNER, 'Birch'), 'opportunities.won')];
    const a = await deal(p, {});
    const b = await deal(p, {});
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'won', closedOn: '2012-11-01' }), 'winning in Acme');
    ok(await owner().call('opportunities.status.set', { id: b.id, status: 'lost', lostReason: 'Price' }), 'losing in Acme');
    await settled(owner(), p.id, { won: 1, lost: 1, rate: 0.5 });
    const after = [await total(birch, 'opportunities.won'), await total(birch, 'opportunities.lost'), await total(rest(h, OWNER, 'Birch'), 'opportunities.won')];
    const filtered = await birch.call('metrics.query', { metric: 'opportunities.won', period: EVER, timeZone: 'UTC', filter: pipelineIs(p.id) });
    const seen = filtered.ok ? ((filtered.data as { total: { value: number | null } }).total.value ?? 0) : code(filtered);
    expect(after).toEqual(before);
    expect([0, 'invalid_input', 'not_found'], `Birch filtering by an Acme pipeline: ${said(filtered)}`).toContain(seen);
  });
});

describe('at-risk tiers by days in a stage', () => {
  it('6 days is no tier, 7 and 13 are medium, 14 is high; a move to another stage starts the count again; a Role hiding the date sees the days without slips or overdue', async () => {
    const p = await pipeline(h);
    const name = (days: number) => fresh(`${days} days`);
    const d14 = await deal(p, { name: name(14) });
    await h.clock.advance(DAY);
    const d13 = await deal(p, { name: name(13) });
    await h.clock.advance(6 * DAY);
    const d7 = await deal(p, { name: name(7) });
    await h.clock.advance(DAY);
    const d6 = await deal(p, { name: name(6) });
    const alsoSix = await deal(p, { name: name(6) });
    await h.clock.advance(6 * DAY);
    const f = await forecastOf(owner(), p.id);
    const days = Object.fromEntries([...f.atRisk.high.opportunities, ...f.atRisk.medium.opportunities, ...f.atRisk.low.opportunities].map((o) => [o.id, o.daysInStage]));
    expect({ tiers: tiersOf(f), days }).toEqual({
      tiers: { high: [d14.id], medium: [d13.id, d7.id], low: [] },
      days: { [d14.id]: 14, [d13.id]: 13, [d7.id]: 7 },
    });
    expect(tiersOf(f, [d6.id, alsoSix.id])).toEqual({ high: [], medium: [], low: [] });
    ok(await owner().call('opportunities.move', { id: d14.id, stageId: stage(p, 'Proposal') }), 'moving the 14-day one on');
    expect(tiersOf(await forecastOf(owner(), p.id)).high).toEqual([]);
    const hidden = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] }, hiddenFields: ['expectedCloseDate'] }, async () => (await forecastOf(sam(), p.id)).atRisk.medium.opportunities);
    expect(hidden.map((o) => Object.keys(o).sort())).toEqual([
      ['daysInStage', 'id', 'name'],
      ['daysInStage', 'id', 'name'],
    ]);
  });
});
