// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { O, fresh, pipeline, stage } from '../_support/crm.ts';
import { BIRCH_ADMIN, OWNER, R, ada, done, field, forbidden, mentions, refused, rest, staff, unknownField, userId, withRole } from '../_support/steps.ts';
import { freshDay, release } from '../_support/calendars.ts';
import {
  ASSIGNED_REPORTING, BOOKING_TOOLS, CONTACT_TOOLS, bookAt, bookingCalendar, bookingsOf, HIDES_BUDGET_REPORTING, KIM, M, USER, newContacts, newCount, query, row, settles, stepTag, tagged, total, window, withoutReporting,
} from './helpers.ts';
import { P, developerApp, install } from '../_support/platform.ts';

const OPPORTUNITY_TOOLS = ['pipelines.create', 'opportunities.create', 'opportunities.status.set', 'opportunities.update'];

export const uses: BindingFile['uses'] = {
  'reporting.metric.query.ac1': [...CONTACT_TOOLS],
  'reporting.metric.query.ac2': [...CONTACT_TOOLS],
  'reporting.metric.query.ac3': [...CONTACT_TOOLS],
  'reporting.metric.query.ac4': [...CONTACT_TOOLS, 'custom-fields.list', 'custom-fields.create'],
  'reporting.metric.query.ac5': [...CONTACT_TOOLS],
  'reporting.metric.query.ac6': [...CONTACT_TOOLS, ...OPPORTUNITY_TOOLS],
  'reporting.metric.query.ac8': [...CONTACT_TOOLS, 'records.owner.set'],
  'reporting.metric.query.ac10': [...CONTACT_TOOLS],
  'reporting.metric.query.ac11': [...CONTACT_TOOLS],
  'reporting.metric.query.ac12': [...CONTACT_TOOLS, 'developer-apps.create', 'apps.install', 'apps.uninstall'],
  'reporting.metric.query.ac7': [...BOOKING_TOOLS, 'calendars.bookings.cancel'],
  'reporting.metric.query.ac9': [...BOOKING_TOOLS, 'calendars.bookings.cancel'],
};

async function twelve(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect'], ownedByKim = 0) {
  const tag = stepTag('metric');
  const kim = userId(h, KIM);
  const { period, value } = await window(h, async () => [
    ...(await newContacts(h, expect, 5, tag, { source: 'ads' })),
    ...(await newContacts(h, expect, ownedByKim, tag, { source: 'email', ownerId: kim })),
    ...(await newContacts(h, expect, 7 - ownedByKim, tag, { source: 'email' })),
  ]);
  return { tag, period, contacts: value };
}

