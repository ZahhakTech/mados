// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { K, NO_CREATE, NO_EDIT, cast, calendar, call, done, forbidden, freshDay, instant, offers, oneUser, refused, release, rest, slotsOn, track, userId, visitor, withRole, workHours, allDay } from '../_support/calendars.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { OWNER, opportunity, pipeline } from '../_support/crm.ts';
import * as O from '../contracts/opportunities.ts';
import { downloadQr, embedOnOutsideSite } from './share.ts';
import { rescheduleBindings, rescheduleTools } from './reschedule-workflow.ts';

const ZONE = 'Europe/London';
const ADMIN = 'Acme Admin';
const BLOCKS = ['calendars.blocks.create', 'calendars.blocks.update', 'calendars.blocks.delete', 'calendars.blocks.list'] as const;
const OPP = ['pipelines.create', 'opportunities.create', 'contacts.create'] as const;
const BASE = ['calendars.create', 'calendars.schedules.set', 'calendars.slots.list', 'calendars.bookings.create', 'calendars.bookings.cancel'] as const;

export const uses: BindingFile['uses'] = {
  ...rescheduleTools,
  'calendars.block.manage.ac1': [...BASE, ...BLOCKS],
  'calendars.block.manage.ac2': [...BASE, ...BLOCKS, 'calendars.bookings.get', 'contacts.create'],
  'calendars.block.manage.ac3': [...BASE, ...BLOCKS],
  'calendars.block.manage.ac4': [...BASE, ...BLOCKS],
  'calendars.block.manage.ac5': ['calendars.create', 'calendars.schedules.set', 'calendars.list', 'calendars.blocks.create', 'calendars.blocks.list'],
  'calendars.share.ac1': [...BASE, 'calendars.pages.update', 'calendars.pages.get'],
  'calendars.block.manage.ac6': [...BASE, ...BLOCKS],
  'calendars.share.ac2': [...BASE, 'calendars.links.create', 'calendars.pages.get', 'contacts.create'],
  'calendars.share.ac3': ['calendars.create', 'calendars.schedules.set', 'calendars.list', 'calendars.pages.update', 'calendars.pages.get', 'calendars.slots.list'],
  'calendars.share.ac4': ['calendars.create', 'calendars.schedules.set', 'calendars.list', 'calendars.pages.get', 'calendars.slots.list', 'links.list', 'links.create', 'links.qr.render'],
  'calendars.share.ac5': [...BASE, 'calendars.links.create'],
  'calendars.share.ac6': [...BASE, 'calendars.pages.update', 'calendars.pages.get'],
  'calendars.booking.opportunity.ac1': [...BASE, ...OPP, 'calendars.bookings.get', 'calendars.bookings.list'],
  'calendars.booking.opportunity.ac2': [...BASE, ...OPP, 'calendars.bookings.list'],
  'calendars.booking.opportunity.ac3': [...BASE, ...OPP, 'calendars.bookings.update', 'calendars.bookings.get', 'activity-log.undo'],
  'calendars.booking.opportunity.ac4': [...BASE, ...OPP, 'calendars.bookings.update', 'calendars.bookings.get'],
  'calendars.booking.opportunity.ac5': [...BASE, ...OPP, 'calendars.bookings.update', 'opportunities.delete'],
};


type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function introCall(h: H, expect: E) {
  await workHours(h, expect, 'Sam', allDay(ZONE));
  return calendar(h, expect, 'Intro call', { timeZone: ZONE, assignment: oneUser(h, 'Sam') });
}

function lunch(h: H, day: string, d: Driver = rest(h, ADMIN)) {
  return d.call('calendars.blocks.create', { title: 'Lunch', userId: userId(h, 'Sam'), local: { date: day, time: '12:00' }, endLocal: { date: day, time: '13:00' }, timeZone: ZONE });
}

