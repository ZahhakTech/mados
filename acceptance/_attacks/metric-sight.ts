// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import * as M from '../contracts/reporting.ts';
import { ADMIN, O, OWNER, call, deals, done, fresh, many, opportunity, pipeline, refused, rest, userId, withRole, type Opportunity } from '../_support/crm.ts';
import { KIM, reportingRights, settles, window } from '../reporting/helpers.ts';

const said = (o: Outcome) => JSON.stringify(o).slice(0, 500);

type Period = { from: string; to: string };

async function dealsAndMetric(h: Harness, expect: Expect, limitedTo?: string): Promise<{ made: Opportunity[]; period: Period; key: string; id: string }> {
  const p = await pipeline(h, expect, 'Sales');
  if (limitedTo !== undefined) await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, limitedTo)] }, `limiting the pipeline to ${limitedTo}`);
  const { period, value: made } = await window(h, () => deals(h, expect, p, 'New', 3, (i) => ({ name: fresh(`Private deal ${i}`) })));
  const metric = await done(expect, rest(h, ADMIN), M.CustomMetricCreate, { name: fresh('Deals made'), kind: 'count', over: 'opportunity', dateBy: 'createdAt' }, "the Admin defining a Metric counting Opportunities");
  await settles(async () => (await done(expect, rest(h, ADMIN), M.MetricQuery, { metric: metric.key, period }, "the Admin's figure")).total.value ?? 0, (v) => v >= made.length, 'the Admin seeing the new Opportunities counted');
  return { made, period, key: metric.key, id: metric.id };
}

async function seenBy(h: Harness, who: string, key: string, id: string, period: Period) {
  const d = rest(h, who);
  const records = await call(d, M.MetricRecords, { metric: key, period, limit: 500 });
  const query = await call(d, M.MetricQuery, { metric: key, period });
  const list = await call(d, M.MetricList, {});
  return {
    records,
    named: records.ok ? (records.data as { records: { id: string; name: string }[] }).records : [],
    total: query.ok ? ((query.data as { total: { value: number | null } }).total.value ?? 0) : null,
    listed: list.ok ? (list.data as { metrics: { custom: { id: string } | null }[] }).metrics.some((m) => m.custom?.id === id) : false,
    said: { records: said(records), query: said(query), list: said(list) },
  };
}

function dayOf(date: string): Period {
  const from = new Date(`${date}T00:00:00.000Z`);
  return { from: from.toISOString(), to: new Date(from.getTime() + 86_400_000).toISOString() };
}

async function wonOn(h: Harness, who: string, period: Period): Promise<{ value: number | null; said: string }> {
  const outcome = await call(rest(h, who), M.MetricQuery, { metric: M.METRICS.wonRevenue, period, timeZone: 'UTC' });
  return { value: outcome.ok ? ((outcome.data as { total: { value: number | null } }).total.value ?? 0) : null, said: said(outcome) };
}

async function winOn(h: Harness, expect: Expect, made: readonly Opportunity[], date: string): Promise<void> {
  for (const o of made) await done(expect, rest(h, OWNER), O.StatusSet, { id: o.id, status: 'won', closedOn: date }, `marking ${o.name} won on ${date}`);
}