export default {
  'reporting.metric.query.ac1': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    for (const d of staff(h, USER)) {
      const result = await query(expect, d, { metric: M.METRICS.newContacts, period, breakdowns: ['source'], filter: tagged(tag) }, `new Contacts by source over ${d.surface}`);
      expect.equal(total(result), 12, 'the total is 12');
      expect.equal(row(result, 'source', 'ads'), 5, "with 5 for 'ads'");
      expect.equal(result.exact, true, 'and the answer is marked exact');
    }
  },
  'reporting.metric.query.ac12': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    const dev = await developerApp(h, expect, 'outside reporting', ['reporting.view', 'contacts.view']);
    const { app, driver } = await install(h, expect, rest(h, OWNER), dev.developerApp.id);
    try {
      const fromApp = total(await newCount(expect, driver, tag, period, 'the App asks for new Contacts through REST'));
      const fromWeb = total(await newCount(expect, rest(h, USER), tag, period, 'the same figure on the web'));
      expect.equal([fromApp, fromWeb], [12, 12], 'it gets 12, the same as the web');
    } finally {
      await done(expect, rest(h, OWNER), P.AppUninstall, { id: app.id }, 'uninstalling the app');
    }
  },
  'reporting.metric.query.ac2': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period, filter: tagged(tag) }), 'asking for new Contacts without view in Reporting');
    });
  },
  'reporting.metric.query.ac3': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect, 3);
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      expect.equal(total(await newCount(expect, rest(h, KIM), tag, period, 'Kim asks for new Contacts')), 3, 'the total is the 3 she owns');
    });
  },
  'reporting.metric.query.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const { tag, period } = await twelve(h, expect);
    await query(expect, rest(h, USER), { metric: M.METRICS.newContacts, period, filter: tagged(tag), breakdowns: ['budget'] }, 'Sam, who sees Budget, may break down by it');
    await withRole(h, KIM, HIDES_BUDGET_REPORTING, async () => {
      const outcome = await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period, filter: tagged(tag), breakdowns: ['budget'] });
      unknownField(expect, outcome, 'breakdowns', 'breaking down by the hidden Budget field');
    });
  },
  'reporting.metric.query.ac5': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    for (const d of staff(h, USER)) {
      const outcome = await d.call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period, filter: tagged(tag), breakdowns: ['email'] });
      const message = refused(expect, outcome, 'invalid_input', `a breakdown the Metric does not allow over ${d.surface}`, 'breakdowns');
      mentions(expect, message, ['source', 'owner', 'tag'], 'the error lists the allowed breakdowns');
    }
  },
  'reporting.metric.query.ac6': async ({ h, expect }) => {
    const year = new Date().getUTCFullYear() - 1;
    const p = await pipeline(h, expect, fresh('Sales'), ['New', 'Proposal']);
    const [contact] = await newContacts(h, expect, 1, stepTag('won'));
    const opp = await done(
      expect,
      rest(h, OWNER),
      O.OpportunityCreate,
      { name: fresh('Deal'), pipelineId: p.id, stageId: stage(p, 'New'), value: { amountMicros: 1_000_000_000 }, ...(contact ? { contactId: contact.id } : {}) },
      'adding an Opportunity for 1,000',
    );
    const month = (m: number) => ({ from: new Date(Date.UTC(year, m - 1, 1)).toISOString(), to: new Date(Date.UTC(year, m, 1)).toISOString() });
    const won = (m: number) => async () =>
      total(await query(expect, rest(h, USER), { metric: M.METRICS.wonRevenue, period: month(m), timeZone: 'UTC', filter: { field: 'pipelineId', op: 'is', value: p.id } }, `won revenue in month ${m}`));
    await done(expect, rest(h, OWNER), O.StatusSet, { id: opp.id, status: 'won', closedOn: `${year}-03-31` }, 'won on 31 March');
    await settles(won(3), (v) => v === 1_000_000_000, "March's won revenue holds the 1,000");
    expect.equal(await won(4)(), 0, 'April has none of it');
    await done(expect, rest(h, OWNER), O.StatusSet, { id: opp.id, status: 'won', closedOn: `${year}-04-02` }, 'its close date is changed to 2 April');
    await settles(won(3), (v) => v === 0, "within a minute March's won revenue drops by 1,000");
    await settles(won(4), (v) => v === 1_000_000_000, "and April's rises by 1,000");
  },
  'reporting.metric.query.ac8': async ({ h, expect }) => {
    const tag = stepTag('replica');
    const sam = userId(h, USER);
    const { period, value } = await window(h, () => newContacts(h, expect, 2, tag, { ownerId: sam }));
    const [moved] = value;
    if (!moved) throw new Error('no Contact made');
    await withRole(h, USER, ASSIGNED_REPORTING, async () => {
      expect.equal(total(await newCount(expect, rest(h, USER), tag, period, 'Sam counts his new Contacts')), 2, 'Sam owns both');
      await done(expect, rest(h, OWNER), R.OwnerSet, { recordId: moved.id, ownerId: userId(h, KIM) }, 'one is reassigned to Kim');
      expect.equal(total(await newCount(expect, rest(h, USER), tag, period, 'Sam asks again at once')), 1, 'the total no longer includes that Contact');
    });
  },
  'reporting.metric.query.ac10': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const outcome = await birch.call(M.MetricQuery.name, { metric: M.METRICS.newContacts, period, filter: tagged(tag), clientIds: [h.world.subAccount('Acme').id] });
    expect.refused(outcome, 'not_found', "the Admin of Birch asks for new Contacts with Acme's id");
  },
  'reporting.metric.query.ac11': async ({ h, expect }) => {
    const { tag, period } = await twelve(h, expect);
    const web = total(await newCount(expect, rest(h, USER), tag, period, 'Sam reads it on the web'));
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const mcp = total(await newCount(expect, assistant, tag, period, 'the assistant asks through MCP'));
    expect.equal([mcp, web], [12, 12], 'it gets 12, the same as the web');
  },
  'reporting.metric.query.ac7': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Twice a week');
    const monday = freshDay();
    try {
      const { period } = await window(h, async () => {
        const a = await ada(h, expect);
        await bookAt(h, expect, cal.id, a.id, monday, '10:00');
        await bookAt(h, expect, cal.id, a.id, freshDay(1), '10:00');
      });
      const unique = async () => total(await query(expect, rest(h, USER), { metric: M.METRICS.uniqueBookers, period, filter: { field: 'calendarId', op: 'is', value: cal.id } }, "this week's unique Contacts who booked"));
      await settles(unique, (n) => n > 0, 'the bookings reach the figure', 20_000);
      expect.equal(await unique(), 1, 'Ada counts once');
    } finally {
      await release(h);
    }
  },

  'reporting.metric.query.ac9': async ({ h, expect }) => {
    const cal = await bookingCalendar(h, expect, 'Rollup check');
    try {
      const { period, value: made } = await window(h, async () => {
        const a = await ada(h, expect);
        return [await bookAt(h, expect, cal.id, a.id, freshDay(), '10:00'), await bookAt(h, expect, cal.id, a.id, freshDay(1), '10:00'), await bookAt(h, expect, cal.id, a.id, freshDay(2), '10:00')];
      });
      const figure = async () => total(await bookingsOf(expect, rest(h, USER), cal.id, period, { dateBy: 'booked' }, "the day's bookings"));
      await settles(figure, (n) => n === 3, 'the three bookings reach the rollup', 20_000);
      const altered = await h.pools.migrator.query('UPDATE metric_facts SET deleted = true WHERE id = $1', [made[0]?.id ?? '']);
      expect.ok((altered.rowCount ?? 0) > 0, `the rollup store holds a fact for the booking ${made[0]?.id ?? ''}`);
      expect.equal(await figure(), 2, "the altered day's total reads 2");
      await h.clock.advance(24 * 3_600_000);
      expect.equal(await figure(), 3, 'the difference is found and that day is rebuilt from source: 3 bookings');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
