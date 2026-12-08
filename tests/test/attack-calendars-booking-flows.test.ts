// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ADMIN, BRAND, allDay, calendar, contact, daily, freshDay, instant, lastSeatOnce, ok, rest, roomCalendar, said, slotsOn, userId, type BookingOut, type CalendarOut } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

let h: Harness;
let browser: HarnessBrowser;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
  browser = await h.browser();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const WAIT = 20_000;
const LONDON = 'Europe/London';
const TAG = newId().slice(-6);
const admin = () => rest(h, ADMIN);
const host = () => h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const usd = (dollars: number) => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });

type Surface = 'rest' | 'mcp' | 'cli';
const SURFACES: readonly Surface[] = ['rest', 'mcp', 'cli'];
type VisitorSurface = 'rest' | 'cli';
const VISITOR_SURFACES: readonly VisitorSurface[] = ['rest', 'cli'];
const visitorOn = (surface: Surface): Driver => h.anonymous(BRAND, 'Acme').driver(surface);
const staffOn = (surface: Surface): Driver => (surface === 'mcp' ? h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp') : h.as(ADMIN, { subAccount: 'Acme' }).driver(surface));

let counter = 0;
const address = (first: string, last: string) => `${first}.${last}.${TAG}.${++counter}@example.com`.toLowerCase();

async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(500);
  }
}

const recipients = (m: EmailMessage) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase());
const wording = (m: EmailMessage) => `${m.subject}\n${m.text ?? ''}\n${m.html ?? ''}`;
const mailsTo = (mark: number, to: string) => h.fakes.email.sent.slice(mark).filter((m) => recipients(m).includes(to.toLowerCase()));
const mailedAbout = (mark: number, word: string) => [...new Set(h.fakes.email.sent.slice(mark).filter((m) => wording(m).includes(word)).flatMap(recipients))].sort();

const fieldsOf = (outcome: Outcome) => (outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path));
const refusedAt = (outcome: Outcome, path: string) => !outcome.ok && outcome.error.code === 'invalid_input' && fieldsOf(outcome).some((p) => p === path || p.startsWith(`${path}.`));

async function poll<T>(read: () => Promise<T | null>, ms = WAIT): Promise<T | null> {
  const until = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== null || Date.now() > until) return got;
    await sleep(250);
  }
}

async function liveAt(calendarId: string, start: string): Promise<{ id: string; seats: number; contact_id: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; seats: number; contact_id: string }>(
    `SELECT id, seats, contact_id FROM bookings WHERE calendar_id = $1 AND start_at = $2 AND status <> 'cancelled' AND (status <> 'held' OR hold_expires_at > now())`,
    [calendarId, start],
  );
  return rows;
}

function visitorBooks(d: Driver, calendarId: string, start: string, first: string, last: string, extra: Record<string, unknown> = {}): Promise<Outcome> {
  return d.call('calendars.bookings.create', { calendarId, start, person: { firstName: first, lastName: last, email: address(first, last) }, ...extra });
}

const DAY = 86_400_000;
const dayAhead = (days: number) => new Intl.DateTimeFormat('en-CA', { timeZone: LONDON, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * DAY));

type Page = Awaited<ReturnType<HarnessBrowser['page']>>;
type Locator = ReturnType<Page['locator']>;