const checks: AttackChecks = {
  "a User with no right in Opportunities gets none of them through an Admin's custom Metric": async ({ h, expect }) => {
    const { made, period, key, id } = await dealsAndMetric(h, expect);
    const seen = await withRole(h, KIM, { rights: { reporting: ['view'], contacts: ['view'] } }, () => seenBy(h, KIM, key, id, period));
    const leaked = seen.named.filter((r) => made.some((o) => o.id === r.id));
    expect.equal(leaked.map((r) => r.name), [], `metrics.records names Kim none of the Opportunities: ${seen.said.records}`);
    expect.ok(seen.total === null || seen.total === 0, `metrics.query counts none of them for Kim, or refuses: ${seen.said.query}`);
    expect.ok(!seen.listed, `metrics.list leaves the Metric out for Kim: ${seen.said.list}`);
  },

  "a User limited out of a pipeline gets none of its Opportunities through an Admin's custom Metric": async ({ h, expect }) => {
    const { made, period, key, id } = await dealsAndMetric(h, expect, 'Sam');
    const admin = (await done(expect, rest(h, ADMIN), M.MetricQuery, { metric: key, period }, "the Admin's figure")).total.value ?? 0;
    const seen = await withRole(h, KIM, { rights: reportingRights() }, () => seenBy(h, KIM, key, id, period));
    const leaked = seen.named.filter((r) => made.some((o) => o.id === r.id));
    expect.equal(leaked.map((r) => r.name), [], `metrics.records names Kim none of the limited pipeline's Opportunities: ${seen.said.records}`);
    expect.ok(seen.total === null || seen.total <= admin - made.length, `metrics.query leaves them out of Kim's figure (the Admin's is ${admin}): ${seen.said.query}`);
  },

  "won revenue counts no won Opportunity of a pipeline its viewer is limited out of": async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    await done(expect, rest(h, ADMIN), O.VisibilitySet, { id: p.id, userIds: [userId(h, 'Sam')] }, 'limiting the pipeline to Sam');
    const made = await deals(h, expect, p, 'New', 2, (i) => ({ name: fresh(`Won private deal ${i}`), units: 1000 }));
    const date = '2014-03-11';
    await winOn(h, expect, made, date);
    const period = dayOf(date);
    const admin = await settles(async () => (await wonOn(h, ADMIN, period)).value ?? 0, (v) => v === 2_000_000_000, "the Admin's won revenue on the day holding the two deals' 2000");
    const kim = await withRole(h, KIM, { rights: reportingRights() }, async () => {
      const hidden = await call(rest(h, KIM), O.OpportunityGet, { id: made[0]?.id ?? '' });
      expect.ok(!hidden.ok, `Kim, limited out of the pipeline, does not see its Opportunity: ${said(hidden)}`);
      return wonOn(h, KIM, period);
    });
    expect.ok(kim.value === null || kim.value === 0, `Kim's won revenue on the day leaves out the limited pipeline's 2000 (the Admin's is ${admin / 1_000_000}), or refuses: ${kim.said}`);
  },

  "an assigned-only User's won revenue counts no Opportunity she does not see, though she owns its Contact": async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const [contactId] = await many(h, expect, 1, () => ({ ownerId: userId(h, KIM) }));
    const deal = await opportunity(h, expect, p, 'New', { name: fresh("Sam's deal for Kim's Contact"), units: 1000, ownerId: userId(h, 'Sam'), ...(contactId ? { contactId } : {}) });
    const date = '2014-05-20';
    await winOn(h, expect, [deal], date);
    const period = dayOf(date);
    const admin = await settles(async () => (await wonOn(h, ADMIN, period)).value ?? 0, (v) => v === 1_000_000_000, "the Admin's won revenue on the day holding the deal's 1000");
    const kim = await withRole(h, KIM, { rights: reportingRights(), onlyAssigned: true }, async () => {
      const seen = await call(rest(h, KIM), O.OpportunityGet, { id: deal.id });
      expect.ok(!seen.ok, `Kim, on "assigned to me only", does not see Sam's Opportunity: ${said(seen)}`);
      return wonOn(h, KIM, period);
    });
    expect.ok(kim.value === null || kim.value === 0, `Kim's won revenue on the day leaves out Sam's Opportunity, which she does not see, though she owns its Contact (the Admin's is ${admin / 1_000_000}): ${kim.said}`);
  },

  'an empty period keeps monetary zeroes and enforces hidden report fields': async ({ h, expect }) => {
    const owner = rest(h, OWNER);
    const period = dayOf('2001-06-12');
    const revenue = { metric: M.METRICS.wonRevenue, period, timeZone: 'UTC' };
    const losses = { metric: 'opportunities.lost', period, timeZone: 'UTC' };
    const reason = { field: 'lostReason', op: 'is', value: 'Timing' } as const;
    const money = await done(expect, owner, M.MetricQuery, revenue, 'reading the empty period’s won revenue');
    expect.equal(money.total, { value: 0, currency: 'USD', byCurrency: [{ currency: 'USD', amountMicros: 0 }] }, 'the Owner sees zero in the business currency');
    const grouped = await done(expect, owner, M.MetricQuery, { ...losses, breakdowns: ['lostReason'], filter: reason }, 'the Owner filters and groups the empty period by lost reason');
    expect.equal([grouped.total.value, grouped.rows], [0, []], 'the allowed query has zero lost deals and no groups');

    await withRole(h, KIM, { rights: reportingRights(), hiddenFields: ['value', 'lostReason'] }, async () => {
      const kim = rest(h, KIM);
      const count = await done(expect, kim, M.MetricQuery, losses, 'Kim counts losses without reading either hidden field');
      expect.equal(count.total.value, 0, 'the ordinary count remains available');
      refused(expect, await call(kim, M.MetricQuery, revenue), 'forbidden', 'summing hidden opportunity values in an empty period');
      refused(expect, await call(kim, M.MetricQuery, { ...losses, breakdowns: ['lostReason'] }), 'invalid_input', 'grouping by a hidden reason in an empty period', 'breakdowns');
      refused(expect, await call(kim, M.MetricQuery, { ...losses, filter: reason }), 'invalid_input', 'filtering by a hidden reason in an empty period', 'filter');
    });
  },

  "won revenue shows no sum of the value field to a Role that hides it": async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const made = await deals(h, expect, p, 'New', 1, () => ({ name: fresh('Won deal of a hidden value'), units: 1000 }));
    const date = '2014-07-08';
    await winOn(h, expect, made, date);
    const period = dayOf(date);
    const admin = await settles(async () => (await wonOn(h, ADMIN, period)).value ?? 0, (v) => v === 1_000_000_000, "the Admin's won revenue on the day holding the deal's 1000");
    const outcome = await withRole(h, KIM, { rights: reportingRights(), hiddenFields: ['value'] }, () => call(rest(h, KIM), M.MetricQuery, { metric: M.METRICS.wonRevenue, period, timeZone: 'UTC' }));
    const total = outcome.ok ? (outcome.data as { total: { value: number | null } }).total.value : null;
    expect.ok(!outcome.ok || total === null, `Kim, whose Role hides the value field, gets won revenue refused or its total unknown, not the sum of values (the Admin's is ${admin / 1_000_000}): ${said(outcome)}`);
  },
};

export default checks;
