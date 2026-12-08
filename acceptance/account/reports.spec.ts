// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { subId } from '../_support/account.ts';
import { release } from '../_support/calendars.ts';
import { O, micros, opportunity, pipeline } from '../_support/crm.ts';
import { OWNER, accountScope, withoutRight } from '../_support/money.ts';
import { C, call, done, forbidden, mentions, refused, rest } from '../_support/steps.ts';
import * as M from '../contracts/reporting.ts';
import { BOOKED, bookings, staffOf } from './helpers-reports.ts';
import type { In, Out } from '../contracts/shared.ts';

type Run = Out<typeof M.ReportRun>;

const WON: In<typeof M.ReportCreate>['sections'] = [
  { kind: 'figure', title: 'Won revenue', widget: { type: 'number', title: 'Won revenue', metric: M.METRICS.wonRevenue, period: { preset: 'this-month' } } },
];

async function report(expect: Expect, d: Driver, sections: In<typeof M.ReportCreate>['sections'], name = `Booked appointments ${Date.now()}`) {
  return done(expect, d, M.ReportCreate, { name, sections }, `the report ${name}`);
}

const figure = (sections: Run['sections']) => sections[0]?.result?.total ?? null;
const count = (sections: Run['sections']) => figure(sections)?.value ?? 0;
const byClient = (run: Run, h: Harness, sub: string) => run.clients.find((c) => c.clientId === subId(h, sub))?.sections ?? [];

async function own(h: Harness, expect: Expect, sub: string, sections: In<typeof M.ReportCreate>['sections']): Promise<Run['sections']> {
  const d = rest(h, staffOf(sub).admin, sub);
  const mine = await report(expect, d, sections, `Own report ${sub} ${Date.now()}`);
  return (await done(expect, d, M.ReportRun, { id: mine.id }, `${sub}'s own report`)).sections;
}

async function setCurrency(h: Harness, sub: string, currency: string): Promise<void> {
  await h.pools.migrator.query('UPDATE client_settings SET currency = $2 WHERE sub_account_id = $1', [subId(h, sub), currency]);
  await h.pools.migrator.query(
    `INSERT INTO opportunity_settings (sub_account_id, account_id, id, currency) VALUES ($1, $2, gen_random_uuid(), $3)
     ON CONFLICT (sub_account_id, account_id) DO UPDATE SET currency = EXCLUDED.currency`,
    [subId(h, sub), h.world.account('Harbor').id, currency],
  );
}

async function wonInBoth(h: Harness, expect: Expect): Promise<void> {
  for (const [sub, currency] of [['Birch', 'USD'], ['Cedar', 'EUR']] as const) {
    const p = await pipeline(h, expect, 'Sales', undefined, sub);
    await setCurrency(h, sub, currency);
    const buyer = await done(expect, rest(h, OWNER, sub), C.ContactCreate, { firstName: `${sub}Buyer`, email: `buyer-${sub.toLowerCase()}-${Date.now()}@example.com` }, `a Contact in ${sub}`);
    const deal = await opportunity(h, expect, p, 'New', { name: `${sub} deal`, contactId: buyer.id, value: { amountMicros: micros(100), currency } }, OWNER, sub);
    await done(expect, rest(h, staffOf(sub).user, sub), O.StatusSet, { id: deal.id, status: 'won' }, `${sub}'s deal is won in ${currency}`);
  }
  const made = await report(expect, accountScope(h, OWNER), WON, `Won revenue ${Date.now()}`);
  const run = await done(expect, accountScope(h, OWNER), M.ReportRun, { id: made.id, clientIds: [subId(h, 'Birch'), subId(h, 'Cedar')] }, 'running won revenue across both');
  const total = figure(run.sections);
  expect.equal(total?.value ?? null, null, `the total is never one mixed sum: ${JSON.stringify(total)}`);
  expect.equal((total?.byCurrency ?? []).map((m) => m.currency).sort(), ['EUR', 'USD'], 'one line in US dollars and one in euros');
}

const TOOLS = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel', 'reports.create'];

