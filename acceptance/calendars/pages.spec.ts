// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as C from '../contracts/contacts.ts';
import type { In } from '../contracts/shared.ts';
import {
  K, NO_CREATE, NO_SETTINGS, WEEKDAYS, asStaffReads, cast, calendar, call, done, forbidden, freshDay, hours, instant, mentions, offers, oneUser, refused, release, rest, slotsOn, track, userId, visitor,
  withRole, workHours,
} from '../_support/calendars.ts';
import { paymentAccount, product } from '../_support/payments.ts';
import { ADA, PAY_TOOLS, person, pay, settled, sleep, usdm } from './helpers-booking.ts';
import { ident } from '../_support/steps.ts';
import { calendarsPage, rowOf, toastSays } from './web.ts';

const ZONE = 'Europe/London';
const DUBAI = 'Asia/Dubai';
const BASE = ['calendars.create', 'calendars.schedules.set', 'calendars.bookings.cancel', 'contacts.create'] as const;

export const uses = {
  'calendars.booking-page.publish.ac1': [...BASE, 'calendars.pages.get', 'contacts.list'],
  'calendars.booking-page.publish.ac2': [...BASE, 'consent.list'],
  'calendars.booking-page.publish.ac3': [...BASE, 'contacts.list'],
  'calendars.booking-page.publish.ac4': [...BASE, 'calendars.pages.get'],
  'calendars.booking-page.publish.ac5': [...BASE],
  'calendars.booking-page.publish.ac6': [...BASE, 'calendars.pages.get', 'calendars.slots.list'],
  'calendars.link.one-time.ac1': [...BASE, 'calendars.pages.get', 'calendars.bookings.create'],
  'calendars.link.one-time.ac2': [...BASE, 'calendars.pages.get', 'calendars.bookings.create'],
  'calendars.link.one-time.ac3': [...BASE],
  'calendars.link.one-time.ac4': [...BASE, 'calendars.pages.get', 'calendars.slots.list'],
  'calendars.group.manage.ac1': [...BASE, 'calendars.pages.get', 'calendars.bookings.create'],
  'calendars.group.manage.ac2': [...BASE],
  'calendars.group.manage.ac3': [...BASE, 'calendars.pages.get'],
  'calendars.group.manage.ac4': [...BASE, 'calendars.pages.get', 'calendars.bookings.create'],
  'calendars.service.menu.ac1': [...BASE, ...PAY_TOOLS, 'calendars.bookings.get'],
  'calendars.service.menu.ac2': [...BASE, ...PAY_TOOLS, 'calendars.slots.list'],
  'calendars.service.menu.ac3': [...BASE, ...PAY_TOOLS],
  'calendars.service.menu.ac4': [...BASE, ...PAY_TOOLS, 'calendars.slots.list'],
  'calendars.service.menu.ac5': [...BASE, ...PAY_TOOLS, 'payments.products.create', 'calendars.bookings.get'],
};

type H = Parameters<typeof workHours>[0];
type E = Parameters<typeof workHours>[1];

