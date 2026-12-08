// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, BIRCH_ADMIN, K, KIM, MISSING, USER, WEEKDAYS, ada, calendar, call, done, entries, forbidden, freshDay, getBooking, getCalendar, hours,
  lastEntry, loggedBy, mentions, oneUser, refused, release, rest, slotsOn, undoLast, userId, visitor, withRole, workHours, NO_SETTINGS,
} from '../_support/calendars.ts';
import { bookAt, byAssistant } from './helpers-setup.ts';
import { calendarsPage, rowOf, toastSays } from './web.ts';
import { PAY_TOOLS, gbp } from './helpers-booking.ts';
import { paymentAccount } from '../_support/payments.ts';
import { N, apply } from '../_support/setup.ts';
import { account, sub } from '../_support/platform.ts';
import { allDay } from '../_support/calendars.ts';

const LONDON = 'Europe/London';
const SAM_HOURS = hours(LONDON, WEEKDAYS, [['09:00', '17:00']]);

export const uses: BindingFile['uses'] = {
  'calendars.calendar.create.ac1': ['calendars.schedules.set', 'calendars.slots.list'],
  'calendars.calendar.create.ac2': ['calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.get', 'calendars.bookings.cancel', 'calendars.get'],
  'calendars.calendar.create.ac3': ['calendars.list'],
  'calendars.calendar.create.ac4': ['calendars.list'],
  'calendars.calendar.create.ac5': ['calendars.list'],
  'calendars.calendar.create.ac6': ['calendars.get'],
  'calendars.calendar.create.ac7': ['calendars.get'],
  'calendars.calendar.create.ac8': ['activity-log.undo', 'calendars.get', 'calendars.list', 'calendars.slots.list'],
  'calendars.calendar.create.ac10': [...PAY_TOOLS, 'calendars.update', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.list', 'calendars.get', 'snapshots.create', 'snapshots.apply', 'snapshots.apply.preview', 'snapshots.history.get'],
  'calendars.calendar.create.ac9': ['calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.list', 'calendars.bookings.cancel'],
  'calendars.calendar.delete.ac1': ['calendars.create', 'calendars.list', 'calendars.pages.get'],
  'calendars.calendar.delete.ac2': ['calendars.create', 'calendars.get'],
  'calendars.calendar.delete.ac3': ['calendars.create'],
  'calendars.calendar.delete.ac4': ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel', 'calendars.get'],
  'calendars.calendar.delete.ac5': ['calendars.create', 'calendars.schedules.set', 'calendars.get', 'calendars.slots.list'],
  'calendars.calendar.delete.ac6': ['calendars.create', 'activity-log.undo', 'calendars.get'],
  'calendars.calendar.delete.ac7': ['calendars.create', 'calendars.get', 'calendars.list'],
};


async function listed(h: Harness, expect: Expect, trash: boolean) {
  return (await done(expect, rest(h, ADMIN), K.CalendarList, { trash }, trash ? 'listing the trash' : 'listing Calendars')).calendars;
}

export default {
  'calendars.calendar.create.ac1': async ({ h, expect }) => {
    await workHours(h, expect, USER, SAM_HOURS);
    const cal = await calendar(h, expect, 'Intro call', { timeZone: LONDON, durationMinutes: 30, slotIntervalMinutes: 30, assignment: oneUser(h, USER) });
    expect.equal([cal.name, cal.timeZone, cal.durationMinutes, cal.slotIntervalMinutes, cal.assignment.userIds], ['Intro call', LONDON, 30, 30, [userId(h, USER)]], 'the Calendar has those options');
    const slots = await slotsOn(h, expect, cal.id, freshDay(1));
    expect.ok(slots.length > 0, "it offers Sam's open slots at once");
    expect.ok(slots.every((s) => s.userIds.includes(userId(h, USER))), 'the slots are with Sam');
    await loggedBy(h, expect, cal.id, ADMIN, 'creating the Calendar');
    expect.equal((await entries(h, cal.id)).length, 1, 'in one Activity log entry');
  },

  'calendars.calendar.create.ac2': async ({ h, expect }) => {
    try {
      const date = freshDay(5);
      const allWeek = hours(LONDON, ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], [['09:00', '17:00']]);
      await workHours(h, expect, USER, allWeek);
      await workHours(h, expect, KIM, allWeek);
      const spin = await calendar(h, expect, 'Spin class', { preset: 'class', seats: 12, durationMinutes: 45, slotIntervalMinutes: 60, assignment: oneUser(h, USER) });
      expect.equal(spin.seats, 12, 'the Class preset with 12 seats');
      const ada1 = await ada(h, expect);
      const earlier = await bookAt(h, expect, spin.id, { contactId: ada1.id }, date, '10:00', LONDON);
      const changed = await done(
        expect,
        rest(h, ADMIN),
        K.CalendarUpdate,
        { id: spin.id, assignment: { mode: 'round-robin', userIds: [userId(h, USER), userId(h, KIM)] }, seats: 1 },
        'changing it to round robin with one seat',
      );
      expect.equal([changed.id, changed.link], [spin.id, spin.link], 'the same Calendar keeps its id and link');
      expect.equal((await getBooking(h, expect, earlier.id, ADMIN)).status, 'booked', 'its earlier booking stays');
      const another = await ada(h, expect);
      const next = await bookAt(h, expect, spin.id, { contactId: another.id }, date, '12:00', LONDON);
      expect.equal(next.seats, 1, 'a new booking takes one seat');
      expect.ok(next.userIds.length === 1 && [userId(h, USER), userId(h, KIM)].includes(next.userIds[0] ?? ''), 'with Sam or Kim');
    } finally {
      await release(h);
    }
  },

  'calendars.calendar.create.ac3': async ({ h, expect }) => {
    const name = `No rights ${freshDay()}`;
    await withRole(h, USER, NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, USER), K.CalendarCreate, { name, timeZone: LONDON }), 'creating a Calendar without manage settings');
    });
    expect.ok(!(await listed(h, expect, false)).some((c) => c.name === name), 'nothing is written');
  },

  'calendars.calendar.create.ac4': async ({ h, expect }) => {
    const name = `No seats ${freshDay()}`;
    refused(expect, await call(rest(h, ADMIN), K.CalendarCreate, { name, timeZone: LONDON, seats: 0 }), 'invalid_input', 'a Calendar with 0 seats', 'seats');
    expect.ok(!(await listed(h, expect, false)).some((c) => c.name === name), 'nothing is written');
  },

  'calendars.calendar.create.ac5': async ({ h, expect }) => {
    const name = `Offset zone ${freshDay()}`;
    const text = refused(expect, await call(rest(h, ADMIN), K.CalendarCreate, { name, timeZone: 'GMT+2' }), 'invalid_input', "the zone 'GMT+2'", 'timeZone');
    mentions(expect, text, ['Europe/'], 'the error gives a named zone as an example');
    expect.ok(!(await listed(h, expect, false)).some((c) => c.name === name), 'nothing is written');
  },

  'calendars.calendar.create.ac6': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, K.CalendarGet, { id: cal.id });
    const none = await call(birch, K.CalendarGet, { id: MISSING });
    refused(expect, theirs, 'not_found', "Birch's Admin fetching Acme's Calendar");
    refused(expect, none, 'not_found', 'an id that never existed');
    expect.equal(theirs.ok ? null : theirs.error.message, none.ok ? null : none.error.message, 'exactly as for an id that never existed');
  },

  'calendars.calendar.create.ac7': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const cal = await done(expect, assistant.driver('mcp'), K.CalendarCreate, { name: 'Intro call', timeZone: LONDON, assignment: oneUser(h, USER) }, 'the assistant creating Intro call');
    await getCalendar(h, expect, cal.id);
    await byAssistant(h, expect, cal.id, assistant.grant.id, ADMIN, 'the assistant creating the Calendar');
  },

  'calendars.calendar.create.ac8': async ({ h, expect }) => {
    await workHours(h, expect, USER, SAM_HOURS);
    const cal = await calendar(h, expect, 'Intro call', { assignment: oneUser(h, USER) });
    await undoLast(h, expect, rest(h, ADMIN), cal.id, 'undoing the create');
    refused(expect, await call(rest(h, ADMIN), K.CalendarGet, { id: cal.id }), 'not_found', 'the Calendar is gone from the live list');
    expect.ok((await listed(h, expect, true)).some((c) => c.id === cal.id), 'it moves to the trash');
    const slots = await call(rest(h, USER), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1) });
    expect.ok(!slots.ok || (slots.data as { slots: unknown[] }).slots.length === 0, 'it offers no slots');
  },

  'calendars.calendar.create.ac9': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, SAM_HOURS);
      const cal = await calendar(h, expect, 'Intro call', { assignment: oneUser(h, USER), durationMinutes: 45, slotIntervalMinutes: 15, bufferAfterMinutes: 10 });
      const a = await ada(h, expect);
      await bookAt(h, expect, cal.id, { contactId: a.id }, freshDay(1), '10:00', LONDON);
      const copy = await done(expect, rest(h, ADMIN), K.CalendarDuplicate, { id: cal.id }, 'duplicating Intro call');
      expect.ok(copy.id !== cal.id && copy.link !== cal.link, 'a new Calendar under a new link');
      expect.equal(
        [copy.timeZone, copy.durationMinutes, copy.slotIntervalMinutes, copy.bufferAfterMinutes, copy.assignment.userIds],
        [cal.timeZone, cal.durationMinutes, cal.slotIntervalMinutes, cal.bufferAfterMinutes, cal.assignment.userIds],
        'with the same options',
      );
      const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'all', calendarIds: [copy.id] }, "listing the copy's bookings");
      expect.equal(list.bookings.length, 0, 'and no bookings');
    } finally {
      await release(h);
    }
  },

  'calendars.calendar.delete.ac1': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const screen = await calendarsPage(h, ADMIN);
    await rowOf(screen, 'calendar-row', cal.link).getByTestId('calendar-menu').click({ timeout: 20_000 });
    await screen.getByTestId('calendar-delete').click();
    expect.ok(await toastSays(screen, 'is in the trash'), 'deleting Intro call on the web');
    expect.ok(await rowOf(screen, 'calendar-row', cal.link).waitFor({ state: 'detached', timeout: 20_000 }).then(() => true, () => false), 'it leaves the list on the web');
    expect.ok(!(await listed(h, expect, false)).some((c) => c.id === cal.id), 'it leaves the list');
    const inTrash = (await listed(h, expect, true)).find((c) => c.id === cal.id);
    expect.ok(inTrash?.deletedAt, 'it shows in the trash with its deletion date');
    const page = await done(expect, visitor(h), K.PageGet, { link: cal.link }, 'opening its booking page');
    expect.equal(page.available, false, 'its booking page says it is not available');
  },

  'calendars.calendar.delete.ac2': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    await withRole(h, USER, NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, USER), K.CalendarDelete, { id: cal.id }), 'deleting without manage settings');
    });
    expect.equal((await getCalendar(h, expect, cal.id)).deletedAt, null, 'the Calendar is unchanged');
  },

  'calendars.calendar.delete.ac3': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const d = rest(h, ADMIN);
    await done(expect, d, K.CalendarDelete, { id: cal.id }, 'deleting it once');
    const before = (await entries(h, cal.id)).length;
    await done(expect, d, K.CalendarDelete, { id: cal.id }, 'deleting it again through REST');
    expect.equal((await entries(h, cal.id)).length, before, 'nothing changes');
  },

  'calendars.calendar.delete.ac4': async ({ h, expect }) => {
    try {
      await workHours(h, expect, USER, SAM_HOURS);
      const cal = await calendar(h, expect, 'Intro call', { assignment: oneUser(h, USER) });
      const a = await ada(h, expect);
      await bookAt(h, expect, cal.id, { contactId: a.id }, freshDay(1), '10:00', LONDON);
      expect.ok((await done(expect, rest(h, ADMIN), K.CalendarDelete, { id: cal.id }, 'deleting a Calendar with a future booking')).deletedAt !== null, 'the Calendar goes to the trash');
    } finally {
      await release(h);
    }
  },

  'calendars.calendar.delete.ac5': async ({ h, expect }) => {
    await workHours(h, expect, USER, SAM_HOURS);
    const cal = await calendar(h, expect, 'Intro call', { assignment: oneUser(h, USER), bufferBeforeMinutes: 5 });
    await done(expect, rest(h, ADMIN), K.CalendarDelete, { id: cal.id }, 'deleting it');
    const back = await done(expect, rest(h, ADMIN), K.CalendarRestore, { id: cal.id }, 'restoring it');
    expect.equal([back.link, back.durationMinutes, back.bufferBeforeMinutes, back.deletedAt], [cal.link, cal.durationMinutes, 5, null], 'it is back with the same link and options');
    expect.ok((await slotsOn(h, expect, cal.id, freshDay(1))).length > 0, 'it offers slots again');
  },

  'calendars.calendar.delete.ac6': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const page = await calendarsPage(h, ADMIN);
    await rowOf(page, 'calendar-row', cal.link).getByTestId('calendar-menu').click({ timeout: 20_000 });
    await page.getByTestId('calendar-delete').click();
    expect.ok(await toastSays(page, 'is in the trash'), 'deleting it on the web');
    const row = rowOf(page, 'calendar-row', cal.link);
    expect.ok(await row.waitFor({ state: 'hidden', timeout: 20_000 }).then(() => true, () => false), 'it leaves the list on the web');
    const deleteEntry = await lastEntry(h, cal.id);
    await page.getByTestId('toast').filter({ hasText: 'is in the trash' }).getByRole('button', { name: 'Undo' }).click({ timeout: 20_000 });
    expect.ok(await toastSays(page, 'Undone'), 'undoing the delete on the web');
    expect.ok(await row.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), 'the Calendar is listed again on the web');
    expect.equal((await getCalendar(h, expect, cal.id)).deletedAt, null, 'the Calendar is back');
    const all = await entries(h, cal.id);
    expect.ok(all.some((e) => e.id === deleteEntry.id) && all.some((e) => e.undoOf === deleteEntry.id), 'both the delete and the undo stay in the Activity log');
  },

  'calendars.calendar.delete.ac7': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call');
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const deleted = await done(expect, assistant.driver('mcp'), K.CalendarDelete, { id: cal.id }, 'the assistant deleting Intro call');
    expect.ok(deleted.deletedAt !== null, 'the Calendar goes to the trash without waiting for a person');
    expect.ok((await listed(h, expect, true)).some((c) => c.id === cal.id), 'it is in the trash');
    await byAssistant(h, expect, cal.id, assistant.grant.id, ADMIN, 'the assistant deleting the Calendar');
  },
  'calendars.calendar.create.ac10': async ({ h, expect }) => {
    await workHours(h, expect, USER, allDay('Europe/London'));
    const intro = await calendar(h, expect, `Intro call ${Date.now()}`, { timeZone: 'Europe/London', assignment: oneUser(h, USER) });
    const a = await ada(h, expect);
    const day = freshDay();
    try {
      await bookAt(h, expect, intro.id, { contactId: a.id }, day, '10:00', 'Europe/London');
      const paying = await paymentAccount(h, expect, 'Acme');
      await done(expect, rest(h, ADMIN), K.CalendarUpdate, { id: intro.id, payment: { price: gbp(60), deposit: null, paymentAccountId: paying.id, holdSeconds: 600, refundFullHoursBefore: null, chargeRestHoursBefore: null } }, "'Intro call' takes payment");
      const snap = await done(expect, account(h), N.SnapshotCreate, { name: `Acme intro ${Date.now()}`, fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'calendar', id: intro.id }] }, "a Snapshot of Acme holding 'Intro call'");
      const preview = await done(expect, account(h), N.ApplyPreview, { id: snap.id, subAccountIds: [sub(h, 'Cedar')] }, 'previewing the apply to Cedar');
      const needs = (preview.results[0]?.bindings ?? []).map((b) => b.kind).sort();
      expect.ok(needs.includes('user') && needs.includes('payment-account'), `the copy needs a Cedar User and a Cedar Payment account, got ${JSON.stringify(needs)}`);
      const job = await apply(h, expect, { id: snap.id, subAccountIds: [sub(h, 'Cedar')] }, 'applying the Snapshot to Cedar');
      const copied = job.results[0]?.copied.find((c) => c.kind === 'calendar' && c.sourceId === intro.id);
      expect.ok(copied, `Cedar gets 'Intro call', got ${JSON.stringify(job.results)}`);
      const inCedar = await getCalendar(h, expect, copied?.newId ?? '', 'Cedar Admin', 'Cedar');
      expect.equal([copied?.enabled, inCedar.active], [false, false], "Cedar's 'Intro call' is switched off until its User and Payment account are bound");
      const theirs = await done(expect, rest(h, 'Cedar Admin', 'Cedar'), K.BookingList, { filter: 'all', calendarIds: [inCedar.id], from: day, to: day }, "Cedar's bookings on it");
      expect.equal(theirs.bookings.length, 0, 'no booking from Acme is copied');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