async function visitorPage(link: string, query = ''): Promise<Page> {
  const page = await browser.page({ host: host(), timezoneId: LONDON });
  await page.goto(`${new URL(link, `https://${host()}`).href}${query}`);
  await page.getByTestId('booking-page').waitFor({ state: 'visible', timeout: WAIT });
  return page;
}

async function pickTime(page: Page, date: string, time: string, scope: Locator = page.getByTestId('booking-page')): Promise<Locator> {
  await scope.getByTestId('month-day').first().waitFor({ state: 'visible', timeout: WAIT });
  const day = scope.locator(`[data-testid="month-day"][data-date="${date}"]`);
  if ((await day.count()) === 0) await scope.getByTestId('month-next').click({ timeout: WAIT });
  await day.waitFor({ state: 'visible', timeout: WAIT });
  await day.click();
  const slot = page.getByTestId('booking-slot').filter({ hasText: new RegExp(`^\\s*${time}`) }).first();
  await slot.waitFor({ state: 'visible', timeout: WAIT });
  return slot;
}

async function fillPerson(page: Page, first: string, last: string, email: string): Promise<void> {
  await page.locator('#b-first').fill(first);
  await page.locator('#b-last').fill(last);
  await page.locator('#b-email').fill(email);
}

describe('guests', () => {
  it("regression: a visitor's two guests are each emailed once when the booking is made, moved and cancelled, never the change-or-cancel link, while the Contact gets their own confirmation with it", async () => {
    const name = 'Bayside Dental cleaning';
    const { cal } = await roomCalendar(h, { name });
    const day = freshDay(1);
    const rosa = address('rosa', 'delgado');
    const marcus = address('marcus', 'bell');
    const elena = address('elena', 'sokolova');
    const mark = h.fakes.email.sent.length;
    const made = ok<BookingOut>(
      await visitorOn('rest').call('calendars.bookings.create', {
        calendarId: cal.id,
        start: instant(day, '10:00', LONDON),
        person: { firstName: 'Rosa', lastName: 'Delgado', email: rosa },
        guests: [{ name: 'Marcus Bell', email: marcus }, { name: 'Elena Sokolova', email: elena }],
      }),
      'Rosa books with two guests',
    );
    const self = ok<{ selfService: { token: string; link: string } | null }>(await admin().call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService;
    const token = self?.token ?? '';
    await settle();
    const phase = (since: number) => ({ marcus: mailsTo(since, marcus).length, elena: mailsTo(since, elena).length, rosa: mailsTo(since, rosa).length });
    const atMade = phase(mark);
    const contactLinked = mailsTo(mark, rosa).some((m) => token !== '' && wording(m).includes(`https://${host()}/book/manage/${made.id}/${token}`));

    const moveMark = h.fakes.email.sent.length;
    ok(await visitorOn('rest').call('calendars.bookings.reschedule', { id: made.id, token, start: instant(day, '11:00', LONDON) }), 'Rosa moves it with her link');
    await settle();
    const atMoved = phase(moveMark);
    const movedSaysNewTime = mailsTo(moveMark, marcus).every((m) => /11:00/.test(wording(m)));

    const cancelMark = h.fakes.email.sent.length;
    ok(await admin().call('calendars.bookings.cancel', { id: made.id }), 'the front desk cancels it');
    await settle();
    const atCancelled = phase(cancelMark);

    const guestMails = [...mailsTo(mark, marcus), ...mailsTo(mark, elena)];
    const leaked = guestMails.filter((m) => wording(m).includes('/book/manage/') || (token !== '' && wording(m).includes(token))).map((m) => m.subject);
    expect(
      {
        atMade,
        atMoved,
        atCancelled,
        total: { marcus: mailsTo(mark, marcus).length, elena: mailsTo(mark, elena).length },
        contactLinked,
        movedSaysNewTime,
        leaked,
        mailedOnly: mailedAbout(mark, name).every((a) => [rosa, marcus, elena].includes(a)),
      },
      `subjects to Marcus: ${JSON.stringify(mailsTo(mark, marcus).map((m) => m.subject))}; mailed about it: ${JSON.stringify(mailedAbout(mark, name))}`,
    ).toEqual({
      atMade: { marcus: 1, elena: 1, rosa: 1 },
      atMoved: { marcus: 1, elena: 1, rosa: 1 },
      atCancelled: { marcus: 1, elena: 1, rosa: 1 },
      total: { marcus: 3, elena: 3 },
      contactLinked: true,
      movedSaysNewTime: true,
      leaked: [],
      mailedOnly: true,
    });
  });

  it('regression: with allowGuests off, a visitor booking with guests is refused at guests over REST, MCP and the CLI (the same call without guests books), and staff still add guests on every surface', async () => {
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental consultation' });
    ok(await admin().call('calendars.update', { id: cal.id, allowGuests: false }), 'switching guests off');
    const view = ok<{ calendars: { id: string; guests?: boolean }[] }>(await visitorOn('rest').call('calendars.pages.get', { link: cal.link }), 'the visitor reads the page');
    const day = freshDay(2);
    const visitors: Record<string, unknown> = {};
    for (const [i, surface] of VISITOR_SURFACES.entries()) {
      const start = instant(day, `${String(9 + i).padStart(2, '0')}:00`, LONDON);
      const guests = [{ name: 'Marcus Bell', email: address('marcus', 'bell') }];
      const withGuests = await visitorBooks(visitorOn(surface), cal.id, start, 'Rosa', 'Delgado', { guests });
      const writtenWith = (await liveAt(cal.id, start)).length;
      const without = await visitorBooks(visitorOn(surface), cal.id, start, 'Rosa', 'Delgado');
      visitors[surface] = { guestsRefused: refusedAt(withGuests, 'guests'), writtenWith, withoutBooks: without.ok, said: without.ok ? '' : said(without) };
    }
    const mcpStart = instant(day, '12:00', LONDON);
    const mcpOut = await visitorBooks(visitorOn('mcp'), cal.id, mcpStart, 'Rosa', 'Delgado', { guests: [{ name: 'Marcus Bell', email: address('marcus', 'bell') }] });
    const mcpVisitor = { code: mcpOut.ok ? 'ok' : mcpOut.error.code, written: (await liveAt(cal.id, mcpStart)).length };
    const staff: Record<string, unknown> = {};
    for (const [i, surface] of SURFACES.entries()) {
      const start = instant(day, `${String(14 + i).padStart(2, '0')}:00`, LONDON);
      const contactId = await contact(h, { firstName: 'Elena', lastName: 'Sokolova', email: address('elena', 'sokolova') });
      const made = await staffOn(surface).call('calendars.bookings.create', { calendarId: cal.id, contactId, start, guests: [{ name: 'Daniel Okafor', email: address('daniel', 'okafor') }] });
      staff[surface] = made.ok ? (made.data as BookingOut).guests.length : said(made);
    }
    expect({ pageGuests: view.calendars.find((c) => c.id === cal.id)?.guests, visitors, mcpVisitor, staff }).toEqual({
      pageGuests: false,
      visitors: Object.fromEntries(VISITOR_SURFACES.map((s) => [s, { guestsRefused: true, writtenWith: 0, withoutBooks: true, said: '' }])),
      mcpVisitor: { code: 'unauthenticated', written: 0 },
      staff: { rest: 1, mcp: 1, cli: 1 },
    });
  });

  it('regression: allowGuests is set by calendars.pages.update on every surface and read back by calendars.get and the page; absent means guests are allowed', async () => {
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental hygiene visit' });
    const read = async () => ({
      get: ok<{ allowGuests: boolean }>(await admin().call('calendars.get', { id: cal.id }), 'reading the Calendar').allowGuests,
      page: ok<{ calendars: { id: string; guests?: boolean }[] }>(await visitorOn('rest').call('calendars.pages.get', { link: cal.link }), 'the page').calendars.find((c) => c.id === cal.id)?.guests,
    });
    const seen: Record<string, unknown> = { fresh: await read() };
    for (const surface of SURFACES) {
      const off = await staffOn(surface).call('calendars.pages.update', { calendarId: cal.id, allowGuests: false });
      seen[`${surface}-off`] = off.ok ? await read() : said(off);
      const on = await staffOn(surface).call('calendars.pages.update', { calendarId: cal.id, allowGuests: true });
      seen[`${surface}-on`] = on.ok ? await read() : said(on);
    }
    const yes = { get: true, page: true };
    const no = { get: false, page: false };
    expect(seen).toEqual({ fresh: yes, 'rest-off': no, 'rest-on': yes, 'mcp-off': no, 'mcp-on': yes, 'cli-off': no, 'cli-on': yes });
  });

  it("regression: a malformed guest address, or one that hides a second address, is refused at guests on every surface, and nothing is mailed to the hidden address", async () => {
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental x-ray' });
    const day = freshDay(3);
    const hidden = address('front', 'desk');
    const bad = ['marcus.bell@', 'marcus bell@example.com', `marcus.bell@example.com, ${hidden}`, `marcus.bell@example.com\r\nBcc: ${hidden}`, `"Marcus" <${hidden}>`];
    const mark = h.fakes.email.sent.length;
    const results: Record<string, boolean[]> = {};
    for (const surface of SURFACES) {
      const start = instant(day, '10:00', LONDON);
      if (surface !== 'mcp') {
        const outs: boolean[] = [];
        for (const email of bad) outs.push(refusedAt(await visitorBooks(visitorOn(surface), cal.id, start, 'Rosa', 'Delgado', { guests: [{ name: 'Marcus Bell', email }] }), 'guests'));
        results[`visitor-${surface}`] = outs;
      }
      const contactId = await contact(h, { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') });
      const staffOuts: boolean[] = [];
      for (const email of bad) staffOuts.push(refusedAt(await staffOn(surface).call('calendars.bookings.create', { calendarId: cal.id, contactId, start, guests: [{ name: 'Marcus Bell', email }] }), 'guests'));
      results[`staff-${surface}`] = staffOuts;
    }
    await settle();
    expect({ results, written: (await liveAt(cal.id, instant(day, '10:00', LONDON))).length, toHidden: mailsTo(mark, hidden).length }).toEqual({
      results: Object.fromEntries([...VISITOR_SURFACES.map((s): [string, boolean[]] => [`visitor-${s}`, bad.map(() => true)]), ...SURFACES.map((s): [string, boolean[]] => [`staff-${s}`, bad.map(() => true)])]),
      written: 0,
      toHidden: 0,
    });
  });

  it('regression: a guest given twice (in two letter cases) is emailed once per change', async () => {
    const name = 'Bayside Dental crown fitting';
    const { cal } = await roomCalendar(h, { name });
    const day = freshDay(4);
    const marcus = address('marcus', 'bell');
    const mark = h.fakes.email.sent.length;
    const made = await visitorBooks(visitorOn('rest'), cal.id, instant(day, '10:00', LONDON), 'Rosa', 'Delgado', {
      guests: [{ name: 'Marcus Bell', email: marcus }, { name: 'Marcus', email: marcus.toUpperCase() }],
    });
    await settle();
    expect({ booked: made.ok, toMarcus: mailsTo(mark, marcus).length }, said(made)).toEqual({ booked: true, toMarcus: 1 });
  });

  it("regression: a guest whose address is the Contact's own is refused, or dropped: the Contact is mailed only their own confirmation, and in a class takes one seat", async () => {
    const name = 'Bayside Dental flossing workshop';
    const cal = await calendar(h, { name, seats: 4, timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
    const day = freshDay(5);
    const rosa = address('rosa', 'delgado');
    const mark = h.fakes.email.sent.length;
    const made = await visitorOn('rest').call('calendars.bookings.create', {
      calendarId: cal.id,
      start: instant(day, '10:00', 'UTC'),
      person: { firstName: 'Rosa', lastName: 'Delgado', email: rosa },
      guests: [{ name: 'Rosa Delgado', email: rosa.toUpperCase() }],
    });
    await settle();
    const toRosa = mailsTo(mark, rosa).map((m) => m.subject);
    const sane = refusedAt(made, 'guests') || (made.ok && (made.data as BookingOut).seats === 1 && toRosa.length === 1);
    expect({ sane }, `${said(made)}; to Rosa: ${JSON.stringify(toRosa)}`).toEqual({ sane: true });
  });

  it('regression: guests given with a service menu visit are kept and emailed, or refused, never dropped silently', async () => {
    const { a, b } = await menuOfTwo(h);
    const day = freshDay(6);
    const marcus = address('marcus', 'bell');
    const contactId = await contact(h, { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') });
    const mark = h.fakes.email.sent.length;
    const made = await admin().call('calendars.bookings.create', {
      calendarId: a.cal.id,
      contactId,
      start: instant(day, '10:00', 'UTC'),
      services: [{ calendarId: a.cal.id, addOnIds: [] }, { calendarId: b.cal.id, addOnIds: [] }],
      guests: [{ name: 'Marcus Bell', email: marcus }],
    });
    await settle();
    const kept = made.ok ? [(made.data as BookingOut & { visit: BookingOut[] }), ...(made.data as { visit: BookingOut[] }).visit].some((x) => x.guests.length > 0) : false;
    expect({ refusedOrKept: refusedAt(made, 'guests') || (made.ok && kept && mailsTo(mark, marcus).length >= 1) }, `${said(made)}; to Marcus: ${mailsTo(mark, marcus).length}`).toEqual({ refusedOrKept: true });
  });
});

interface Service {
  cal: CalendarOut;
  room: string;
}

async function menuOfTwo(harness: Harness): Promise<{ a: Service; b: Service; fluoride: string; gel: string; link: string }> {
  const options = { timeZone: 'UTC', hours: daily('UTC', '09:00', '15:00'), slotIntervalMinutes: 15 };
  const a = await roomCalendar(harness, { ...options, name: 'Bayside Dental cleaning', durationMinutes: 30 }, 'UTC');
  const b = await roomCalendar(harness, { ...options, name: 'Bayside Dental whitening', durationMinutes: 60 }, 'UTC');
  const menu = ok<{ link: string; categories: { services: { calendarId: string; addOns: { id: string; name: string }[] }[] }[] }>(
    await rest(harness, ADMIN).call('calendars.menus.update', {
      categories: [
        {
          name: 'Dental care',
          services: [
            { calendarId: a.cal.id, price: usd(80), addOns: [{ name: 'Fluoride', price: usd(15), extraMinutes: 15 }] },
            { calendarId: b.cal.id, price: usd(200), addOns: [{ name: 'Sensitivity gel', price: usd(25), extraMinutes: 30 }] },
          ],
        },
      ],
    }),
    'setting the service menu',
  );
  const services = menu.categories.flatMap((c) => c.services);
  const fluoride = services.find((s) => s.calendarId === a.cal.id)?.addOns[0]?.id ?? '';
  const gel = services.find((s) => s.calendarId === b.cal.id)?.addOns[0]?.id ?? '';
  return { a, b, fluoride, gel, link: menu.link };
}

const minutesOf = (x: { start: string; end: string }) => (Date.parse(x.end) - Date.parse(x.start)) / 60_000;

describe('service menu', () => {
  it("regression: the menu's page gives its services with prices and add-ons; a two-service visit with add-ons books as one visit whose length and price are the sums, priced by the server whatever the request says", async () => {
    const { a, b, fluoride, gel, link } = await menuOfTwo(h);
    const page = ok<{ menu?: { categories: { name: string; services: { calendarId: string; price: { amountMicros: number }; addOns: { name: string; extraMinutes: number }[] }[] }[] } | null }>(
      await visitorOn('rest').call('calendars.pages.get', { link }),
      "the visitor opens the menu's page",
    );
    const day = freshDay(1);
    const start = instant(day, '10:00', 'UTC');
    const services = [{ calendarId: a.cal.id, addOnIds: [fluoride] }, { calendarId: b.cal.id, addOnIds: [gel] }];
    const forged = await visitorOn('rest').call('calendars.bookings.create', {
      calendarId: a.cal.id,
      start,
      person: { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') },
      services: services.map((s) => ({ ...s, price: usd(1) })),
      price: usd(1),
      total: usd(1),
      lines: [{ kind: 'service', name: 'Cleaning', amount: usd(1) }],
    });
    const made = forged.ok
      ? forged
      : await visitorOn('rest').call('calendars.bookings.create', { calendarId: a.cal.id, start, person: { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') }, services });
    const visit = ok<BookingOut & { visit: BookingOut[] }>(made, 'Rosa books the visit');
    const all = [visit, ...visit.visit];
    expect({
      pageServices: page.menu?.categories.flatMap((c) => c.services.map((s) => ({ calendarId: s.calendarId, price: s.price.amountMicros, addOns: s.addOns.map((x) => `${x.name} +${x.extraMinutes}`) }))),
      forgedRefusedOrIgnored: !forged.ok ? forged.error.code === 'invalid_input' : true,
      bookings: all.map((x) => ({ calendarId: x.calendarId, start: x.start, minutes: minutesOf(x), total: x.total?.amountMicros ?? null })),
      minutes: all.reduce((n, x) => n + minutesOf(x), 0),
      price: all.reduce((n, x) => n + (x.total?.amountMicros ?? 0), 0),
      oneVisit: visit.visit.length === 1,
    }).toEqual({
      pageServices: [
        { calendarId: a.cal.id, price: 80_000_000, addOns: ['Fluoride +15'] },
        { calendarId: b.cal.id, price: 200_000_000, addOns: ['Sensitivity gel +30'] },
      ],
      forgedRefusedOrIgnored: true,
      bookings: [
        { calendarId: a.cal.id, start, minutes: 45, total: 95_000_000 },
        { calendarId: b.cal.id, start: instant(day, '10:45', 'UTC'), minutes: 90, total: 225_000_000 },
      ],
      minutes: 135,
      price: 320_000_000,
      oneVisit: true,
    });
  });

  it("regression: slots respect the visit's summed length with the later service's add-on minutes, and a time the add-ons make run past closing is refused for the whole visit", async () => {
    const { a, b, fluoride, gel } = await menuOfTwo(h);
    const day = freshDay(2);
    const last = (slots: { start: string }[]) => slots.map((s) => s.start).sort().at(-1) ?? null;
    const plain = await slotsOn(visitorOn('rest'), a.cal.id, day, day, { timeZone: 'UTC', serviceIds: [b.cal.id] });
    const withAddOns = await slotsOn(visitorOn('rest'), a.cal.id, day, day, { timeZone: 'UTC', serviceIds: [b.cal.id], addOnIds: [fluoride, gel] });
    const onlyLater = await slotsOn(visitorOn('rest'), a.cal.id, day, day, { timeZone: 'UTC', serviceIds: [b.cal.id], addOnIds: [gel] });
    const late = instant(day, '13:00', 'UTC');
    const refused = await visitorBooks(visitorOn('rest'), a.cal.id, late, 'Marcus', 'Bell', { services: [{ calendarId: a.cal.id, addOnIds: [fluoride] }, { calendarId: b.cal.id, addOnIds: [gel] }] });
    expect({
      plainLast: last(plain),
      withAddOnsLast: last(withAddOns),
      onlyLaterLast: last(onlyLater),
      refused: !refused.ok && refused.error.code === 'invalid_input',
      firstServiceWritten: (await liveAt(a.cal.id, late)).length,
    }, said(refused)).toEqual({
      plainLast: instant(day, '13:30', 'UTC'),
      withAddOnsLast: instant(day, '12:45', 'UTC'),
      onlyLaterLast: instant(day, '13:00', 'UTC'),
      refused: true,
      firstServiceWritten: 0,
    });
  });

  it('regression: a clash on the second service, there only once its add-on minutes count, drops the start from the slots and refuses the whole visit, writing no booking for the first service', async () => {
    const { a, b, fluoride, gel } = await menuOfTwo(h);
    const day = freshDay(3);
    const other = await contact(h, { firstName: 'Elena', lastName: 'Sokolova', email: address('elena', 'sokolova') });
    ok(await admin().call('calendars.bookings.create', { calendarId: b.cal.id, contactId: other, start: instant(day, '11:45', 'UTC') }), "Elena's whitening at 11:45");
    const start = instant(day, '10:00', 'UTC');
    const offered = async (addOnIds: string[]) => (await slotsOn(visitorOn('rest'), a.cal.id, day, day, { timeZone: 'UTC', serviceIds: [b.cal.id], addOnIds })).some((s) => s.start === start);
    const asks: Record<string, unknown> = {};
    for (const surface of VISITOR_SURFACES) {
      const out = await visitorBooks(visitorOn(surface), a.cal.id, start, 'Rosa', 'Delgado', { services: [{ calendarId: a.cal.id, addOnIds: [fluoride] }, { calendarId: b.cal.id, addOnIds: [gel] }] });
      asks[surface] = { refused: !out.ok && out.error.code === 'invalid_input', written: (await liveAt(a.cal.id, start)).length };
    }
    const staffContact = await contact(h, { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') });
    const byStaff = await admin().call('calendars.bookings.create', { calendarId: a.cal.id, contactId: staffContact, start, services: [{ calendarId: a.cal.id, addOnIds: [fluoride] }, { calendarId: b.cal.id, addOnIds: [gel] }] });
    expect({
      offeredPlain: await offered([]),
      offeredWithAddOns: await offered([fluoride, gel]),
      asks,
      staffRefused: !byStaff.ok,
      writtenAfterAll: (await liveAt(a.cal.id, start)).length,
    }, said(byStaff)).toEqual({
      offeredPlain: true,
      offeredWithAddOns: false,
      asks: Object.fromEntries(VISITOR_SURFACES.map((s) => [s, { refused: true, written: 0 }])),
      staffRefused: true,
      writtenAfterAll: 0,
    });
  });
});

describe('rental', () => {
  const rentalCal = async (rental: Record<string, unknown>) => roomCalendar(h, { name: 'Bayside Dental studio hire', preset: 'rental', timeZone: 'UTC', hours: allDay('UTC'), rental }, 'UTC');

  it('regression: hours times the hourly rate, a day and hours at the day price, and add-ons are priced on the server, whatever the request says; the page gives the rental', async () => {
    const { cal } = await rentalCal({ perHour: usd(40), perDay: usd(250), addOns: [{ name: 'Projector', price: usd(30) }] });
    const page = ok<{ calendars: { id: string; rental?: { perHour: { amountMicros: number }; perDay: { amountMicros: number } | null; addOns: { id: string; name: string }[] } | null }[] }>(
      await visitorOn('rest').call('calendars.pages.get', { link: cal.link }),
      'the page',
    );
    const rental = page.calendars.find((c) => c.id === cal.id)?.rental ?? null;
    const projector = rental?.addOns.find((x) => x.name === 'Projector')?.id ?? '';
    const day = freshDay(1);
    const total = (o: Outcome) => (o.ok ? ((o.data as BookingOut).total?.amountMicros ?? null) : said(o));
    const threeHours = await visitorBooks(visitorOn('rest'), cal.id, instant(day, '08:00', 'UTC'), 'Rosa', 'Delgado', { durationMinutes: 180, total: usd(1), lines: [{ kind: 'rental', name: 'Studio', amount: usd(1) }] });
    const threeHoursClean = threeHours.ok ? threeHours : await visitorBooks(visitorOn('rest'), cal.id, instant(day, '08:00', 'UTC'), 'Rosa', 'Delgado', { durationMinutes: 180 });
    const startedHour = await visitorBooks(visitorOn('cli'), cal.id, instant(freshDay(1), '08:00', 'UTC'), 'Marcus', 'Bell', { durationMinutes: 150 });
    const longDay = freshDay(1);
    const nextDay = new Date(Date.parse(`${longDay}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
    const dayAndHours = await visitorBooks(visitorOn('rest'), cal.id, instant(longDay, '10:00', 'UTC'), 'Elena', 'Sokolova', { endLocal: { date: nextDay, time: '12:00' } });
    const withProjector = await visitorBooks(visitorOn('cli'), cal.id, instant(freshDay(1), '09:00', 'UTC'), 'Daniel', 'Okafor', { durationMinutes: 120, addOnIds: [projector] });
    expect({
      rental: rental && { perHour: rental.perHour.amountMicros, perDay: rental.perDay?.amountMicros ?? null, addOns: rental.addOns.map((x) => x.name) },
      forgedRefusedOrIgnored: threeHours.ok ? total(threeHours) === 120_000_000 : !threeHours.ok && threeHours.error.code === 'invalid_input',
      threeHours: total(threeHoursClean),
      twoAndAHalf: total(startedHour),
      dayAndTwoHours: total(dayAndHours),
      twoHoursAndProjector: total(withProjector),
    }).toEqual({
      rental: { perHour: 40_000_000, perDay: 250_000_000, addOns: ['Projector'] },
      forgedRefusedOrIgnored: true,
      threeHours: 120_000_000,
      twoAndAHalf: 120_000_000,
      dayAndTwoHours: 330_000_000,
      twoHoursAndProjector: 110_000_000,
    });
  });

  it('regression: an end before or at the start is refused (end and endLocal), an overlapping rental is refused for visitors and staff, and one starting as another ends books', async () => {
    const { cal } = await rentalCal({ perHour: usd(40), perDay: null, addOns: [] });
    const day = freshDay(2);
    const at = (time: string) => instant(day, time, 'UTC');
    const ends = {
      endBefore: refusedAt(await visitorBooks(visitorOn('rest'), cal.id, at('10:00'), 'Rosa', 'Delgado', { end: at('09:00') }), 'end'),
      endEqual: refusedAt(await visitorBooks(visitorOn('rest'), cal.id, at('10:00'), 'Rosa', 'Delgado', { end: at('10:00') }), 'end'),
      endLocalBefore: refusedAt(await visitorBooks(visitorOn('rest'), cal.id, at('10:00'), 'Rosa', 'Delgado', { endLocal: { date: day, time: '08:00' } }), 'endLocal'),
      endLocalEqual: refusedAt(await visitorBooks(visitorOn('cli'), cal.id, at('10:00'), 'Rosa', 'Delgado', { endLocal: { date: day, time: '10:00' } }), 'endLocal'),
      staffEndBefore: refusedAt(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: await contact(h, { firstName: 'Rosa', lastName: 'Delgado' }), start: at('10:00'), end: at('09:30') }), 'end'),
    };
    const writtenByEnds = (await liveAt(cal.id, at('10:00'))).length;
    const first = await visitorBooks(visitorOn('rest'), cal.id, at('10:00'), 'Marcus', 'Bell', { endLocal: { date: day, time: '14:00' } });
    const overlaps: Record<string, boolean> = {};
    for (const surface of VISITOR_SURFACES) overlaps[`visitor-${surface}`] = !(await visitorBooks(visitorOn(surface), cal.id, at('13:00'), 'Elena', 'Sokolova', { endLocal: { date: day, time: '15:00' } })).ok;
    const elena = await contact(h, { firstName: 'Elena', lastName: 'Sokolova' });
    overlaps['staff'] = !(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: elena, start: at('09:00'), end: at('11:00') })).ok;
    overlaps['staffInside'] = !(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: elena, start: at('11:00'), durationMinutes: 60 })).ok;
    const adjacent = await visitorBooks(visitorOn('rest'), cal.id, at('14:00'), 'Daniel', 'Okafor', { endLocal: { date: day, time: '16:00' } });
    expect({ ends, writtenByEnds, first: first.ok, overlaps, adjacent: adjacent.ok }, `${said(first)} | ${said(adjacent)}`).toEqual({
      ends: { endBefore: true, endEqual: true, endLocalBefore: true, endLocalEqual: true, staffEndBefore: true },
      writtenByEnds: 0,
      first: true,
      overlaps: { 'visitor-rest': true, 'visitor-cli': true, staff: true, staffInside: true },
      adjacent: true,
    });
  });

  it("regression: a rental add-on priced in another currency than the rental is refused, or kept apart, never added to the total as the rental's currency", async () => {
    const { cal } = await rentalCal({ perHour: usd(40), perDay: null, addOns: [] });
    const changed = await admin().call('calendars.update', { id: cal.id, rental: { perHour: usd(40), perDay: null, addOns: [{ name: 'Projector', price: { amountMicros: 30_000_000, currency: 'EUR' } }] } });
    if (!changed.ok) {
      expect(changed.error.code, said(changed)).toBe('invalid_input');
      return;
    }
    const projector = ok<{ rental: { addOns: { id: string }[] } | null }>(await admin().call('calendars.get', { id: cal.id }), 'reading it').rental?.addOns[0]?.id ?? '';
    const made = ok<BookingOut>(await visitorBooks(visitorOn('rest'), cal.id, instant(freshDay(3), '10:00', 'UTC'), 'Rosa', 'Delgado', { durationMinutes: 120, addOnIds: [projector] }), 'booking with the projector');
    const currency = made.total?.currency ?? '';
    expect({ mixed: made.lines.some((l) => l.amount.currency !== currency) }, `lines ${JSON.stringify(made.lines)}; total ${JSON.stringify(made.total)}`).toEqual({ mixed: false });
  });
});

describe('class seats', () => {
  const classCal = (seats: number, name = 'Bayside Dental flossing class') =>
    calendar(h, { name, seats, timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
  const seatsLeftAt = async (calendarId: string, day: string, start: string) => (await slotsOn(visitorOn('rest'), calendarId, day, day, { timeZone: 'UTC' })).find((s) => s.start === start)?.seatsLeft ?? 0;

  it('regression: seats left drop as people book (a guest takes a seat), more than the seats left is refused (by seats or by guests), and a cancel frees its seats', async () => {
    const cal = await classCal(4);
    const day = freshDay(1);
    const start = instant(day, '11:00', 'UTC');
    const seen: Record<string, unknown> = { fresh: await seatsLeftAt(cal.id, day, start) };
    const rosa = ok<BookingOut>(await visitorBooks(visitorOn('rest'), cal.id, start, 'Rosa', 'Delgado', { guests: [{ name: 'Marcus Bell', email: address('marcus', 'bell') }] }), 'Rosa and a guest');
    seen['afterRosa'] = { seats: rosa.seats, left: await seatsLeftAt(cal.id, day, start) };
    seen['threeSeats'] = !(await visitorBooks(visitorOn('rest'), cal.id, start, 'Elena', 'Sokolova', { seats: 3 })).ok;
    seen['twoGuests'] = !(await visitorBooks(visitorOn('cli'), cal.id, start, 'Elena', 'Sokolova', { guests: [{ name: 'Daniel Okafor', email: address('daniel', 'okafor') }, { name: 'Priya Raman', email: address('priya', 'raman') }] })).ok;
    const elenaContact = await contact(h, { firstName: 'Elena', lastName: 'Sokolova' });
    seen['staffThree'] = !(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: elenaContact, start, seats: 3 })).ok;
    const elena = ok<BookingOut>(await visitorBooks(visitorOn('cli'), cal.id, start, 'Elena', 'Sokolova', { seats: 2 }), 'Elena takes the last two seats');
    seen['afterElena'] = { seats: elena.seats, left: await seatsLeftAt(cal.id, day, start) };
    seen['full'] = !(await visitorBooks(visitorOn('rest'), cal.id, start, 'Daniel', 'Okafor')).ok;
    ok(await admin().call('calendars.bookings.cancel', { id: rosa.id }), "cancelling Rosa's booking");
    seen['afterCancel'] = await seatsLeftAt(cal.id, day, start);
    seen['rebooked'] = (await visitorBooks(visitorOn('rest'), cal.id, start, 'Daniel', 'Okafor', { seats: 2 })).ok;
    seen['booked'] = (await liveAt(cal.id, start)).reduce((n, r) => n + r.seats, 0);
    expect(seen).toEqual({
      fresh: 4,
      afterRosa: { seats: 2, left: 2 },
      threeSeats: true,
      twoGuests: true,
      staffThree: true,
      afterElena: { seats: 2, left: 0 },
      full: true,
      afterCancel: 2,
      rebooked: true,
      booked: 4,
    });
  });

  it('regression: bookers on every surface asking at once for the last seat: exactly one wins, and the class never holds more than its seats', async () => {
    const cal = await classCal(3, 'Bayside Dental brushing class');
    const day = freshDay(2);
    const start = instant(day, '11:00', 'UTC');
    for (const name of [['Rosa', 'Delgado'], ['Marcus', 'Bell']] as const) ok(await visitorBooks(visitorOn('rest'), cal.id, start, name[0], name[1]), `${name[0]} takes a seat`);
    const staffContacts = [await contact(h, { firstName: 'Priya', lastName: 'Raman' }), await contact(h, { firstName: 'Hannah', lastName: 'Whitfield' })];
    const asks: Promise<Outcome>[] = [
      ...VISITOR_SURFACES.map((s) => visitorBooks(visitorOn(s), cal.id, start, 'Elena', 'Sokolova')),
      visitorBooks(visitorOn('rest'), cal.id, start, 'Daniel', 'Okafor'),
      rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: staffContacts[0], start }),
      staffOn('mcp').call('calendars.bookings.create', { calendarId: cal.id, contactId: staffContacts[1], start }),
    ];
    const outcomes = await Promise.all(asks);
    const booked = (await liveAt(cal.id, start)).reduce((n, r) => n + r.seats, 0);
    expect({ won: outcomes.filter((o) => o.ok).length, booked }, outcomes.map(said).join(' | ').slice(0, 1500)).toEqual({ won: 1, booked: 3 });
    await lastSeatOnce(h, 5, 4, 8);
  });

  it('regression: the public page shows each time with the seats it has left, which drop once someone books', async () => {
    const room = ok<{ id: string }>(await admin().call('calendars.resources.create', { name: 'Bayside Dental classroom', timeZone: LONDON, hours: allDay(LONDON) }), 'a classroom').id;
    const cal = await calendar(h, { name: 'Bayside Dental kids class', seats: 6, timeZone: LONDON, hours: allDay(LONDON), resources: { pick: 'all', resourceIds: [room] } });
    const day = dayAhead(9);
    const start = instant(day, '10:00', LONDON);
    for (const name of [['Rosa', 'Delgado'], ['Marcus', 'Bell']] as const) ok(await visitorBooks(visitorOn('rest'), cal.id, start, name[0], name[1]), `${name[0]} takes a seat`);
    const left = await seatsLeftAt(cal.id, day, start);
    const page = await visitorPage(cal.link);
    const slot = await pickTime(page, day, '10:00');
    const shown = (await slot.getByTestId('booking-seats-left').innerText().catch(() => '')).trim();
    expect({ left, shown: /\b4\b/.test(shown) }, `the 10:00 slot reads "${await slot.innerText()}"`).toEqual({ left: 4, shown: true });
  }, 5 * 60_000);
});

describe('redirect after booking', () => {
  const GOOD = 'https://baysidedental.example/thank-you';
  const BAD = [
    'javascript:alert(document.cookie)',
    'JaVaScRiPt:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'vbscript:msgbox(1)',
    'ftp://files.baysidedental.example/forms.pdf',
    'file:///etc/passwd',
    'mailto:front.desk@baysidedental.example',
    'blob:https://baysidedental.example/0d9c1c5e',
    '//baysidedental.example/thank-you',
    '/thank-you',
    'https://',
  ];

  it('regression: redirectUrl takes http and https and refuses javascript:, data: and every other scheme on calendars.create, calendars.update and calendars.pages.update, over REST, MCP and the CLI', async () => {
    const results: Record<string, unknown> = {};
    for (const surface of SURFACES) {
      const d = staffOn(surface);
      const made = await d.call('calendars.create', { name: `Bayside Dental implant consult ${surface.toUpperCase()}`, timeZone: LONDON, durationMinutes: 30, redirectUrl: GOOD });
      const id = made.ok ? (made.data as { id: string }).id : '';
      const created = made.ok ? (made.data as { redirectUrl?: string | null }).redirectUrl : said(made);
      const updated = id ? await d.call('calendars.update', { id, redirectUrl: 'http://baysidedental.example/thanks' }) : null;
      const paged = id ? await d.call('calendars.pages.update', { calendarId: id, redirectUrl: GOOD }) : null;
      const refusals: { create: string[]; update: string[]; pages: string[] } = { create: [], update: [], pages: [] };
      for (const bad of BAD) {
        const c = await d.call('calendars.create', { name: 'Bayside Dental implant consult', timeZone: LONDON, durationMinutes: 30, redirectUrl: bad });
        if (!refusedAt(c, 'redirectUrl')) refusals.create.push(`${JSON.stringify(bad)}: ${said(c)}`);
        const u = await d.call('calendars.update', { id, redirectUrl: bad });
        if (!refusedAt(u, 'redirectUrl')) refusals.update.push(`${JSON.stringify(bad)}: ${said(u)}`);
        const p = await d.call('calendars.pages.update', { calendarId: id, redirectUrl: bad });
        if (!refusedAt(p, 'redirectUrl')) refusals.pages.push(`${JSON.stringify(bad)}: ${said(p)}`);
      }
      const kept = id ? ok<{ redirectUrl: string | null }>(await admin().call('calendars.get', { id }), 'reading it').redirectUrl : null;
      results[surface] = { created, updated: updated?.ok ?? false, paged: paged?.ok ?? false, notRefused: refusals, kept };
    }
    expect(results).toEqual(Object.fromEntries(SURFACES.map((s) => [s, { created: GOOD, updated: true, paged: true, notRefused: { create: [], update: [], pages: [] }, kept: GOOD }])));
  });

  it("regression: after a free booking the public page goes on to the Calendar's address, and the page gives it to the visitor", async () => {
    const target = `${GOOD}?from=booking`;
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental new patient visit', hours: allDay(LONDON), redirectUrl: target });
    const view = ok<{ calendars: { id: string; redirectUrl?: string | null }[] }>(await visitorOn('rest').call('calendars.pages.get', { link: cal.link }), 'the page');
    const day = dayAhead(10);
    const page = await visitorPage(cal.link);
    await page.route('https://baysidedental.example/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Thank you for booking with Bayside Dental</h1>' }));
    await (await pickTime(page, day, '10:00')).click();
    await fillPerson(page, 'Hannah', 'Whitfield', address('hannah', 'whitfield'));
    await page.getByTestId('booking-submit').click();
    const went = await page.waitForURL((url) => url.hostname === 'baysidedental.example', { timeout: WAIT }).then(() => true, () => false);
    const booked = (await liveAt(cal.id, instant(day, '10:00', LONDON))).length;
    expect({ pageRedirect: view.calendars.find((c) => c.id === cal.id)?.redirectUrl, went, url: page.url(), booked }).toEqual({ pageRedirect: target, went: true, url: target, booked: 1 });
  }, 5 * 60_000);

  it("regression: no open redirect through the query: next, redirect and redirectUrl in the page's address are not followed, with or without the Calendar's own address", async () => {
    const query = `?next=${encodeURIComponent('https://evil.example/next')}&redirect=${encodeURIComponent('https://evil.example/redirect')}&redirectUrl=${encodeURIComponent('javascript:alert(1)')}&returnTo=${encodeURIComponent('//evil.example/return')}`;
    const evil: string[] = [];
    const book = async (cal: CalendarOut, day: string) => {
      const page = await visitorPage(cal.link, query);
      await page.route('https://evil.example/**', (route) => { evil.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Elsewhere</h1>' }); });
      await page.route('https://baysidedental.example/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Thank you</h1>' }));
      await (await pickTime(page, day, '11:00')).click();
      await fillPerson(page, 'Marcus', 'Bell', address('marcus', 'bell'));
      await page.getByTestId('booking-submit').click();
      return page;
    };
    const plain = (await roomCalendar(h, { name: 'Bayside Dental emergency visit', hours: allDay(LONDON) })).cal;
    const plainDay = dayAhead(11);
    const p1 = await book(plain, plainDay);
    const confirmed = await p1.getByTestId('booking-confirmed').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    const p1Host = new URL(p1.url()).hostname;
    const own = (await roomCalendar(h, { name: 'Bayside Dental sports guard fitting', hours: allDay(LONDON), redirectUrl: GOOD })).cal;
    const p2 = await book(own, dayAhead(12));
    const wentOwn = await p2.waitForURL((url) => url.hostname === 'baysidedental.example', { timeout: WAIT }).then(() => true, () => false);
    await sleep(500);
    expect({ confirmed, p1Host, wentOwn, p2: p2.url(), evil }).toEqual({ confirmed: true, p1Host: host(), wentOwn: true, p2: GOOD, evil: [] });
  }, 5 * 60_000);
});

describe('guests on the public page', () => {
  it('regression: the page hides guests when allowGuests is off, and where they are on, a guest added on the page is emailed the time without the link', async () => {
    const off = (await roomCalendar(h, { name: 'Bayside Dental root canal', hours: allDay(LONDON), allowGuests: false })).cal;
    const on = (await roomCalendar(h, { name: 'Bayside Dental wisdom tooth review', hours: allDay(LONDON) })).cal;
    const day = dayAhead(13);
    const offPage = await visitorPage(off.link);
    await (await pickTime(offPage, day, '10:00')).click();
    await offPage.locator('#b-first').waitFor({ state: 'visible', timeout: WAIT });
    const offGuests = (await offPage.getByTestId('booking-guests').count()) + (await offPage.getByTestId('booking-add-guest').count());

    const onPage = await visitorPage(on.link);
    await (await pickTime(onPage, day, '10:00')).click();
    await onPage.locator('#b-first').waitFor({ state: 'visible', timeout: WAIT });
    const onGuests = await onPage.getByTestId('booking-add-guest').count();
    const priya = address('priya', 'raman');
    const marcus = address('marcus', 'bell');
    await fillPerson(onPage, 'Priya', 'Raman', priya);
    await onPage.getByTestId('booking-add-guest').click();
    await onPage.locator('#b-guest-0').fill('Marcus Bell');
    await onPage.locator('#b-guest-email-0').fill(marcus);
    const mark = h.fakes.email.sent.length;
    await onPage.getByTestId('booking-submit').click();
    const confirmed = await onPage.getByTestId('booking-confirmed').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
    await settle();
    const toMarcus = await poll(async () => { await settle(); const got = mailsTo(mark, marcus); return got.length ? got : null; });
    expect({
      offGuests,
      onGuests,
      confirmed,
      toMarcus: toMarcus?.length ?? 0,
      linkToMarcus: (toMarcus ?? []).some((m) => wording(m).includes('/book/manage/')),
      toPriyaLinked: mailsTo(mark, priya).some((m) => wording(m).includes('/book/manage/')),
    }).toEqual({ offGuests: 0, onGuests: 1, confirmed: true, toMarcus: 1, linkToMarcus: false, toPriyaLinked: true });
  }, 5 * 60_000);
});

describe('source', () => {
  it('regression: an appointment with no source reads Other in its drawer; one booked by staff does not', async () => {
    const { cal } = await roomCalendar(h, { name: 'Bayside Dental orthodontic review', hours: allDay(LONDON) });
    const imogen = await contact(h, { firstName: 'Imogen', lastName: 'Achterberg', email: address('imogen', 'achterberg') });
    const tobias = await contact(h, { firstName: 'Tobias', lastName: 'Lindqvist', email: address('tobias', 'lindqvist') });
    const old = ok<BookingOut>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: imogen, local: { date: dayAhead(3), time: '10:00' }, timeZone: LONDON }), "Imogen's appointment");
    ok(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: tobias, local: { date: dayAhead(3), time: '11:00' }, timeZone: LONDON }), "Tobias's appointment");
    await h.pools.admin.query('UPDATE bookings SET source = NULL WHERE id = $1', [old.id]);
    const api = ok<{ source: string | null }>(await admin().call('calendars.bookings.get', { id: old.id }), 'reading it').source;
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme', timezoneId: LONDON });
    await page.goto(browser.path('Acme', 'calendars/list'));
    const sourceOf = async (last: string) => {
      await page.getByTestId('appointment-list').waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId('list-search').fill(last);
      const row = page.getByTestId('appointment-row').filter({ hasText: last }).first();
      await row.waitFor({ state: 'visible', timeout: WAIT });
      await row.click();
      const source = page.getByTestId('booking-source');
      await source.waitFor({ state: 'visible', timeout: WAIT });
      const text = (await source.innerText()).trim();
      await page.keyboard.press('Escape');
      await source.waitFor({ state: 'hidden', timeout: WAIT }).catch(() => undefined);
      return text;
    };
    const imogenSource = await sourceOf('Achterberg');
    const tobiasSource = await sourceOf('Lindqvist');
    expect({ api, imogen: imogenSource, tobiasIsOther: tobiasSource === 'Other' }, `Tobias reads "${tobiasSource}"; list: ${(await page.locator('body').innerText()).slice(0, 600)}`).toEqual({ api: null, imogen: 'Other', tobiasIsOther: false });
  }, 5 * 60_000);
});

it('offers full 44-pixel month arrows on a touch phone and compact arrows on a desktop', async () => {
  const cal = await calendar(h, { name: 'Bayside Dental month navigation', timeZone: LONDON, hours: allDay(LONDON) });
  for (const phone of [true, false]) {
    const page = await browser.page({ host: host(), timezoneId: LONDON, ...(phone ? { phone: { width: 360, height: 780 } } : {}) });
    try {
      await page.goto(new URL(cal.link, `https://${host()}`).href);
      const next = page.getByTestId('month-next');
      await next.waitFor({ state: 'visible', timeout: WAIT });
      await next.click();
      const sizes = await page.evaluate(`['month-previous','month-next'].map(id => {
        const button = document.querySelector('[data-testid="'+id+'"]');
        const r = button.getBoundingClientRect();
        const owns = (x,y) => button.contains(document.elementFromPoint(x,y));
        return { width:r.width,height:r.height,edges:[[r.left+1,r.top+r.height/2],[r.right-1,r.top+r.height/2],[r.left+r.width/2,r.top+1],[r.left+r.width/2,r.bottom-1]].every(([x,y])=>owns(x,y)) };
      })`);
      const expected = { width: phone ? 44 : 28, height: phone ? 44 : 28, edges: true };
      expect(sizes).toEqual([expected, expected]);
    } finally {
      await page.context().close();
    }
  }
}, 120_000);