async function introCall(h: H, expect: E, name = 'Intro call') {
  await workHours(h, expect, 'Sam', hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
  return calendar(h, expect, name, { timeZone: ZONE, assignment: oneUser(h, 'Sam') });
}

async function publishPage(h: H, expect: E, calendarId: string, change: Omit<In<typeof K.PageUpdate>, 'calendarId'> = {}) {
  return done(expect, rest(h, 'Acme Admin'), K.PageUpdate, { calendarId, published: true, ...change }, 'publishing the booking page');
}

async function contactsWith(h: H, expect: E, email: string): Promise<string[]> {
  const list = await done(expect, rest(h, 'Acme Admin'), C.ContactList, { filter: { field: 'email', op: 'is', value: email } }, `finding Contacts with ${email}`);
  return list.contacts.map((c) => c.id);
}

const visitorPage = (h: H, expect: E, link: string) => done(expect, visitor(h), K.PageGet, { link }, 'opening the page');

async function birchMenu(h: H, expect: E, addOn = false) {
  await workHours(h, expect, 'Lee', hours(DUBAI, WEEKDAYS, [['09:00', '18:00']]), 'Birch');
  const account = await paymentAccount(h, expect, 'Birch');
  const payment = (price: number) => ({ price: usdm(price), deposit: null, paymentAccountId: account.id, holdSeconds: 600, refundFullHoursBefore: null, chargeRestHoursBefore: null });
  const birch = { subAccount: 'Birch' };
  const assignment = { mode: 'one' as const, userIds: [userId(h, 'Lee')], bookerPicks: false };
  const haircut = await calendar(h, expect, 'Haircut', { timeZone: DUBAI, durationMinutes: 45, slotIntervalMinutes: 15, assignment, payment: payment(30) }, birch);
  const colour = await calendar(h, expect, 'Colour', { timeZone: DUBAI, durationMinutes: 60, slotIntervalMinutes: 15, assignment, payment: payment(50) }, birch);
  const menu = await done(
    expect,
    rest(h, 'Birch Admin', 'Birch'),
    K.MenuUpdate,
    {
      categories: [
        {
          name: 'Hair',
          services: [
            { calendarId: haircut.id, price: usdm(30), addOns: addOn ? [{ name: 'Deep conditioning', price: usdm(10), extraMinutes: 15 }] : [] },
            { calendarId: colour.id, price: usdm(50), addOns: [] },
          ],
        },
      ],
    },
    "setting Birch's service menu",
  );
  return { haircut, colour, menu, paymentAccountId: account.id };
}

const ZYGMUNT = () => person('Zygmunt');

export default {
  'calendars.booking-page.publish.ac1': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      await publishPage(h, expect, cal.id);
      const email = person('Ada').email ?? '';
      const existing = await done(expect, rest(h, 'Acme Admin'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email }, 'Ada already exists');
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: { firstName: 'Ada', email }, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, 'a visitor with her email books 10:00'));
      expect.equal((await asStaffReads(h, expect, booked)).contactId, existing.id, "Ada's existing Contact gets the booking");
      expect.equal(await contactsWith(h, expect, email), [existing.id], 'no second Contact is made');
    } finally {
      await release(h);
    }
  },

  'calendars.booking-page.publish.ac2': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const wording = 'Yes, Acme may text me offers. Reply STOP to stop.';
      await publishPage(h, expect, cal.id, { form: { fields: [], consent: { wording, purpose: 'marketing' } } });
      const who = { ...person('Ada'), phone: ident(h, '+12025550143') };
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: who, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE, consent: true }, 'Ada ticks the box and books'));
      const text = JSON.stringify(await done(expect, rest(h, 'Acme Admin'), CS.ConsentList, { contactId: (await asStaffReads(h, expect, booked)).contactId }, 'reading the consent ledger'));
      expect.ok(text.includes(wording), 'the ledger holds the exact wording');
      expect.ok(text.includes(cal.link) || text.includes(cal.id), 'and the page it was given on');
    } finally {
      await release(h);
    }
  },

  'calendars.booking-page.publish.ac3': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    await publishPage(h, expect, cal.id, { form: { fields: [{ key: 'company-size', label: 'Company size', required: true }], consent: null } });
    const who = person('Ada');
    refused(
      expect,
      await call(visitor(h), K.BookingCreate, { calendarId: cal.id, person: who, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE, answers: {} }),
      'invalid_input',
      "booking without 'Company size'",
      'answers.company-size',
    );
    expect.equal(await contactsWith(h, expect, who.email ?? ''), [], 'no Contact is written');
  },

  'calendars.booking-page.publish.ac4': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const page = await publishPage(h, expect, cal.id, { form: { fields: [{ key: 'goal', label: 'Your goal', required: false }], consent: null } });
    await withRole(h, 'Sam', NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, 'Sam'), K.PageUpdate, { calendarId: cal.id, form: { fields: [], consent: null } }), 'changing the form');
    });
    const seen = await visitorPage(h, expect, page.link);
    expect.equal(seen.form.fields.map((f) => f.key), ['goal'], 'the page is unchanged');
  },

  'calendars.booking-page.publish.ac5': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      await publishPage(h, expect, cal.id);
      const day = freshDay(1);
      const email = person('bob').email ?? '';
      const bob = await done(expect, rest(h, 'Acme Admin'), C.ContactCreate, { firstName: 'Bob', lastName: 'Bobsworth', email, city: 'Lyon' }, 'Bob exists');
      const upcoming = track(await done(expect, rest(h, 'Sam'), K.BookingCreate, { calendarId: cal.id, contactId: bob.id, local: { date: day, time: '11:00' }, timeZone: ZONE }, 'Bob has an upcoming booking'));
      const outcome = await call(visitor(h), K.BookingCreate, { calendarId: cal.id, person: { firstName: 'Visitor', email }, local: { date: day, time: '14:00' }, timeZone: ZONE });
      const made = track(expect.done<{ id: string }>(outcome, "a visitor types Bob's email and books"));
      expect.ok(made.id !== upcoming.id, 'the booking is made');
      const text = JSON.stringify(outcome.ok ? outcome.data : null);
      for (const secret of ['Bob', 'Bobsworth', 'Lyon', upcoming.id]) expect.ok(!text.includes(secret), `nothing in the response shows "${secret}"`);
    } finally {
      await release(h);
    }
  },

  'calendars.booking-page.publish.ac6': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const page = await publishPage(h, expect, cal.id, { fixedTimeZone: true });
    const seen = await visitorPage(h, expect, page.link);
    expect.equal([seen.timeZone, seen.fixedTimeZone], [ZONE, true], 'times show in the Calendar zone, which cannot be changed');
    const slots = await done(expect, visitor(h), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1), timeZone: 'America/New_York' }, 'a New York visitor lists slots');
    expect.equal(slots.timeZone, ZONE, 'the slots stay in Europe/London');
  },

  'calendars.link.one-time.ac1': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const page = await calendarsPage(h, 'Sam');
      await rowOf(page, 'calendar-row', cal.link).getByTestId('calendar-menu').click({ timeout: 20_000 });
      await page.getByTestId('calendar-one-time-link').click();
      await page.locator('#one-time-contact').click();
      await page.locator('input[role="combobox"]').fill(ada.email ?? '');
      const options = page.getByRole('option');
      for (let tries = 0; tries < 100 && (await options.count()) !== 1; tries++) await page.waitForTimeout(100);
      expect.equal(await options.count(), 1, "the picker finds Ada by her email");
      await options.first().click();
      await page.getByTestId('one-time-link-submit').click();
      const url = ((await page.getByTestId('one-time-link-url').textContent({ timeout: 20_000 })) ?? '').trim();
      const link = { url, token: url.split('/').filter(Boolean).at(-1) ?? '' };
      expect.ok(/\/book\/[^/]+$/.test(url), `a one-time link for Ada on the web: ${url}`);
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), linkToken: link.token, local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, 'Ada books through it'));
      expect.equal([booked.status, (await asStaffReads(h, expect, booked)).contactId], ['booked', ada.id], 'Ada is booked');
      const seen = await visitorPage(h, expect, link.url);
      expect.equal(seen.available, false, 'the link no longer offers booking');
      mentions(expect, seen.message ?? '', ['used'], 'it says it has been used');
    } finally {
      await release(h);
    }
  },

  'calendars.link.one-time.ac2': async ({ h, expect }) => {
    try {
      const cal = await introCall(h, expect);
      const ada = await cast(h, expect, 'Ada Lovelace');
      const link = await done(expect, rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id, contactId: ada.id }, 'a one-time link for Ada');
      const day = freshDay(1);
      track(await done(expect, visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), linkToken: link.token, local: { date: day, time: '10:00' }, timeZone: ZONE }, 'the link is used'));
      refused(expect, await call(visitor(h), K.BookingCreate, { calendarId: cal.id, person: ADA(h), linkToken: link.token, local: { date: day, time: '11:00' }, timeZone: ZONE }), 'invalid_input', 'booking through the used link', 'linkToken');
      const seen = await visitorPage(h, expect, link.url);
      expect.equal(seen.available, false, 'the page offers nothing');
      mentions(expect, seen.message ?? '', ['no longer'], 'the page says the link no longer works');
    } finally {
      await release(h);
    }
  },

  'calendars.link.one-time.ac3': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    await withRole(h, 'Sam', NO_CREATE, async () => {
      forbidden(expect, await call(rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id }), 'a one-time link without create in Calendars');
    });
  },

  'calendars.link.one-time.ac4': async ({ h, expect }) => {
    const cal = await introCall(h, expect);
    const ada = await cast(h, expect, 'Ada Lovelace');
    const link = await done(expect, rest(h, 'Sam'), K.LinkCreate, { calendarId: cal.id, contactId: ada.id, expiresAt: new Date(Date.now() + 2_000).toISOString() }, 'a short-lived link for Ada');
    await sleep(3_000);
    const seen = await visitorPage(h, expect, link.url);
    expect.equal(seen.available, false, 'the expired link offers nothing');
    mentions(expect, seen.message ?? '', ['expired'], 'the page says the link has expired');
    const slots = await call(visitor(h), K.SlotsList, { calendarId: cal.id, from: freshDay(1), to: freshDay(1), linkToken: link.token });
    expect.ok(!slots.ok || (slots.data as { slots: unknown[] }).slots.length === 0, 'no slots are offered through it');
  },

  'calendars.group.manage.ac1': async ({ h, expect }) => {
    try {
      const intro = await introCall(h, expect);
      const consultation = await calendar(h, expect, 'Consultation', { timeZone: ZONE, durationMinutes: 60, slotIntervalMinutes: 60, assignment: oneUser(h, 'Sam') });
      const page = await calendarsPage(h, 'Acme Admin', 'groups');
      await page.getByTestId('create-groups').click({ timeout: 20_000 });
      await page.getByTestId('group-name').fill('Sales');
      await page.locator(`#group-cal-${intro.id}`).click();
      await page.locator(`#group-cal-${consultation.id}`).click();
      await page.getByTestId('calendar-group-dialog-submit').click();
      const row = page.locator('[data-testid="calendar-group-row"][data-name="Sales"]').first();
      await row.waitFor({ state: 'visible', timeout: 20_000 });
      const group = { link: ((await row.locator('a').first().textContent()) ?? '').trim() };
      expect.ok(group.link.length > 0, "grouping them as 'Sales' on the web");
      const seen = await visitorPage(h, expect, group.link);
      expect.equal(seen.calendars.map((c) => c.id).sort(), [intro.id, consultation.id].sort(), 'the group page lists both');
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: consultation.id, person: person('Ada'), local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, "a booker picks 'Consultation' and books"));
      expect.equal(booked.status, 'booked', 'the booker can book');
    } finally {
      await release(h);
    }
  },

  'calendars.group.manage.ac2': async ({ h, expect }) => {
    const intro = await introCall(h, expect);
    await withRole(h, 'Sam', NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, 'Sam'), K.GroupCreate, { name: 'Sales', calendarIds: [intro.id] }), 'making a group');
    });
  },

  'calendars.group.manage.ac3': async ({ h, expect }) => {
    const intro = await introCall(h, expect);
    const group = await done(expect, rest(h, 'Acme Admin'), K.GroupCreate, { name: 'Sales', calendarIds: [intro.id] }, "the 'Sales' group");
    const birch = await calendar(h, expect, 'Birch call', { timeZone: ZONE }, { subAccount: 'Birch' });
    refused(expect, await call(rest(h, 'Acme Admin'), K.GroupUpdate, { id: group.id, calendarIds: [intro.id, birch.id] }), 'not_found', "adding a Birch Calendar to Acme's group");
    expect.equal((await visitorPage(h, expect, group.link)).calendars.map((c) => c.id), [intro.id], 'the group is unchanged');
  },

  'calendars.group.manage.ac4': async ({ h, expect }) => {
    try {
      const intro = await introCall(h, expect);
      const group = await done(expect, rest(h, 'Acme Admin'), K.GroupCreate, { name: 'Sales', calendarIds: [intro.id] }, "the live 'Sales' group");
      const page = await calendarsPage(h, 'Acme Admin', 'groups');
      await rowOf(page, 'calendar-group-row', group.link).getByTestId('calendar-group-active').click({ timeout: 20_000 });
      expect.ok(await toastSays(page, "page is off"), 'deactivating it on the web');
      const seen = await visitorPage(h, expect, group.link);
      expect.equal(seen.available, false, 'the group page says it is not available');
      const booked = track(await done(expect, visitor(h), K.BookingCreate, { calendarId: intro.id, person: person('Ada'), local: { date: freshDay(1), time: '10:00' }, timeZone: ZONE }, "booking 'Intro call' on its own page"));
      expect.equal(booked.status, 'booked', "'Intro call' still takes bookings");
    } finally {
      await release(h);
    }
  },

  'calendars.service.menu.ac1': async ({ h, expect }) => {
    try {
      const { haircut, colour, paymentAccountId } = await birchMenu(h, expect);
      const day = freshDay(2);
      const made = track(
        await done(
          expect,
          visitor(h, 'Birch'),
          K.BookingCreate,
          { calendarId: haircut.id, services: [{ calendarId: haircut.id, addOnIds: [] }, { calendarId: colour.id, addOnIds: [] }], person: ZYGMUNT(), local: { date: day, time: '10:00' }, timeZone: DUBAI },
          'Zygmunt picks both services for 10:00',
        ),
      );
      for (const b of made.visit) track(b);
      await pay(h, expect, made, paymentAccountId, 'Birch');
      const first = await settled(h, expect, made.id, (b) => b.status === 'booked', 'the visit is paid', 'Birch Admin', 'Birch');
      const other = made.visit.find((b) => b.calendarId === colour.id) ?? made.visit[0];
      const second = await settled(h, expect, other?.id ?? '', (b) => b.status === 'booked', 'the second service is booked', 'Birch Admin', 'Birch');
      const [haircutB, colourB] = first.calendarId === haircut.id ? [first, second] : [second, first];
      expect.equal(Date.parse(haircutB.start), Date.parse(instant(day, '10:00', DUBAI)), "'Haircut' at 10:00");
      expect.equal(Date.parse(colourB.start), Date.parse(instant(day, '10:45', DUBAI)), "'Colour' at 10:45");
      expect.equal(haircutB.payment.paymentIds.length, 1, 'one payment');
      expect.equal(haircutB.payment.paymentIds, colourB.payment.paymentIds, 'both paid in one payment');
    } finally {
      await release(h, ['Birch']);
    }
  },

  'calendars.service.menu.ac2': async ({ h, expect }) => {
    try {
      const { haircut, colour } = await birchMenu(h, expect);
      const day = freshDay(2);
      const other = await done(expect, rest(h, 'Birch Admin', 'Birch'), C.ContactCreate, { firstName: 'Walk-in', email: person('walkin').email ?? '' }, 'another client');
      track(await done(expect, rest(h, 'Birch Admin', 'Birch'), K.BookingCreate, { calendarId: colour.id, contactId: other.id, local: { date: day, time: '10:45' }, timeZone: DUBAI }, 'Lee is booked from 10:45'));
      const pair = await slotsOn(h, expect, haircut.id, day, { serviceIds: [haircut.id, colour.id], timeZone: DUBAI }, visitor(h, 'Birch'));
      expect.ok(!offers(pair, instant(day, '10:00', DUBAI)), '10:00 is not offered for the pair');
      const charges = h.fakes.payments.sent.length;
      refused(
        expect,
        await call(visitor(h, 'Birch'), K.BookingCreate, { calendarId: haircut.id, services: [{ calendarId: haircut.id, addOnIds: [] }, { calendarId: colour.id, addOnIds: [] }], person: ZYGMUNT(), local: { date: day, time: '10:00' }, timeZone: DUBAI }),
        'invalid_input',
        'a direct request for 10:00',
      );
      expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
    } finally {
      await release(h, ['Birch']);
    }
  },

  'calendars.service.menu.ac3': async ({ h, expect }) => {
    await birchMenu(h, expect);
    await withRole(h, 'Lee', NO_SETTINGS, async () => {
      forbidden(expect, await call(rest(h, 'Lee', 'Birch'), K.MenuUpdate, { categories: [{ name: 'Nails', services: [] }] }), 'adding a category');
    });
  },

  'calendars.service.menu.ac4': async ({ h, expect }) => {
    try {
      const { haircut, colour, menu } = await birchMenu(h, expect, true);
      const addOn = menu.categories.flatMap((c) => c.services).find((s) => s.calendarId === haircut.id)?.addOns.find((a) => a.name === 'Deep conditioning');
      expect.ok(addOn, "the menu has 'Deep conditioning'");
      const day = freshDay(2);
      const other = await done(expect, rest(h, 'Birch Admin', 'Birch'), C.ContactCreate, { firstName: 'Walk-in', email: person('walkin').email ?? '' }, 'another client');
      track(await done(expect, rest(h, 'Birch Admin', 'Birch'), K.BookingCreate, { calendarId: colour.id, contactId: other.id, local: { date: day, time: '10:45' }, timeZone: DUBAI }, 'Lee is booked from 10:45'));
      const plain = await slotsOn(h, expect, haircut.id, day, { timeZone: DUBAI }, visitor(h, 'Birch'));
      expect.ok(offers(plain, instant(day, '10:00', DUBAI)), 'without the add-on, 10:00 fits 45 minutes');
      const longer = await slotsOn(h, expect, haircut.id, day, { timeZone: DUBAI, addOnIds: [addOn?.id ?? ''] }, visitor(h, 'Birch'));
      expect.ok(!offers(longer, instant(day, '10:00', DUBAI)), 'with the add-on, 10:00 has no 60 free minutes');
      expect.ok(offers(longer, instant(day, '09:30', DUBAI)), 'starts with 60 free minutes are offered');
    } finally {
      await release(h, ['Birch']);
    }
  },

  'calendars.service.menu.ac5': async ({ h, expect }) => {
    try {
      const { haircut, paymentAccountId } = await birchMenu(h, expect);
      const oil = await product(h, expect, { name: 'Hair oil', oneTime: usdm(12), monthly: null, who: 'Birch Admin', subAccount: 'Birch' });
      const zygmunt = await cast(h, expect, 'Zygmunt');
      const made = track(
        await done(expect, rest(h, 'Birch User', 'Birch'), K.BookingCreate, { calendarId: haircut.id, contactId: zygmunt.id, local: { date: freshDay(2), time: '10:00' }, timeZone: DUBAI, productIds: [oil.id] }, "booking Zygmunt with 'Hair oil'"),
      );
      await pay(h, expect, made, paymentAccountId, 'Birch');
      const paid = await settled(h, expect, made.id, (b) => b.status === 'booked', 'the booking is paid', 'Birch Admin', 'Birch');
      expect.ok(paid.lines.some((l) => l.kind === 'product' && l.name === 'Hair oil'), "'Hair oil' is listed on the booking");
      expect.equal(paid.payment.paymentIds.length, 1, 'it is paid in the same payment');
    } finally {
      await release(h, ['Birch']);
    }
  },
} satisfies Bindings;
