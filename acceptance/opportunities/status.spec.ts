// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { O, OWNER, call, done, forbidden, mentions, micros, only, pipeline, poll, refused, rest, undoLast, withRole } from '../_support/crm.ts';
import { M, query, settles, total } from '../reporting/helpers.ts';
import { adaWebsite, get, isToday, lostReasons, won } from './helpers.ts';

const MADE = ['pipelines.create', 'contacts.create', 'opportunities.create'];

export const uses: BindingFile['uses'] = {
  'opportunities.status.set.ac1': [...MADE, 'opportunities.forecast'],
  'opportunities.status.set.ac3': [...MADE, 'opportunities.get'],
  'opportunities.status.set.ac4': [...MADE, 'opportunities.get'],
  'opportunities.status.set.ac5': [...MADE],
  'opportunities.status.set.ac6': [...MADE, 'opportunities.get', 'opportunities.forecast', 'activity-log.undo'],
  'opportunities.status.set.ac7': [...MADE, 'opportunities.forecast'],
  'opportunities.status.set.ac2': [...MADE, 'metrics.query'],
};

function monthStart(offset: number): { at: string; day: string } {
  const now = new Date();
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString();
  return { at, day: at.slice(0, 10) };
}


const today = () => new Date().toISOString().slice(0, 10);

export default {
  'opportunities.status.set.ac2': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p, 'Proposal', { units: 5000 });
    await done(expect, rest(h, 'Sam'), O.StatusSet, { id: o.id, status: 'won' }, "marking 'Ada website' won today");
    const wonIn = async (from: string, to: string, what: string) =>
      total(await query(expect, rest(h, 'Sam'), { metric: M.METRICS.wonRevenue, period: { from, to }, timeZone: 'UTC', filter: { field: 'pipelineId', op: 'is', value: p.id } }, what));
    const before = await poll(async () => ((await wonIn(monthStart(0).at, monthStart(1).at, "this month's won revenue")) === micros(5000) ? true : null), "this month's won-revenue report to include it first", 10_000).then(() => true, () => false);
    expect.ok(before, "marked won today, this month's won-revenue report includes it");
    const third = `${monthStart(-1).day.slice(0, 8)}03`;
    await done(expect, rest(h, 'Sam'), O.StatusSet, { id: o.id, status: 'won', closedOn: third }, 'correcting its close date to the 3rd of last month');
    await settles(() => wonIn(monthStart(-1).at, monthStart(0).at, "last month's won revenue"), (v) => v === micros(5000), "the corrected close date to reach last month's report", 30_000).catch(() => undefined);
    const last = await wonIn(monthStart(-1).at, monthStart(0).at, "last month's won revenue");
    const now = await wonIn(monthStart(0).at, monthStart(1).at, "this month's won revenue");
    const closed = (await get(expect, rest(h, OWNER), o.id)).closedOn;
    expect.equal(last, micros(5000), `last month's won-revenue report includes it (this month shows ${now}, its close date ${closed ?? 'none'})`);
    expect.equal(now, 0, "this month's no longer does");
  },
  'opportunities.status.set.ac1': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const before = await won(h, expect, p, today());
    const marked = await done(expect, rest(h, 'Sam'), O.StatusSet, { id: o.id, status: 'won' }, 'marking it won');
    expect.ok(marked.status === 'won' && isToday(marked.closedOn), `its close date is today (${String(marked.closedOn)})`);
    expect.equal((await won(h, expect, p, marked.closedOn ?? today())) - before, micros(5000), "today's won revenue rises by 5,000");
  },
  'opportunities.status.set.ac3': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await lostReasons(h, expect, ['Price', 'Timing']);
    const message = refused(expect, await call(rest(h, 'Sam'), O.StatusSet, { id: o.id, status: 'lost', lostReason: 'Weather' }), 'invalid_input', "lost for 'Weather'", 'lostReason');
    mentions(expect, message, ['Weather'], 'the error names the reason');
    expect.equal((await get(expect, rest(h, OWNER), o.id)).status, 'open', 'nothing changes');
  },
  'opportunities.status.set.ac4': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await withRole(h, 'Kim', only('opportunities', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.StatusSet, { id: o.id, status: 'won' }), `over ${d.surface}`);
    });
    expect.equal((await get(expect, rest(h, OWNER), o.id)).status, 'open', 'nothing changes');
  },
  'opportunities.status.set.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await lostReasons(h, expect, ['Price', 'Timing']);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, O.LostReasonsUpdate, { reasons: ['Price', 'Timing', 'Weather'] }), `over ${d.surface}`);
    refused(expect, await call(rest(h, OWNER), O.StatusSet, { id: o.id, status: 'lost', lostReason: 'Weather' }), 'invalid_input', "'Weather' is still no lost reason", 'lostReason');
  },
  'opportunities.status.set.ac6': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    const sam = rest(h, 'Sam');
    const before = await won(h, expect, p, today());
    const marked = await done(expect, sam, O.StatusSet, { id: o.id, status: 'won' }, 'marking it won');
    const day = marked.closedOn ?? today();
    await undoLast(h, expect, sam, o.id, 'undoing');
    const back = await get(expect, sam, o.id);
    expect.equal([back.status, back.closedOn], ['open', null], 'it is open again with no close date');
    expect.equal(await won(h, expect, p, day), before, "today's won revenue drops by 5,000");
  },
  'opportunities.status.set.ac7': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales');
    const o = await adaWebsite(h, expect, p);
    await lostReasons(h, expect, ['Price', 'Timing']);
    const sam = rest(h, 'Sam');
    const marked = await done(expect, sam, O.StatusSet, { id: o.id, status: 'won' }, 'marked won today');
    const day = marked.closedOn ?? today();
    const withWon = await won(h, expect, p, day);
    const lost = await done(expect, sam, O.StatusSet, { id: o.id, status: 'lost', lostReason: 'Price' }, 'marking it lost');
    expect.equal(withWon - (await won(h, expect, p, day)), micros(5000), "today's won revenue drops by 5,000");
    expect.equal(lost.closedOn, marked.closedOn, 'the close date stays today');
  },
} satisfies Bindings;