export default {
  ...rescheduleBindings,
  'calendars.block.manage.ac1': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const day = freshDay(1);
      expect.done(await lunch(h, day), "blocking Sam's lunch");
      const slots = await slotsOn(h, expect, cal.id, day, { timeZone: ZONE });
      expect.ok(!offers(slots, instant(day, '12:00', ZONE)) && !offers(slots, instant(day, '12:30', ZONE)), '12:00 and 12:30 are not offered');
      expect.ok(offers(slots, instant(day, '13:00', ZONE)), '13:00 is offered again');
      const ada = await cast(h, expect, 'Ada Lovelace');
      refused(expect, await call(rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: ada.id, local: { date: day, time: '12:00' }, timeZone: ZONE }), 'invalid_input', 'Sam books 12:00 by hand');
    } finally {
      await release(h);
    }
  },

  'calendars.block.manage.ac2': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const day = freshDay(2);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const booked = track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: ada.id, local: { date: day, time: '12:30' }, timeZone: ZONE }, 'Ada books 12:30'));
      const block = expect.done<{ covers: { bookings: { id: string }[]; warning: string | null } }>(await lunch(h, day), 'blocking 12:00 to 13:00 over it');
      expect.ok(block.covers.bookings.some((b) => b.id === booked.id), "the answer names Ada's appointment under the block");
      expect.ok(block.covers.warning !== null, 'and warns about it');
      const after = await done(expect, rest(h, ADMIN), K.BookingGet, { id: booked.id }, "reading Ada's appointment");
      expect.equal([after.status, after.start], [booked.status, booked.start], 'her appointment stays as it was');
    } finally {
      await release(h);
    }
  },

  'calendars.block.manage.ac3': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const day = freshDay(3);
      const block = expect.done<{ id: string }>(await lunch(h, day), "blocking Sam's lunch");
      expect.done(await rest(h, ADMIN).call('calendars.blocks.delete', { id: block.id }), 'removing it');
      expect.ok(offers(await slotsOn(h, expect, cal.id, day, { timeZone: ZONE }), instant(day, '12:00', ZONE)), '12:00 is offered again');
      const listed = expect.done<{ blocks: { id: string }[] }>(await rest(h, ADMIN).call('calendars.blocks.list', { from: day, to: day, timeZone: ZONE, userIds: [userId(h, 'Sam')] }), "listing Sam's blocks");
      expect.ok(!listed.blocks.some((b) => b.id === block.id), 'it is no longer listed');
    } finally {
      await release(h);
    }
  },

  'calendars.block.manage.ac4': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const day = freshDay(4);
    await withRole(h, 'Sam', NO_EDIT, async () => {
      forbidden(expect, await lunch(h, day, rest(h, 'Sam')), 'blocking time without edit in Calendars');
    });
    expect.ok(offers(await slotsOn(h, expect, cal.id, day, { timeZone: ZONE }), instant(day, '12:00', ZONE)), 'nothing is blocked: 12:00 is still offered');
  },

  'calendars.block.manage.ac5': async ({ h, expect }) => {
    await introCall(h, expect);
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    try {
      await page.goto(browser.path('Acme', 'calendars'));
      await page.getByTestId('view-week').click();
      await page.getByTestId('book-appointment').click();
      await page.getByTestId('book-tab-block').click();
      const form = page.getByTestId('block-form');
      await form.getByTestId('block-owner').click();
      await page.getByRole('option', { name: 'Sam', exact: true }).click();
      const day = await form.getByTestId('block-date').inputValue();
      expect.done(await rest(h, ADMIN).call('calendars.blocks.create', {
        title: 'Kim’s team meeting', userId: userId(h, 'Kim'), timeZone: ZONE,
        local: { date: day, time: '11:00' }, endLocal: { date: day, time: '11:30' },
      }), 'giving another team member a block on this week');
      await form.getByTestId('block-title').fill('Sam’s midday break');
      await form.getByTestId('block-from').fill('12:00');
      await form.getByTestId('block-until').fill('13:00');
      await form.getByTestId('block-submit').click();
      await page.getByTestId('book-dialog').waitFor({ state: 'hidden' });

      const column = page.locator(`[data-testid="day-column"][data-date="${day}"]`);
      const block = column.getByRole('button', { name: /Sam’s midday break/ });
      const checkPosition = async () => {
        await block.waitFor();
        const whole = await column.boundingBox();
        const box = await block.boundingBox();
        if (!whole || !box) throw new Error('Expected the block in its day column');
        const hour = whole.height / 24;
        expect.ok(Math.abs(box.y - whole.y - 12 * hour) < 3 && Math.abs(box.height - hour) < 3,
          'Sam’s break occupies noon to 13:00 on the week grid');
      };
      await checkPosition();
      const other = page.getByTestId('block-event').filter({ hasText: 'Kim’s team meeting' });
      await other.waitFor();
      await page.getByTestId('manage-view-toggle').click();
      const sam = page.getByTestId('staff-filter').getByRole('checkbox', { name: 'Sam', exact: true });
      await sam.check();
      await other.waitFor({ state: 'hidden' });
      expect.ok(await sam.isChecked(), 'only Sam is selected');
      await checkPosition();
    } finally {
      await page.context().close();
    }
  },

  'calendars.block.manage.ac6': async ({ h, expect }) => {
    await introCall(h, expect);
    const day = freshDay(5);
    const out = await rest(h, ADMIN).call('calendars.blocks.create', { title: 'Lunch', userId: userId(h, 'Sam'), local: { date: day, time: '13:00' }, endLocal: { date: day, time: '12:00' }, timeZone: ZONE });
    refused(expect, out, 'invalid_input', 'blocking 13:00 to 12:00');
    const listed = expect.done<{ blocks: unknown[] }>(await rest(h, ADMIN).call('calendars.blocks.list', { from: day, to: day, timeZone: ZONE, userIds: [userId(h, 'Sam')] }), "listing Sam's blocks");
    expect.equal(listed.blocks.length, 0, 'nothing is blocked');
  },

  'calendars.share.ac1': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const shared = await done(expect, rest(h, ADMIN), K.PageUpdate, { calendarId: cal.id, published: true }, 'publishing the page');
    expect.equal(shared.link, cal.link, 'the permanent link is the Calendar’s own');
    const page = await done(expect, visitor(h), K.PageGet, { link: shared.link }, 'a visitor opens it');
    expect.ok(page.available && page.calendars.some((c) => c.id === cal.id), 'it books Intro call');
  },

  'calendars.share.ac2': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const first = await done(expect, rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id, contactId: ada.id }, 'a one-time link for Ada');
      const second = await done(expect, rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id, contactId: ada.id }, 'generating a new link');
      expect.ok(first.token !== second.token && first.url !== second.url, 'each link is new');
      track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, linkToken: first.token, person: { firstName: 'Ada' }, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, 'Ada books through the first'));
      expect.equal((await done(expect, visitor(h), K.PageGet, { link: first.url }, 'opening the first again')).available, false, 'the used link no longer books');
      expect.equal((await done(expect, visitor(h), K.PageGet, { link: second.url }, 'opening the second')).available, true, 'the new one still does');
    } finally {
      await release(h);
    }
  },

  'calendars.share.ac3': async (ctx) => {
    const cal = await introCall(ctx.h, ctx.expect);
    await done(ctx.expect, rest(ctx.h, ADMIN), K.PageUpdate, { calendarId: cal.id, published: true }, 'publishing Intro call');
    await embedOnOutsideSite(ctx, cal);
  },

  'calendars.share.ac4': async (ctx) => {
    await downloadQr(ctx, await introCall(ctx.h, ctx.expect));
  },

  'calendars.share.ac5': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    await withRole(h, 'Sam', NO_CREATE, async () => {
      forbidden(expect, await call(rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id }), 'making a one-time link with view only');
    });
  },

  'calendars.share.ac6': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    await done(expect, rest(h, ADMIN), K.PageUpdate, { calendarId: cal.id, published: false }, 'unpublishing the page');
    const page = await done(expect, visitor(h), K.PageGet, { link: cal.link }, 'a visitor opens the permanent link');
    expect.equal(page.available, false, 'the page says it is not available');
    refused(expect, await call(visitor(h), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1) }), 'not_found', 'and offers no times');
  },

  'calendars.booking.opportunity.ac1': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const deal = await opportunity(h, expect, await pipeline(h, expect, 'Sales'), 'New', { contactId: ada.id });
      const booked = track(expect.done<{ id: string }>(await rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: ada.id, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE, opportunityId: deal.id }), 'Sam books Ada with her Opportunity'));
      const read = expect.done<{ opportunityId: string | null }>(await rest(h, 'Sam').call('calendars.bookings.get', { id: booked.id }), 'reading the appointment');
      expect.equal(read.opportunityId, deal.id, 'the appointment shows the Opportunity');
      const listed = expect.done<{ bookings: { id: string }[] }>(await rest(h, 'Sam').call('calendars.bookings.list', { filter: 'all', opportunityId: deal.id }), "listing the Opportunity's appointments");
      expect.equal(listed.bookings.map((b) => b.id), [booked.id], 'the Opportunity lists the appointment');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.opportunity.ac2': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const ada = await cast(h, expect, 'Ada Lovelace');
    const bob = await cast(h, expect, 'Bob');
    const zygmunt = await cast(h, expect, 'Zygmunt');
    const bobs = await opportunity(h, expect, await pipeline(h, expect, 'Sales'), 'New', { contactId: bob.id });
    const birch = await opportunity(h, expect, await pipeline(h, expect, 'Sales', undefined, 'Birch'), 'New', { contactId: zygmunt.id }, OWNER, 'Birch');
    const sam = rest(h, 'Sam');
    const local = { date: freshDay(2), time: '10:00' };
    for (const [deal, code] of [[bobs, 'invalid_input'], [birch, 'not_found']] as const) {
      const result = await sam.call('calendars.bookings.create', { calendarId: cal.id, contactId: ada.id, local, timeZone: ZONE, opportunityId: deal.id });
      const message = refused(expect, result, code, "booking Ada with someone else's Opportunity");
      expect.ok(/opportunity/i.test(message), `the refusal identifies the Opportunity: ${message}`);
    }
    const listed = await done(expect, sam, K.BookingList, { filter: 'all', calendarIds: [cal.id] }, 'checking the Calendar after both refusals');
    expect.equal(listed.bookings.length, 0, 'neither request booked an appointment');
  },

  'calendars.booking.opportunity.ac3': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const deal = await opportunity(h, expect, await pipeline(h, expect, 'Sales'), 'New', { contactId: ada.id });
      const booked = track(expect.done<{ id: string }>(await rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: ada.id, local: { date: freshDay(3), time: '10:00' }, timeZone: ZONE, opportunityId: deal.id }), 'Sam books Ada with her Opportunity'));
      expect.done(await rest(h, 'Sam').call('calendars.bookings.update', { id: booked.id, opportunityId: null }), 'Sam removes the link');
      const removal = (await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'calendars.bookings.update' ORDER BY at DESC, id DESC LIMIT 1")).rows[0]?.id ?? '';
      expect.done(await rest(h, 'Sam').call('activity-log.undo', { entryId: removal }), 'Sam undoes that');
      const read = expect.done<{ opportunityId: string | null }>(await rest(h, 'Sam').call('calendars.bookings.get', { id: booked.id }), 'reading the appointment');
      expect.equal(read.opportunityId, deal.id, 'the appointment is linked again');
      const undone = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE undo_of = $1', [removal]);
      expect.equal(Number(undone.rows[0]?.n ?? 0), 1, 'both changes are in the Activity log');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.opportunity.ac4': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const deal = await opportunity(h, expect, await pipeline(h, expect, 'Sales'), 'New', { contactId: ada.id });
      const booked = track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: ada.id, local: { date: freshDay(4), time: '10:00' }, timeZone: ZONE }, 'Sam books Ada'));
      await withRole(h, 'Sam', NO_EDIT, async () => {
        forbidden(expect, await rest(h, 'Sam').call('calendars.bookings.update', { id: booked.id, opportunityId: deal.id }), 'linking without edit in Calendars');
      });
      const read = expect.done<{ opportunityId: string | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: booked.id }), 'reading the appointment');
      expect.equal(read.opportunityId, null, 'nothing is linked');
    } finally {
      await release(h);
    }
  },

  'calendars.booking.opportunity.ac5': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const deal = await opportunity(h, expect, await pipeline(h, expect, 'Sales'), 'New', { contactId: ada.id });
      await done(expect, rest(h, ADMIN), O.OpportunityDelete, { id: deal.id }, 'deleting the Opportunity');
      const booked = track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: ada.id, local: { date: freshDay(5), time: '10:00' }, timeZone: ZONE }, 'Sam books Ada'));
      const out = await rest(h, 'Sam').call('calendars.bookings.update', { id: booked.id, opportunityId: deal.id });
      refused(expect, out, 'not_found', 'linking a deleted Opportunity');
      const read = expect.done<{ opportunityId: string | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: booked.id }), 'reading the appointment');
      expect.equal(read.opportunityId, null, 'nothing is linked');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