export const uses: BindingFile['uses'] = {
  'account.report.rollup.ac1': TOOLS,
  'account.report.rollup.ac2': TOOLS,
  'account.report.rollup.ac3': ['reports.create'],
  'account.report.rollup.ac4': ['reports.create'],
  'account.report.rollup.ac5': ['reports.create', 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.status.set'],
  'account.report.rollup.ac6': TOOLS,
};

export default {
  'account.report.rollup.ac1': async ({ h, expect }) => {
    try {
      await bookings(h, expect, 'Acme', 2);
      await bookings(h, expect, 'Birch', 1);
      const made = await report(expect, accountScope(h, OWNER), BOOKED);
      const run = await done(expect, accountScope(h, OWNER), M.ReportRun, { id: made.id, clientIds: [subId(h, 'Acme'), subId(h, 'Birch')] }, 'running it across Acme and Birch');
      expect.equal(run.clients.map((c) => c.clientId).sort(), [subId(h, 'Acme'), subId(h, 'Birch')].sort(), 'a row for each');
      for (const sub of ['Acme', 'Birch']) expect.equal(count(byClient(run, h, sub)), count(await own(h, expect, sub, BOOKED)), `${sub}'s row has the same figure as its own report`);
      expect.equal(count(run.sections), count(byClient(run, h, 'Acme')) + count(byClient(run, h, 'Birch')), 'the total equals their sum');
      expect.ok(count(byClient(run, h, 'Acme')) >= 2 && count(byClient(run, h, 'Birch')) >= 1, `the bookings count: ${JSON.stringify(run.clients.map((c) => [c.clientId, figure(c.sections)]))} own ${JSON.stringify(figure(run.sections))}`);
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },
  'account.report.rollup.ac2': async ({ h, expect }) => {
    try {
      await bookings(h, expect, 'Birch', 1);
      const lee = accountScope(h, 'Lee');
      const made = await report(expect, lee, BOOKED);
      const run = await done(expect, lee, M.ReportRun, { id: made.id, clientIds: [subId(h, 'Birch'), subId(h, 'Cedar')] }, 'Lee runs it across every client he reaches');
      const every = await done(expect, lee, M.ReportRun, { id: made.id }, 'Lee runs it across every client');
      for (const r of [run, every]) {
        expect.ok(!r.clients.some((c) => c.clientId === subId(h, 'Acme')), 'the run covers only Birch and Cedar');
      }
      expect.refused(await call(lee, M.ReportRun, { id: made.id, clientIds: [subId(h, 'Acme')] }), 'not_found', 'Lee names Acme through REST');
    } finally {
      await release(h, ['Birch']);
    }
  },
  'account.report.rollup.ac3': async ({ h, expect }) => {
    const made = await report(expect, accountScope(h, OWNER), BOOKED);
    await withoutRight(h, 'reporting', 'view', async () => {
      forbidden(expect, await call(accountScope(h, 'Sam'), M.ReportRun, { id: made.id, clientIds: [subId(h, 'Acme')] }), 'running it across Acme without view in reporting');
    });
  },
  'account.report.rollup.ac4': async ({ h, expect }) => {
    const made = await report(expect, accountScope(h, OWNER), BOOKED);
    const message = refused(expect, await call(accountScope(h, OWNER), M.ReportRun, { id: made.id, clientIds: [] }), 'invalid_input', 'running it with no Sub-account chosen', 'clientIds');
    mentions(expect, message, ['at least one'], 'the error says to choose at least one');
  },
  'account.report.rollup.ac5': async ({ h, expect }) => {
    try {
      await wonInBoth(h, expect);
    } finally {
      await setCurrency(h, 'Cedar', 'USD');
    }
  },
  'account.report.rollup.ac6': async ({ h, expect }) => {
    try {
      await bookings(h, expect, 'Acme', 1);
      await bookings(h, expect, 'Birch', 1);
      const made = await report(expect, accountScope(h, OWNER), BOOKED);
      const input = { id: made.id, clientIds: [subId(h, 'Acme'), subId(h, 'Birch')] };
      const web = await done(expect, accountScope(h, OWNER), M.ReportRun, input, 'the run the web shows');
      const assistant = h.assistant(OWNER, { subAccount: null, tools: ['reports.run'] }).driver('mcp');
      const asked = await done(expect, assistant, M.ReportRun, input, 'the assistant runs it across Acme and Birch');
      const figures = (r: Run) => [count(r.sections), ...['Acme', 'Birch'].map((sub) => count(byClient(r, h, sub)))];
      expect.ok(count(web.sections) >= 2, `the web counts the bookings: ${JSON.stringify(figures(web))}`);
      expect.equal(figures(asked), figures(web), 'it gets the same figures as the web');
    } finally {
      await release(h, ['Acme', 'Birch']);
    }
  },
} satisfies Bindings;
