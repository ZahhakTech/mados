// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, BRAND, allDay, calendar, contact, daily, freshDay, instant, must, ok, rest, roomCalendar, said, userId, type BookingOut, type CalendarOut } from './attack-calendars.ts';
import { fund } from './attack-email.ts';
import { emailIn, emailThread, until as untilFound } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MIN = 60_000;
const LONDON = 'Europe/London';
const TAG = newId().slice(-6);
const CLEANING = 'Bayside Dental cleaning';
const WHITENING = 'Bayside Dental whitening';
const XRAY = 'Bayside Dental x-ray';
const SERVICES = [CLEANING, WHITENING, XRAY] as const;
const admin = () => rest(h, ADMIN);
const host = () => h.world.brands.find((brand) => brand.name === BRAND)?.host ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const usd = (dollars: number) => ({ amountMicros: dollars * 1_000_000, currency: 'USD' });
const gbp = (pounds: number) => ({ amountMicros: pounds * 1_000_000, currency: 'GBP' });
const utc = (date: string, time: string) => instant(date, time, 'UTC');
const codeOf = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const saidBy = (o: Outcome) => (o.ok ? '' : JSON.stringify(o.error));

type Surface = 'rest' | 'mcp' | 'cli';
type VisitorSurface = 'rest' | 'cli';
const visitorOn = (surface: VisitorSurface): Driver => h.anonymous(BRAND, 'Acme').driver(surface);
const staffOn = (surface: Surface): Driver => (surface === 'mcp' ? h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp') : h.as(ADMIN, { subAccount: 'Acme' }).driver(surface));

let counter = 0;
const address = (first: string, last: string) => `${first}.${last}.${TAG}.${++counter}@baysidedental.example`.toLowerCase();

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
const linkedIds = (m: EmailMessage) => [...new Set([...wording(m).matchAll(/\/book\/manage\/([0-9a-f-]{36})\//g)].map((x) => x[1] ?? ''))].sort();
const named = (m: EmailMessage) => SERVICES.filter((s) => wording(m).includes(s));

interface Menu {
  clean: CalendarOut;
  white: CalendarOut;
  xray: CalendarOut;
  fluoride: string;
}

async function menuOf3(): Promise<Menu> {
  const base = { timeZone: 'UTC', hours: daily('UTC', '09:00', '15:00'), slotIntervalMinutes: 15 };
  const clean = (await roomCalendar(h, { ...base, name: CLEANING, durationMinutes: 30 }, 'UTC')).cal;
  const white = await calendar(h, { ...base, name: WHITENING, durationMinutes: 60, assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
  const xray = (await roomCalendar(h, { ...base, name: XRAY, durationMinutes: 15 }, 'UTC')).cal;
  const menu = ok<{ categories: { services: { calendarId: string; addOns: { id: string }[] }[] }[] }>(
    await admin().call('calendars.menus.update', {
      categories: [
        {
          name: 'Dental care',
          services: [
            { calendarId: clean.id, price: usd(80), addOns: [{ name: 'Fluoride', price: usd(15), extraMinutes: 15 }] },
            { calendarId: white.id, price: usd(200), addOns: [] },
            { calendarId: xray.id, price: usd(40), addOns: [] },
          ],
        },
      ],
    }),
    'setting the service menu',
  );
  const fluoride = menu.categories.flatMap((c) => c.services).find((s) => s.calendarId === clean.id)?.addOns[0]?.id ?? '';
  return { clean, white, xray, fluoride };
}

interface Visit {
  ids: string[];
  tokens: string[];
  email: string;
}

async function tokenOf(id: string): Promise<string> {
  const out = ok<{ selfService: { token: string } | null }>(await admin().call('calendars.bookings.get', { id }), 'reading the booking');
  must(out.selfService !== null, `booking ${id} has no self-service token`);
  return out.selfService.token;
}

async function bookVisit(m: Menu, start: string, by: 'staff' | 'visitor', first = 'Rosa', last = 'Delgado'): Promise<Visit> {
  const email = address(first, last);
  const services = [{ calendarId: m.clean.id, addOnIds: [m.fluoride] }, { calendarId: m.white.id, addOnIds: [] }, { calendarId: m.xray.id, addOnIds: [] }];
  const out =
    by === 'staff'
      ? await admin().call('calendars.bookings.create', { calendarId: m.clean.id, contactId: await contact(h, { firstName: first, lastName: last, email }), start, services })
      : await visitorOn('rest').call('calendars.bookings.create', { calendarId: m.clean.id, start, person: { firstName: first, lastName: last, email }, services });
  const made = ok<BookingOut & { visit: BookingOut[] }>(out, `${first} ${last} books the visit at ${start}`);
  const ids = [made.id, ...made.visit.map((b) => b.id)];
  must(ids.length === 3, `the visit has ${ids.length} bookings: ${said(out)}`);
  const tokens: string[] = [];
  for (const id of ids) tokens.push(await tokenOf(id));
  return { ids, tokens, email };
}

interface Row {
  id: string;
  calendarId: string;
  status: string;
  start: number;
  end: number;
  reschedules: number;
  team: string;
}

async function rowsOf(ids: readonly string[]): Promise<Row[]> {
  const { rows } = await h.pools.admin.query<{ id: string; calendar_id: string; status: string; start_at: Date; end_at: Date; reschedules: number; user_ids: string[]; resource_ids: string[] }>(
    'SELECT id, calendar_id, status, start_at, end_at, reschedules, user_ids, resource_ids FROM bookings WHERE id = ANY($1::uuid[])',
    [ids],
  );
  return ids.map((id) => {
    const r = rows.find((x) => x.id === id);
    if (!r) throw new Error(`no booking row ${id}`);
    return {
      id,
      calendarId: r.calendar_id,
      status: r.status,
      start: new Date(r.start_at).getTime(),
      end: new Date(r.end_at).getTime(),
      reschedules: r.reschedules,
      team: JSON.stringify([[...r.user_ids].sort(), [...r.resource_ids].sort()]),
    };
  });
}

const shifts = (before: readonly Row[], after: readonly Row[]) => after.map((a, i) => (a.start - (before[i]?.start ?? Number.NaN)) / MIN);
const keptShape = (before: readonly Row[], after: readonly Row[]) =>
  after.every((a, i) => {
    const b = before[i];
    return b !== undefined && a.end - a.start === b.end - b.start && a.calendarId === b.calendarId && a.team === b.team;
  });
const offsets = (rows: readonly Row[]) => rows.map((r) => (r.start - (rows[0]?.start ?? 0)) / MIN);
const same = (before: readonly Row[], after: readonly Row[]) => JSON.stringify(before) === JSON.stringify(after);

async function seq(): Promise<string> {
  const { rows } = await h.pools.admin.query<{ seq: string }>('SELECT coalesce(max(seq), 0)::text AS seq FROM outbox_events');
  return rows[0]?.seq ?? '0';
}

async function eventsSince(mark: string, ids: readonly string[]): Promise<{ moved: number; cancelled: number }[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string; event_type: string }>(
    `SELECT record_id::text AS record_id, event_type FROM outbox_events
      WHERE seq > $1::bigint AND record_id::text = ANY($2::text[]) AND event_type IN ('calendars.booking.rescheduled', 'calendars.booking.cancelled')`,
    [mark, ids],
  );
  return ids.map((id) => ({
    moved: rows.filter((r) => r.record_id === id && r.event_type === 'calendars.booking.rescheduled').length,
    cancelled: rows.filter((r) => r.record_id === id && r.event_type === 'calendars.booking.cancelled').length,
  }));
}

async function linesOf(action: string, ids: readonly string[]): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string; n: number }>(
    `SELECT l.record_id::text AS record_id, count(*)::int AS n FROM activity_log e
       JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = $1 AND l.record_id::text = ANY($2::text[]) GROUP BY l.record_id`,
    [action, ids],
  );
  return ids.map((id) => rows.find((r) => r.record_id === id)?.n ?? 0);
}
const minus = (a: readonly number[], b: readonly number[]) => a.map((n, i) => n - (b[i] ?? 0));

const visitLink = (v: Visit) => `https://${host()}/book/manage/${v.ids[0] ?? ''}/${v.tokens[0] ?? ''}`;

describe('a visit moves as one', () => {
  it('staff moving the first, the last or the middle booking over REST, MCP and the CLI move every booking by the same amount, each keeping its length, gap, Calendar and staff, with one rescheduled event and one Activity log line per booking per move', async () => {
    const m = await menuOf3();
    const day = freshDay(1);
    const v = await bookVisit(m, utc(day, '10:00'), 'staff');
    const booked = await rowsOf(v.ids);
    const steps: { surface: Surface; names: number; to: string; by: number }[] = [
      { surface: 'rest', names: 0, to: utc(day, '12:00'), by: 120 },
      { surface: 'mcp', names: 2, to: utc(day, '13:15'), by: -30 },
      { surface: 'cli', names: 1, to: utc(day, '12:30'), by: 15 },
    ];
    const seen: Record<string, unknown> = {};
    let before = booked;
    for (const [i, step] of steps.entries()) {
      const mark = await seq();
      const lines = await linesOf('calendars.bookings.reschedule', v.ids);
      const out = await staffOn(step.surface).call('calendars.bookings.reschedule', { id: v.ids[step.names] ?? '', start: step.to });
      const after = await rowsOf(v.ids);
      seen[step.surface] = {
        code: codeOf(out),
        answerStart: out.ok ? Date.parse((out.data as BookingOut).start) : null,
        shifts: shifts(before, after),
        keptShape: keptShape(before, after),
        offsets: offsets(after),
        statuses: after.map((r) => r.status),
        reschedules: after.map((r) => r.reschedules),
        events: await eventsSince(mark, v.ids),
        lines: minus(await linesOf('calendars.bookings.reschedule', v.ids), lines),
      };
      expect(seen[step.surface], `${step.surface} step ${i}: ${said(out)}`).toEqual({
        code: 'ok',
        answerStart: Date.parse(step.to),
        shifts: [step.by, step.by, step.by],
        keptShape: true,
        offsets: offsets(booked),
        statuses: ['booked', 'booked', 'booked'],
        reschedules: [i + 1, i + 1, i + 1],
        events: [{ moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }],
        lines: [1, 1, 1],
      });
      before = after;
    }
    expect({ total: shifts(booked, before), offsets: offsets(before) }).toEqual({ total: [105, 105, 105], offsets: [0, 45, 105] });
  }, 180_000);
});

describe('a clash on any service refuses the whole move', () => {
  it("staff: Kim busy at the whitening's new time, or the x-ray room taken at its new time, refuses the move named on another booking, names that service and moves nothing (no event, no mail)", async () => {
    const m = await menuOf3();
    const day = freshDay(2);
    const v = await bookVisit(m, utc(day, '10:00'), 'staff');
    const consult = await calendar(h, { name: 'Bayside Dental consultation', timeZone: 'UTC', hours: allDay('UTC'), durationMinutes: 60, slotIntervalMinutes: 15, assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false } });
    const elena = await contact(h, { firstName: 'Elena', lastName: 'Sokolova', email: address('elena', 'sokolova') });
    ok(await admin().call('calendars.bookings.create', { calendarId: consult.id, contactId: elena, start: utc(day, '12:45') }), "Elena's consultation with Kim at 12:45");
    const marcus = await contact(h, { firstName: 'Marcus', lastName: 'Bell', email: address('marcus', 'bell') });
    ok(await admin().call('calendars.bookings.create', { calendarId: m.xray.id, contactId: marcus, start: utc(day, '12:45') }), "Marcus's x-ray at 12:45");
    const before = await rowsOf(v.ids);
    const mark = await seq();
    const mail = h.fakes.email.sent.length;
    const userBusy = await staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', start: utc(day, '12:00') });
    const afterUser = await rowsOf(v.ids);
    const roomBusy = await staffOn('mcp').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', start: utc(day, '11:45') });
    const afterRoom = await rowsOf(v.ids);
    const fromLast = await staffOn('cli').call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', start: utc(day, '13:45') });
    const afterLast = await rowsOf(v.ids);
    await settle();
    const verdict = (o: Outcome, service: string) => ({
      code: codeOf(o),
      namesService: saidBy(o).includes(service),
      namesNoOther: SERVICES.filter((s) => s !== service).every((s) => !saidBy(o).includes(s)),
    });
    expect(
      {
        userBusy: verdict(userBusy, WHITENING),
        roomBusy: verdict(roomBusy, XRAY),
        fromLast: verdict(fromLast, WHITENING),
        unmoved: [same(before, afterUser), same(before, afterRoom), same(before, afterLast)],
        events: await eventsSince(mark, v.ids),
        mailsToRosa: mailsTo(mail, v.email).length,
      },
      [userBusy, roomBusy, fromLast].map(said).join(' | '),
    ).toEqual({
      userBusy: { code: 'invalid_input', namesService: true, namesNoOther: true },
      roomBusy: { code: 'invalid_input', namesService: true, namesNoOther: true },
      fromLast: { code: 'invalid_input', namesService: true, namesNoOther: true },
      unmoved: [true, true, true],
      events: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }],
      mailsToRosa: 0,
    });
  }, 180_000);

  it("the Contact's own move from their link: the x-ray running past closing, the whitening inside its notice, or the whitening past its cut-off refuses the whole move, names that service and moves nothing, over REST and the CLI", async () => {
    const m = await menuOf3();
    const day = freshDay(3);
    const v = await bookVisit(m, utc(day, '12:00'), 'visitor');
    const before = await rowsOf(v.ids);
    const mark = await seq();
    const mail = h.fakes.email.sent.length;
    const out: Record<string, unknown> = {};
    const verdict = async (o: Outcome, service: string) => ({
      code: codeOf(o),
      namesService: saidBy(o).includes(service),
      namesNoOther: SERVICES.filter((s) => s !== service).every((s) => !saidBy(o).includes(s)),
      unmoved: same(before, await rowsOf(v.ids)),
    });
    for (const surface of ['rest', 'cli'] as const) {
      out[`hours-${surface}`] = await verdict(await visitorOn(surface).call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', token: v.tokens[2] ?? '', start: utc(day, '15:00') }), XRAY);
    }
    const whiteStart = before[1]?.start ?? 0;
    ok(await admin().call('calendars.availability.set', { calendarId: m.white.id, noticeMinutes: Math.floor((whiteStart - Date.now()) / MIN) - 60 }), "setting the whitening's notice");
    for (const surface of ['rest', 'cli'] as const) {
      out[`notice-${surface}`] = await verdict(await visitorOn(surface).call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '10:00') }), WHITENING);
    }
    ok(await admin().call('calendars.availability.set', { calendarId: m.white.id, noticeMinutes: 0 }), "clearing the whitening's notice");
    ok(await admin().call('calendars.update', { id: m.white.id, selfServiceUntilHours: Math.ceil((whiteStart - Date.now()) / 3_600_000) + 24 }), "setting the whitening's cut-off");
    for (const surface of ['rest', 'cli'] as const) {
      out[`cutoff-${surface}`] = await verdict(await visitorOn(surface).call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '12:30') }), WHITENING);
    }
    await settle();
    const refusedNamed = { code: 'invalid_input', namesService: true, namesNoOther: true, unmoved: true };
    const pastCutOffNamed = { ...refusedNamed, code: 'forbidden' };
    expect({ ...out, events: await eventsSince(mark, v.ids), mailsToRosa: mailsTo(mail, v.email).length }).toEqual({
      'hours-rest': refusedNamed,
      'hours-cli': refusedNamed,
      'notice-rest': refusedNamed,
      'notice-cli': refusedNamed,
      'cutoff-rest': pastCutOffNamed,
      'cutoff-cli': pastCutOffNamed,
      events: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }],
      mailsToRosa: 0,
    });
  }, 180_000);
});

const check = <T = void>(name: string, given: Record<string, string> = {}) => attackCheck<T>('calendars-top-tier.ts', name, { h, expect: acceptanceExpect, given });

interface PaidBooking extends BookingOut {
  payment: { status: string; paymentIds: string[]; paid: { amountMicros: number } | null; refunded: { amountMicros: number } | null };
}

async function until(id: string, test: (b: PaidBooking) => boolean, ms = 20_000): Promise<PaidBooking> {
  const end = Date.now() + ms;
  for (;;) {
    const b = ok<PaidBooking>(await admin().call('calendars.bookings.get', { id }), 'reading the booking');
    if (test(b) || Date.now() > end) return b;
    await sleep(250);
  }
}

async function paidVisit(day: string, polishRefundHours = '48'): Promise<{ ids: string[]; paid: number }> {
  const one = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', { name: 'Bayside Dental deep clean', refundFullHoursBefore: '48' });
  const two = await check<{ calendarId: string; paymentAccountId: string }>('paid-calendar', { name: 'Bayside Dental polish', refundFullHoursBefore: polishRefundHours });
  ok(
    await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: one.calendarId, price: gbp(60), addOns: [] }, { calendarId: two.calendarId, price: gbp(40), addOns: [] }] }] }),
    'setting the paid menu',
  );
  const held = ok<BookingOut & { visit: BookingOut[]; checkout: { id: string } | null }>(
    await visitorOn('rest').call('calendars.bookings.create', {
      calendarId: one.calendarId,
      start: instant(day, '14:00', LONDON),
      person: { firstName: 'Rosa', lastName: 'Delgado', email: address('rosa', 'delgado') },
      services: [{ calendarId: one.calendarId, addOnIds: [] }, { calendarId: two.calendarId, addOnIds: [] }],
    }),
    'Rosa holds the paid visit',
  );
  const checkoutId = held.checkout?.id ?? '';
  const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
  const charged = h.fakes.payments.sent.length;
  ok(await visitorOn('rest').call(tool, { id: checkoutId, card }), 'Rosa pays the visit');
  const c = h.fakes.payments.sent[charged];
  must(c !== undefined, 'no charge captured');
  await check('deliver', { paymentAccountId: one.paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId } }) });
  const ids = [held.id, ...held.visit.map((b) => b.id)];
  for (const id of ids) {
    const b = await until(id, (x) => x.status === 'booked');
    must(b.status === 'booked', `booking ${id} is ${b.status} after the payment`);
  }
  return { ids, paid: c.amountMicros };
}

async function refundsSince(mark: number): Promise<{ count: number; micros: number }> {
  for (let i = 0; i < 60 && h.fakes.payments.refunds.length === mark; i++) {
    await h.engine?.settle();
    await sleep(250);
  }
  await h.engine?.settle();
  await sleep(1_500);
  const taken = h.fakes.payments.refunds.slice(mark);
  return { count: taken.length, micros: taken.reduce((n, r) => n + r.amountMicros, 0) };
}

describe('a visit cancels as one', () => {
  it('staff cancelling the middle booking cancel every booking, each with one cancelled event and one Activity log line, and the Contact gets one notice naming each service; cancelling another booking of it afterwards changes nothing and tells no one', async () => {
    const m = await menuOf3();
    const day = freshDay(4);
    const v = await bookVisit(m, utc(day, '10:00'), 'staff');
    await settle();
    const mark = await seq();
    const lines = await linesOf('calendars.bookings.cancel', v.ids);
    const mail = h.fakes.email.sent.length;
    const out = await staffOn('rest').call('calendars.bookings.cancel', { id: v.ids[1] ?? '', reason: 'Rosa is travelling that week.' });
    await settle();
    const after = await rowsOf(v.ids);
    const toRosa = mailsTo(mail, v.email);
    const first = {
      code: codeOf(out),
      statuses: after.map((r) => r.status),
      events: await eventsSince(mark, v.ids),
      lines: minus(await linesOf('calendars.bookings.cancel', v.ids), lines),
      mails: toRosa.length,
      names: toRosa.map(named),
    };
    const mark2 = await seq();
    const lines2 = await linesOf('calendars.bookings.cancel', v.ids);
    const mail2 = h.fakes.email.sent.length;
    const again = await staffOn('mcp').call('calendars.bookings.cancel', { id: v.ids[2] ?? '' });
    await settle();
    const second = {
      code: codeOf(again),
      unchanged: same(after, await rowsOf(v.ids)),
      events: await eventsSince(mark2, v.ids),
      lines: minus(await linesOf('calendars.bookings.cancel', v.ids), lines2),
      mails: mailsTo(mail2, v.email).length,
    };
    expect({ first, second }, `${said(out)} | ${said(again)} | to Rosa: ${JSON.stringify(toRosa.map((x) => x.subject))}`).toEqual({
      first: {
        code: 'ok',
        statuses: ['cancelled', 'cancelled', 'cancelled'],
        events: [{ moved: 0, cancelled: 1 }, { moved: 0, cancelled: 1 }, { moved: 0, cancelled: 1 }],
        lines: [1, 1, 1],
        mails: 1,
        names: [[...SERVICES]],
      },
      second: { code: 'ok', unchanged: true, events: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }], lines: [0, 0, 0], mails: 0 },
    });
  }, 180_000);

  it("the Contact cancelling from a later booking's link over REST and the CLI cancels the whole visit", async () => {
    const m = await menuOf3();
    const day = freshDay(5);
    const seen: Record<string, unknown> = {};
    for (const [i, surface] of (['rest', 'cli'] as const).entries()) {
      const v = await bookVisit(m, utc(day, i === 0 ? '09:00' : '12:00'), 'visitor');
      const names = 2 - i;
      const out = await visitorOn(surface).call('calendars.bookings.cancel', { id: v.ids[names] ?? '', token: v.tokens[names] ?? '' });
      seen[surface] = { code: codeOf(out), statuses: (await rowsOf(v.ids)).map((r) => r.status), said: out.ok ? '' : said(out) };
    }
    const all = { code: 'ok', statuses: ['cancelled', 'cancelled', 'cancelled'], said: '' };
    expect(seen).toEqual({ rest: all, cli: all });
  }, 180_000);

  it('a paid visit cancelled by staff naming its later booking is refunded once, in full, and its bookings read refunded; cancelling its first booking afterwards refunds nothing more', async () => {
    const { ids, paid } = await paidVisit(freshDay(1));
    const mark = h.fakes.payments.refunds.length;
    const seqMark = await seq();
    const out = await staffOn('rest').call('calendars.bookings.cancel', { id: ids[1] ?? '' });
    const refunded = await refundsSince(mark);
    const afterFirst = await until(ids[0] ?? '', (b) => b.payment.status === 'refunded');
    const afterSecond = await until(ids[1] ?? '', (b) => b.payment.status === 'refunded');
    const again = await staffOn('cli').call('calendars.bookings.cancel', { id: ids[0] ?? '' });
    const total = await refundsSince(mark);
    const { rows: failed } = await h.pools.admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_events WHERE seq > $1::bigint AND record_id::text = ANY($2::text[]) AND event_type = 'calendars.booking.refund-failed'",
      [seqMark, ids],
    );
    expect(
      {
        code: codeOf(out),
        refunded,
        statuses: [afterFirst.status, afterSecond.status],
        payments: [afterFirst.payment.status, afterSecond.payment.status],
        againCode: codeOf(again),
        total,
        refundFailed: failed[0]?.n ?? 0,
      },
      `${said(out)} | ${said(again)}`,
    ).toEqual({
      code: 'ok',
      refunded: { count: 1, micros: paid },
      statuses: ['cancelled', 'cancelled'],
      payments: ['refunded', 'refunded'],
      againCode: 'ok',
      total: { count: 1, micros: paid },
      refundFailed: 0,
    });
  }, 180_000);

  it('a paid visit cancelled by two staff at once, each through a different booking of it, is refunded once', async () => {
    const { ids, paid } = await paidVisit(freshDay(2));
    const mark = h.fakes.payments.refunds.length;
    const both = await Promise.all([staffOn('rest').call('calendars.bookings.cancel', { id: ids[0] ?? '' }), staffOn('cli').call('calendars.bookings.cancel', { id: ids[1] ?? '' })]);
    const refunded = await refundsSince(mark);
    const rows = await rowsOf(ids);
    expect({ codes: both.map(codeOf), refunded, statuses: rows.map((r) => r.status) }, both.map(said).join(' | ')).toEqual({
      codes: ['ok', 'ok'],
      refunded: { count: 1, micros: paid },
      statuses: ['cancelled', 'cancelled'],
    });
  }, 180_000);
});

async function refundDueSince(mark: string, ids: readonly string[]): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string }>(
    "SELECT record_id::text AS record_id FROM outbox_events WHERE seq > $1::bigint AND record_id::text = ANY($2::text[]) AND event_type = 'calendars.booking.refund-due'",
    [mark, ids],
  );
  return ids.map((id) => rows.filter((r) => r.record_id === id).length);
}

async function attentionAbout(kind: string, ids: readonly string[]): Promise<number[]> {
  const count = async () => {
    const out = ok<{ items: { kind: string; about: { kind: string; id: string } | null }[] }>(await admin().call('needs-attention.list', {}), "reading Acme's Needs attention");
    return ids.map((id) => out.items.filter((i) => i.kind === kind && i.about?.id === id).length);
  };
  for (let i = 0; i < 60; i++) {
    const now = await count();
    if ((now[0] ?? 0) > 0) return now;
    await h.engine?.settle();
    await sleep(250);
  }
  return count();
}

const readPaid = async (ids: readonly string[]) => {
  const out: PaidBooking[] = [];
  for (const id of ids) out.push(ok<PaidBooking>(await admin().call('calendars.bookings.get', { id }), 'reading the booking'));
  return out;
};

describe("a paid visit's one refund rule", () => {
  it("the first booking (the payer) cancelled alone while the polish showed refunds nothing; the polish set back to booked and cancelled last refunds the visit once, in full, by the payer's Calendar's rule (the polish's own would refund nothing), both reading refunded; cancelling either again refunds nothing more", async () => {
    const { ids, paid } = await paidVisit(freshDay(3), '24000');
    const payer = ids[0] ?? '';
    const polish = ids[1] ?? '';
    const mark = h.fakes.payments.refunds.length;
    ok(await admin().call('calendars.bookings.update', { id: polish, status: 'showed' }), 'marking the polish showed');
    const payerAlone = await staffOn('rest').call('calendars.bookings.cancel', { id: payer });
    const afterPayer = { statuses: (await rowsOf(ids)).map((r) => r.status), refunds: await refundsSince(mark) };
    ok(await admin().call('calendars.bookings.update', { id: polish, status: 'booked' }), 'setting the polish back to booked');
    const last = await staffOn('mcp').call('calendars.bookings.cancel', { id: polish });
    const afterLast = await refundsSince(mark);
    const payerRead = await until(payer, (b) => b.payment.status === 'refunded');
    const polishRead = await until(polish, (b) => b.payment.status === 'refunded');
    const again = [await staffOn('cli').call('calendars.bookings.cancel', { id: payer }), await staffOn('rest').call('calendars.bookings.cancel', { id: polish })];
    const total = await refundsSince(mark);
    expect(
      {
        payerAlone: codeOf(payerAlone),
        afterPayer,
        last: codeOf(last),
        afterLast,
        statuses: [payerRead.status, polishRead.status],
        payments: [payerRead.payment.status, polishRead.payment.status],
        again: again.map(codeOf),
        total,
      },
      [payerAlone, last, ...again].map(said).join(' | '),
    ).toEqual({
      payerAlone: 'ok',
      afterPayer: { statuses: ['cancelled', 'showed'], refunds: { count: 0, micros: 0 } },
      last: 'ok',
      afterLast: { count: 1, micros: paid },
      statuses: ['cancelled', 'cancelled'],
      payments: ['refunded', 'refunded'],
      again: ['ok', 'ok'],
      total: { count: 1, micros: paid },
    });
  }, 240_000);

  it('with the first booking (the payer) marked showed, cancelling the polish refunds nothing and the payment stays paid on both', async () => {
    const { ids } = await paidVisit(freshDay(4));
    const mark = h.fakes.payments.refunds.length;
    ok(await admin().call('calendars.bookings.update', { id: ids[0] ?? '', status: 'showed' }), 'marking the deep clean showed');
    const out = await staffOn('rest').call('calendars.bookings.cancel', { id: ids[1] ?? '' });
    const refunds = await refundsSince(mark);
    const reads = await readPaid(ids);
    expect({ code: codeOf(out), refunds, statuses: reads.map((b) => b.status), payments: reads.map((b) => b.payment.status) }, said(out)).toEqual({
      code: 'ok',
      refunds: { count: 0, micros: 0 },
      statuses: ['showed', 'cancelled'],
      payments: ['paid', 'paid'],
    });
  }, 240_000);

  it("Rosa cancelling the paid visit herself from the polish's link moves no money: both cancelled, the payment still paid, one refund-due and one Needs attention item, both on the first booking; staff cancelling again refunds nothing", async () => {
    const { ids } = await paidVisit(freshDay(5));
    const payer = ids[0] ?? '';
    const polish = ids[1] ?? '';
    const mark = h.fakes.payments.refunds.length;
    const seqMark = await seq();
    const out = await visitorOn('rest').call('calendars.bookings.cancel', { id: polish, token: await tokenOf(polish) });
    const refunds = await refundsSince(mark);
    const reads = await readPaid(ids);
    const items = await attentionAbout('refund-due', ids);
    const again = await staffOn('rest').call('calendars.bookings.cancel', { id: payer });
    const total = await refundsSince(mark);
    expect(
      {
        code: codeOf(out),
        refunds,
        statuses: reads.map((b) => b.status),
        payments: reads.map((b) => b.payment.status),
        refundDue: await refundDueSince(seqMark, ids),
        attention: items,
        again: codeOf(again),
        total,
      },
      `${said(out)} | ${said(again)}`,
    ).toEqual({
      code: 'ok',
      refunds: { count: 0, micros: 0 },
      statuses: ['cancelled', 'cancelled'],
      payments: ['paid', 'paid'],
      refundDue: [1, 0],
      attention: [1, 0],
      again: 'ok',
      total: { count: 0, micros: 0 },
    });
  }, 240_000);
});

describe('one notice per change, one link', () => {
  it("the Contact's confirmation, every service's reminders and the notice of a move named on the last booking carry the visit's one link (its first booking's) and name each service, one mail each", async () => {
    const m = await menuOf3();
    for (const cal of [m.clean, m.white, m.xray]) {
      ok(
        await admin().call('calendars.reminders.set', { calendarId: cal.id, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'See you tomorrow. To change or cancel: {{booking.manageLink}}' }], window: null }),
        'setting a reminder',
      );
    }
    const day = freshDay(6);
    const mail = h.fakes.email.sent.length;
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    await settle();
    const confirmations = mailsTo(mail, v.email);
    const reminderLinks = async () => {
      const out: string[][] = [];
      for (const id of v.ids) {
        const b = ok<BookingOut>(await admin().call('calendars.bookings.get', { id }), 'reading the booking');
        const queued = b.reminders.filter((r) => r.status === 'queued');
        out.push([...new Set(queued.flatMap((r) => [...r.text.matchAll(/\/book\/manage\/([0-9a-f-]{36})\//g)].map((x) => x[1] ?? '')))]);
      }
      return out;
    };
    const atBooking = await reminderLinks();
    const moveMail = h.fakes.email.sent.length;
    ok(await staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', start: utc(day, '12:45') }), 'the front desk moves the visit an hour later from its x-ray');
    await settle();
    const moved = mailsTo(moveMail, v.email);
    const first = v.ids[0] ?? '';
    expect(
      {
        confirmations: confirmations.length,
        confirmationNames: confirmations.map(named),
        confirmationLinks: confirmations.map(linkedIds),
        confirmationWhole: confirmations.every((x) => wording(x).includes(visitLink(v))),
        reminderLinksAtBooking: atBooking,
        moved: moved.length,
        movedNames: moved.map(named),
        movedLinks: moved.map(linkedIds),
        reminderLinksAfterMove: await reminderLinks(),
      },
      `confirmations: ${JSON.stringify(confirmations.map((x) => x.subject))}; moved: ${JSON.stringify(moved.map((x) => x.subject))}`,
    ).toEqual({
      confirmations: 1,
      confirmationNames: [[...SERVICES]],
      confirmationLinks: [[first]],
      confirmationWhole: true,
      reminderLinksAtBooking: [[first], [first], [first]],
      moved: 1,
      movedNames: [[...SERVICES]],
      movedLinks: [[first]],
      reminderLinksAfterMove: [[first], [first], [first]],
    });
  }, 180_000);

  it('a visit whose first Calendar sends no confirmation still gets one confirmation, from the first later Calendar that sends one, with the visit\'s one link; a move of it is told once, with that link', async () => {
    const m = await menuOf3();
    ok(await admin().call('calendars.notifications.update', { calendarId: m.clean.id, confirmations: [] }), "turning the cleaning's confirmations off");
    const day = freshDay(0);
    const mail = h.fakes.email.sent.length;
    const v = await bookVisit(m, utc(day, '10:00'), 'staff');
    await settle();
    const confirmations = mailsTo(mail, v.email);
    const moveMail = h.fakes.email.sent.length;
    ok(await staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', start: utc(day, '11:15') }), 'the front desk moves the visit 30 minutes later from its whitening');
    await settle();
    const moved = mailsTo(moveMail, v.email);
    const first = v.ids[0] ?? '';
    expect(
      {
        confirmations: confirmations.length,
        confirmationNames: confirmations.map(named),
        confirmationLinks: confirmations.map(linkedIds),
        moved: moved.length,
        movedLinks: moved.map(linkedIds),
      },
      `confirmations: ${JSON.stringify(confirmations.map((x) => x.subject))}; moved: ${JSON.stringify(moved.map((x) => x.subject))}`,
    ).toEqual({ confirmations: 1, confirmationNames: [[...SERVICES]], confirmationLinks: [[first]], moved: 1, movedLinks: [[first]] });
  }, 180_000);
});

interface ManageOut {
  calendarId: string;
  calendar: string;
  cancelled: boolean;
  visit: { calendarId: string; calendar: string; start: string; end: string }[];
}

describe('the change-or-cancel page', () => {
  it("reads the whole visit from each of its bookings' links, and the Contact's move from a later booking's link over REST and the CLI moves every booking, one event each", async () => {
    const m = await menuOf3();
    const day = freshDay(1);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    const read = async () => {
      const rows = await rowsOf(v.ids);
      const want = rows.map((r) => ({ calendarId: r.calendarId, start: r.start }));
      const out: boolean[] = [];
      for (const [i, id] of v.ids.entries()) {
        const page = await visitorOn('rest').call('calendars.bookings.manage-get', { id, token: v.tokens[i] ?? '' });
        const got = page.ok ? (page.data as ManageOut).visit.map((s) => ({ calendarId: s.calendarId, start: Date.parse(s.start) })) : [];
        out.push(JSON.stringify(got) === JSON.stringify(want) && page.ok && (page.data as ManageOut).visit.map((s) => s.calendar).join('|') === SERVICES.join('|'));
      }
      return out;
    };
    const atBooking = await read();
    const booked = await rowsOf(v.ids);
    const mark = await seq();
    const viaRest = await visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', token: v.tokens[1] ?? '', start: utc(day, '11:45') });
    const afterRest = await rowsOf(v.ids);
    const restEvents = await eventsSince(mark, v.ids);
    const afterRestRead = await read();
    const mark2 = await seq();
    const viaCli = await visitorOn('cli').call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', token: v.tokens[2] ?? '', start: utc(day, '13:15') });
    const afterCli = await rowsOf(v.ids);
    expect(
      {
        atBooking,
        rest: { code: codeOf(viaRest), shifts: shifts(booked, afterRest), kept: keptShape(booked, afterRest), events: restEvents },
        afterRestRead,
        cli: { code: codeOf(viaCli), shifts: shifts(afterRest, afterCli), kept: keptShape(afterRest, afterCli), events: await eventsSince(mark2, v.ids) },
      },
      `${said(viaRest)} | ${said(viaCli)}`,
    ).toEqual({
      atBooking: [true, true, true],
      rest: { code: 'ok', shifts: [60, 60, 60], kept: true, events: [{ moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }] },
      afterRestRead: [true, true, true],
      cli: { code: 'ok', shifts: [30, 30, 30], kept: true, events: [{ moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }] },
    });
  }, 180_000);

  it("another Contact's link (a booking alone, or a booking of their own visit) can't read, move or cancel any booking of Rosa's visit", async () => {
    const m = await menuOf3();
    const day = freshDay(2);
    const rosa = await bookVisit(m, utc(day, '09:00'), 'visitor');
    const elenaVisit = await bookVisit(m, utc(day, '12:00'), 'visitor', 'Elena', 'Sokolova');
    const alone = ok<BookingOut>(
      await visitorOn('rest').call('calendars.bookings.create', { calendarId: m.xray.id, start: utc(day, '14:00'), person: { firstName: 'Marcus', lastName: 'Bell', email: address('marcus', 'bell') } }),
      'Marcus books an x-ray alone',
    );
    const foreign = [await tokenOf(alone.id), elenaVisit.tokens[0] ?? '', elenaVisit.tokens[1] ?? ''];
    const beforeRosa = await rowsOf(rosa.ids);
    const beforeOthers = await rowsOf([...elenaVisit.ids, alone.id]);
    const tries: string[] = [];
    for (const token of foreign) {
      for (const [i, id] of rosa.ids.entries()) {
        const readOut = await visitorOn('rest').call('calendars.bookings.manage-get', { id, token });
        const moveOut = await visitorOn(i % 2 === 0 ? 'rest' : 'cli').call('calendars.bookings.reschedule', { id, token, start: utc(day, '10:00') });
        const cancelOut = await visitorOn(i % 2 === 0 ? 'cli' : 'rest').call('calendars.bookings.cancel', { id, token });
        for (const [what, o] of [['read', readOut], ['move', moveOut], ['cancel', cancelOut]] as const) if (o.ok) tries.push(`${what} ${id} with a foreign token: ${said(o)}`);
      }
    }
    expect({ reached: tries, rosaUnchanged: same(beforeRosa, await rowsOf(rosa.ids)), othersUnchanged: same(beforeOthers, await rowsOf([...elenaVisit.ids, alone.id])) }).toEqual({
      reached: [],
      rosaUnchanged: true,
      othersUnchanged: true,
    });
  }, 180_000);
});

describe('a booking alone', () => {
  it("a booking that is no visit's moves and cancels alone, with its own link in its one notice, and leaves the same Contact's visit untouched", async () => {
    const m = await menuOf3();
    const day = freshDay(3);
    const v = await bookVisit(m, utc(day, '09:00'), 'visitor');
    const single = ok<BookingOut>(
      await visitorOn('rest').call('calendars.bookings.create', { calendarId: m.clean.id, start: utc(day, '13:00'), person: { firstName: 'Rosa', lastName: 'Delgado', email: v.email } }),
      'Rosa books a cleaning alone',
    );
    const token = await tokenOf(single.id);
    await settle();
    const visitBefore = await rowsOf(v.ids);
    const singleBefore = await rowsOf([single.id]);
    const mark = await seq();
    const mail = h.fakes.email.sent.length;
    const moved = await visitorOn('rest').call('calendars.bookings.reschedule', { id: single.id, token, start: utc(day, '14:00') });
    await settle();
    const singleMoved = await rowsOf([single.id]);
    const movedMails = mailsTo(mail, v.email);
    const visitAfterMove = await rowsOf(v.ids);
    const cancelMail = h.fakes.email.sent.length;
    const cancelled = await staffOn('rest').call('calendars.bookings.cancel', { id: single.id });
    await settle();
    expect(
      {
        moved: codeOf(moved),
        singleShift: shifts(singleBefore, singleMoved),
        visitUntouchedByMove: same(visitBefore, visitAfterMove),
        movedMails: movedMails.length,
        movedLinks: movedMails.map(linkedIds),
        cancelled: codeOf(cancelled),
        singleStatus: (await rowsOf([single.id]))[0]?.status,
        visitUntouchedByCancel: same(visitBefore, await rowsOf(v.ids)),
        cancelMails: mailsTo(cancelMail, v.email).length,
        visitEvents: await eventsSince(mark, v.ids),
        singleEvents: await eventsSince(mark, [single.id]),
      },
      `${said(moved)} | ${said(cancelled)}`,
    ).toEqual({
      moved: 'ok',
      singleShift: [60],
      visitUntouchedByMove: true,
      movedMails: 1,
      movedLinks: [[single.id]],
      cancelled: 'ok',
      singleStatus: 'cancelled',
      visitUntouchedByCancel: true,
      cancelMails: 1,
      visitEvents: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }],
      singleEvents: [{ moved: 1, cancelled: 1 }],
    });
  }, 180_000);
});

describe('a booking come to an outcome stays put', () => {
  it('with the cleaning marked showed and the x-ray a no-show, moving or cancelling the whitening changes the whitening alone', async () => {
    const m = await menuOf3();
    const day = freshDay(4);
    const v = await bookVisit(m, utc(day, '10:00'), 'staff');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[0] ?? '', status: 'showed' }), 'marking the cleaning showed');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[2] ?? '', status: 'no-show' }), 'marking the x-ray a no-show');
    const before = await rowsOf(v.ids);
    const move = await staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', start: utc(day, '12:00') });
    const afterMove = await rowsOf(v.ids);
    const cancel = await staffOn('rest').call('calendars.bookings.cancel', { id: v.ids[1] ?? '' });
    const afterCancel = await rowsOf(v.ids);
    expect(
      {
        move: codeOf(move),
        shifts: shifts(before, afterMove),
        statusesAfterMove: afterMove.map((r) => r.status),
        cancel: codeOf(cancel),
        statusesAfterCancel: afterCancel.map((r) => r.status),
        outcomesUnmoved: [afterCancel[0]?.start === before[0]?.start, afterCancel[2]?.start === before[2]?.start],
      },
      `${said(move)} | ${said(cancel)}`,
    ).toEqual({
      move: 'ok',
      shifts: [0, 75, 0],
      statusesAfterMove: ['showed', 'booked', 'no-show'],
      cancel: 'ok',
      statusesAfterCancel: ['showed', 'cancelled', 'no-show'],
      outcomesUnmoved: [true, true],
    });
  }, 180_000);

  it("with the cleaning marked showed, the visit's one link (the cleaning's) shows the whitening and x-ray, and the Contact's move from it lands the whitening on the time picked, the x-ray by as much, and never moves the showed cleaning", async () => {
    const m = await menuOf3();
    const day = freshDay(5);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[0] ?? '', status: 'showed' }), 'marking the cleaning showed');
    const before = await rowsOf(v.ids);
    const page = await visitorOn('rest').call('calendars.bookings.manage-get', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    const shown = page.ok ? (page.data as ManageOut) : null;
    const out = await visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '11:00') });
    const after = await rowsOf(v.ids);
    expect(
      {
        page: shown && { calendarId: shown.calendarId, cancelled: shown.cancelled, services: shown.visit.map((s) => [s.calendar, Date.parse(s.start)]) },
        code: codeOf(out),
        shifts: shifts(before, after),
        whiteningAt: after[1]?.start,
        statuses: after.map((r) => r.status),
      },
      `${said(page)} | ${said(out)}`,
    ).toEqual({
      page: { calendarId: m.white.id, cancelled: false, services: [[WHITENING, before[1]?.start], [XRAY, before[2]?.start]] },
      code: 'ok',
      shifts: [0, 15, 15],
      whiteningAt: Date.parse(utc(day, '11:00')),
      statuses: ['showed', 'booked', 'booked'],
    });
  }, 180_000);
});

function consistent(booked: readonly Row[], after: readonly Row[], allowed: readonly number[]) {
  const moved = shifts(booked, after);
  return {
    sameShift: moved.every((s) => s === moved[0]),
    shiftAllowed: allowed.includes(moved[0] ?? Number.NaN),
    gapsKept: JSON.stringify(offsets(after)) === JSON.stringify(offsets(booked)),
    shapeKept: keptShape(booked, after),
    sameReschedules: after.every((r) => r.reschedules === after[0]?.reschedules),
  };
}
const CONSISTENT = { sameShift: true, shiftAllowed: true, gapsKept: true, shapeKept: true, sameReschedules: true };
const CLEAN = ['ok', 'invalid_input', 'conflict'];

describe('two changes of one visit at once', () => {
  it('two staff moves fired at once through different bookings of the visit (REST on the first, MCP on the second) leave every booking moved by the same amount, three rounds', async () => {
    const m = await menuOf3();
    const rounds: unknown[] = [];
    const told: string[] = [];
    for (let round = 0; round < 3; round++) {
      const day = freshDay(round);
      const v = await bookVisit(m, utc(day, '10:00'), 'staff');
      const booked = await rowsOf(v.ids);
      const both = await Promise.all([
        staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', start: utc(day, '11:00') }),
        staffOn('mcp').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', start: utc(day, '12:45') }),
      ]);
      const after = await rowsOf(v.ids);
      rounds.push({ ...consistent(booked, after, [60, 120]), clean: both.every((o) => CLEAN.includes(codeOf(o))), oneOk: both.some((o) => o.ok) });
      told.push(both.map(said).join(' | ').slice(0, 600));
    }
    expect(rounds, told.join('\n')).toEqual(rounds.map(() => ({ ...CONSISTENT, clean: true, oneOk: true })));
  }, 300_000);

  it("the Contact's move from the x-ray's link and a staff move named on the cleaning, at once, leave every booking moved by the same amount", async () => {
    const m = await menuOf3();
    const rounds: unknown[] = [];
    for (let round = 0; round < 2; round++) {
      const day = freshDay(round + 3);
      const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
      const booked = await rowsOf(v.ids);
      const both = await Promise.all([
        visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', token: v.tokens[2] ?? '', start: utc(day, '12:15') }),
        staffOn('cli').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', start: utc(day, '11:30') }),
      ]);
      const after = await rowsOf(v.ids);
      rounds.push({ ...consistent(booked, after, [30, 90]), clean: both.every((o) => CLEAN.includes(codeOf(o))), oneOk: both.some((o) => o.ok) });
    }
    expect(rounds).toEqual(rounds.map(() => ({ ...CONSISTENT, clean: true, oneOk: true })));
  }, 300_000);

  it('a move named on the x-ray and a cancel named on the cleaning, at once, leave the whole visit cancelled and never half moved', async () => {
    const m = await menuOf3();
    const rounds: unknown[] = [];
    for (let round = 0; round < 2; round++) {
      const day = freshDay(round + 5);
      const v = await bookVisit(m, utc(day, '10:00'), 'staff');
      const booked = await rowsOf(v.ids);
      const both = await Promise.all([
        staffOn('mcp').call('calendars.bookings.reschedule', { id: v.ids[2] ?? '', start: utc(day, '12:45') }),
        staffOn('rest').call('calendars.bookings.cancel', { id: v.ids[0] ?? '' }),
      ]);
      const after = await rowsOf(v.ids);
      const [move, cancel] = both;
      rounds.push({ ...consistent(booked, after, [0, 60]), statuses: after.map((r) => r.status), cancelOk: cancel.ok, moveClean: CLEAN.includes(codeOf(move)) });
    }
    expect(rounds).toEqual(rounds.map(() => ({ ...CONSISTENT, statuses: ['cancelled', 'cancelled', 'cancelled'], cancelOk: true, moveClean: true })));
  }, 300_000);
});

describe('every refusal of a visit change names the service', () => {
  it("the Contact's move and cancel from the visit's one link past the cleaning's own cut-off are refused naming the cleaning, and a cancel past the x-ray's cut-off names the x-ray; nothing changes", async () => {
    const m = await menuOf3();
    const day = freshDay(6);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    const before = await rowsOf(v.ids);
    const mark = await seq();
    const past = Math.ceil(((before[0]?.start ?? 0) - Date.now()) / 3_600_000) + 24;
    const verdict = (o: Outcome, service: string) => ({
      code: codeOf(o),
      namesService: saidBy(o).includes(service),
      namesNoOther: SERVICES.filter((s) => s !== service).every((s) => !saidBy(o).includes(s)),
    });
    ok(await admin().call('calendars.update', { id: m.clean.id, selfServiceUntilHours: past }), "setting the cleaning's cut-off");
    const moveOwn = await visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '11:00') });
    const cancelOwn = await visitorOn('cli').call('calendars.bookings.cancel', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    ok(await admin().call('calendars.update', { id: m.clean.id, selfServiceUntilHours: null }), "clearing the cleaning's cut-off");
    ok(await admin().call('calendars.update', { id: m.xray.id, selfServiceUntilHours: past }), "setting the x-ray's cut-off");
    const cancelOther = await visitorOn('rest').call('calendars.bookings.cancel', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    const refused = { code: 'forbidden', namesService: true, namesNoOther: true };
    expect(
      {
        moveOwn: verdict(moveOwn, CLEANING),
        cancelOwn: verdict(cancelOwn, CLEANING),
        cancelOther: verdict(cancelOther, XRAY),
        unchanged: same(before, await rowsOf(v.ids)),
        events: await eventsSince(mark, v.ids),
      },
      [moveOwn, cancelOwn, cancelOther].map(said).join(' | '),
    ).toEqual({
      moveOwn: refused,
      cancelOwn: refused,
      cancelOther: refused,
      unchanged: true,
      events: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }, { moved: 0, cancelled: 0 }],
    });
  }, 180_000);

  it("with only the cleaning still on (the whitening showed, the x-ray a no-show), the cleaning's link shows the cleaning alone and its own cut-off refuses the Contact's move and cancel, naming the cleaning, changing nothing", async () => {
    const m = await menuOf3();
    const day = freshDay(0);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[1] ?? '', status: 'showed' }), 'marking the whitening showed');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[2] ?? '', status: 'no-show' }), 'marking the x-ray a no-show');
    const before = await rowsOf(v.ids);
    ok(await admin().call('calendars.update', { id: m.clean.id, selfServiceUntilHours: Math.ceil(((before[0]?.start ?? 0) - Date.now()) / 3_600_000) + 24 }), "setting the cleaning's cut-off");
    const page = await visitorOn('rest').call('calendars.bookings.manage-get', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    const shown = page.ok ? (page.data as ManageOut) : null;
    const move = await visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '11:00') });
    const cancel = await visitorOn('cli').call('calendars.bookings.cancel', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    expect(
      {
        page: shown && { calendarId: shown.calendarId, calendar: shown.calendar, services: shown.visit.length },
        move: { code: codeOf(move), cutOff: saidBy(move).includes('can no longer be moved online'), namesService: saidBy(move).includes(`${CLEANING}: `) },
        cancel: { code: codeOf(cancel), cutOff: saidBy(cancel).includes('can no longer be cancelled online'), namesService: saidBy(cancel).includes(`${CLEANING}: `) },
        unchanged: same(before, await rowsOf(v.ids)),
      },
      [page, move, cancel].map(said).join(' | '),
    ).toEqual({
      page: { calendarId: m.clean.id, calendar: CLEANING, services: 0 },
      move: { code: 'forbidden', cutOff: true, namesService: true },
      cancel: { code: 'forbidden', cutOff: true, namesService: true },
      unchanged: true,
    });
  }, 180_000);
});

async function cleaningCancelled(v: readonly string[]): Promise<void> {
  ok(await staffOn('rest').call('calendars.bookings.cancel', { id: v[0] ?? '' }), 'the front desk cancels the visit');
  for (const id of v.slice(1)) ok(await admin().call('calendars.bookings.update', { id, status: 'booked' }), 'booking a service of it again');
  await settle();
}

describe("the visit's one link once its first booking is cancelled", () => {
  it("with the cleaning cancelled and the whitening and x-ray booked again, the cleaning's link shows those two, the Contact's move from it lands the whitening on the time picked and the x-ray by as much, told once naming both with the cleaning's link, and the cancel from it cancels both; the cancelled cleaning never moves", async () => {
    const m = await menuOf3();
    const day = freshDay(1);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    await cleaningCancelled(v.ids);
    const before = await rowsOf(v.ids);
    const page = await visitorOn('rest').call('calendars.bookings.manage-get', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    const shown = page.ok ? (page.data as ManageOut) : null;
    const mark = await seq();
    const mail = h.fakes.email.sent.length;
    const moved = await visitorOn('rest').call('calendars.bookings.reschedule', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '', start: utc(day, '12:00') });
    await settle();
    const afterMove = await rowsOf(v.ids);
    const told = mailsTo(mail, v.email);
    const moveEvents = await eventsSince(mark, v.ids);
    const mark2 = await seq();
    const cancelled = await visitorOn('cli').call('calendars.bookings.cancel', { id: v.ids[0] ?? '', token: v.tokens[0] ?? '' });
    const afterCancel = await rowsOf(v.ids);
    expect(
      {
        statusesBefore: before.map((r) => r.status),
        page: shown && { calendarId: shown.calendarId, cancelled: shown.cancelled, services: shown.visit.map((s) => [s.calendar, Date.parse(s.start)]) },
        moved: codeOf(moved),
        shifts: shifts(before, afterMove),
        whiteningAt: afterMove[1]?.start,
        told: told.length,
        toldNames: told.map(named),
        toldLinks: told.map(linkedIds),
        moveEvents,
        cancelled: codeOf(cancelled),
        statusesAfterCancel: afterCancel.map((r) => r.status),
        cleaningNeverMoved: afterCancel[0]?.start === before[0]?.start,
        cancelEvents: await eventsSince(mark2, v.ids),
      },
      `${said(page)} | ${said(moved)} | ${said(cancelled)} | told: ${JSON.stringify(told.map((x) => x.subject))}`,
    ).toEqual({
      statusesBefore: ['cancelled', 'booked', 'booked'],
      page: { calendarId: m.white.id, cancelled: false, services: [[WHITENING, before[1]?.start], [XRAY, before[2]?.start]] },
      moved: 'ok',
      shifts: [0, 75, 75],
      whiteningAt: Date.parse(utc(day, '12:00')),
      told: 1,
      toldNames: [[WHITENING, XRAY]],
      toldLinks: [[v.ids[0] ?? '']],
      moveEvents: [{ moved: 0, cancelled: 0 }, { moved: 1, cancelled: 0 }, { moved: 1, cancelled: 0 }],
      cancelled: 'ok',
      statusesAfterCancel: ['cancelled', 'cancelled', 'cancelled'],
      cleaningNeverMoved: true,
      cancelEvents: [{ moved: 0, cancelled: 0 }, { moved: 0, cancelled: 1 }, { moved: 0, cancelled: 1 }],
    });
  }, 180_000);

  it("a service of the visit booked again after the visit was cancelled keeps the visit's one link (the cleaning's) in its reminders, not its own", async () => {
    const m = await menuOf3();
    ok(
      await admin().call('calendars.reminders.set', { calendarId: m.white.id, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'See you tomorrow. To change or cancel: {{booking.manageLink}}' }], window: null }),
      "setting the whitening's reminder",
    );
    const v = await bookVisit(m, utc(freshDay(2), '10:00'), 'visitor');
    await cleaningCancelled(v.ids);
    const b = ok<BookingOut>(await admin().call('calendars.bookings.get', { id: v.ids[1] ?? '' }), 'reading the whitening');
    const links = [...new Set(b.reminders.filter((r) => r.status === 'queued').flatMap((r) => [...r.text.matchAll(/\/book\/manage\/([0-9a-f-]{36})\//g)].map((x) => x[1] ?? '')))];
    expect(links, JSON.stringify({ ids: v.ids })).toEqual([v.ids[0] ?? '']);
  }, 180_000);

  it("a booking of the visit moved and then cancelled alone (the cleaning showed, the x-ray a no-show) keeps the visit's one link (the cleaning's) in its new reminders and Rosa's move notice, and her one cancel notice carries no other booking's link", async () => {
    const m = await menuOf3();
    ok(
      await admin().call('calendars.reminders.set', { calendarId: m.white.id, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'See you tomorrow. To change or cancel: {{booking.manageLink}}' }], window: null }),
      "setting the whitening's reminder",
    );
    const day = freshDay(3);
    const v = await bookVisit(m, utc(day, '10:00'), 'visitor');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[0] ?? '', status: 'showed' }), 'marking the cleaning showed');
    ok(await admin().call('calendars.bookings.update', { id: v.ids[2] ?? '', status: 'no-show' }), 'marking the x-ray a no-show');
    await settle();
    const before = await rowsOf(v.ids);
    const mail = h.fakes.email.sent.length;
    const moved = await staffOn('rest').call('calendars.bookings.reschedule', { id: v.ids[1] ?? '', start: utc(day, '11:45') });
    await settle();
    const afterMove = await rowsOf(v.ids);
    const movedMails = mailsTo(mail, v.email);
    const w = ok<BookingOut>(await admin().call('calendars.bookings.get', { id: v.ids[1] ?? '' }), 'reading the whitening');
    const reminderLinks = [...new Set(w.reminders.filter((r) => r.status === 'queued').flatMap((r) => [...r.text.matchAll(/\/book\/manage\/([0-9a-f-]{36})\//g)].map((x) => x[1] ?? '')))];
    const cancelMail = h.fakes.email.sent.length;
    const cancelled = await staffOn('rest').call('calendars.bookings.cancel', { id: v.ids[1] ?? '' });
    await settle();
    const cancelMails = mailsTo(cancelMail, v.email);
    const first = v.ids[0] ?? '';
    expect(
      {
        moved: codeOf(moved),
        shifts: shifts(before, afterMove),
        reminderLinks,
        movedLinks: movedMails.map(linkedIds),
        cancelled: codeOf(cancelled),
        statuses: (await rowsOf(v.ids)).map((r) => r.status),
        cancelMails: cancelMails.length,
        cancelOtherLinks: cancelMails.flatMap(linkedIds).filter((id) => id !== first),
      },
      `${said(moved)} | ${said(cancelled)} | moved: ${JSON.stringify(movedMails.map((x) => x.subject))}; cancelled: ${JSON.stringify(cancelMails.map((x) => x.subject))}`,
    ).toEqual({
      moved: 'ok',
      shifts: [0, 60, 0],
      reminderLinks: [first],
      movedLinks: [[first]],
      cancelled: 'ok',
      statuses: ['showed', 'cancelled', 'no-show'],
      cancelMails: 1,
      cancelOtherLinks: [],
    });
  }, 180_000);
});

async function agentOnEmail(calendarIds: readonly string[]): Promise<void> {
  const mail = ok<{ channelAccounts: { id: string; status: string }[] }>(await admin().call('channel-accounts.list', { channel: 'email' }), "Acme's email Channel accounts").channelAccounts.find(
    (a) => a.status !== 'disconnected',
  );
  must(mail !== undefined, 'Acme has no email Channel account');
  const agent = ok<{ id: string }>(
    await admin().call('live-ai-agents.create', {
      name: 'Bayside Dental front desk',
      instructions: { prompt: "Help Bayside Dental's patients with their appointments." },
      tools: ['conversations.send', 'calendars.bookings.list', 'calendars.bookings.cancel', 'calendars.bookings.reschedule', 'live-ai-agents.verify.send-code', 'live-ai-agents.verify.check-code'],
      calendarIds,
    }),
    'making the agent',
  );
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  const others = ok<{ agents: { id: string; channelAccountIds: string[] }[] }>(await admin().call('live-ai-agents.list', { limit: 200 }), 'listing agents');
  for (const other of others.agents) {
    if (other.id !== agent.id && other.channelAccountIds.includes(mail.id)) {
      ok(await admin().call('live-ai-agents.channels.set', { id: other.id, channelAccountIds: other.channelAccountIds.filter((c) => c !== mail.id) }), 'taking another agent off the email');
    }
  }
  ok(await admin().call('live-ai-agents.channels.set', { id: agent.id, channelAccountIds: [mail.id] }), 'putting the agent on the email');
}

async function bookVisitFor(m: Menu, start: string, contactId: string): Promise<string[]> {
  const services = [{ calendarId: m.clean.id, addOnIds: [m.fluoride] }, { calendarId: m.white.id, addOnIds: [] }, { calendarId: m.xray.id, addOnIds: [] }];
  const made = ok<BookingOut & { visit: BookingOut[] }>(await admin().call('calendars.bookings.create', { calendarId: m.clean.id, contactId, start, services }), `booking the visit at ${start}`);
  return [made.id, ...made.visit.map((b) => b.id)];
}

const codeSent = (from: number, to: string) =>
  untilFound(
    async () => {
      await h.engine?.settle();
      return mailsTo(from, to).map((m) => /Your code (\d{6})/.exec(m.subject)?.[1]).find((c) => c !== undefined) ?? null;
    },
    'the code emailed to Rosa',
    30_000,
  );

async function rowsWhen(ids: readonly string[], done: (rows: Row[]) => boolean): Promise<Row[]> {
  const end = Date.now() + 30_000;
  for (;;) {
    await h.engine?.settle();
    const now = await rowsOf(ids);
    if (done(now) || Date.now() > end) return now;
    await sleep(250);
  }
}

const toldModel = (mark: number) =>
  h.fakes.ai.calls
    .slice(mark)
    .filter((c) => c.kind !== 'embed')
    .map((c) => c.prompt)
    .join('\n');

const CODE_REFUSAL = 'only after the customer enters a one-time code';

describe("a Live AI agent changes a visit through its first booking only with the Contact's code", () => {
  it("through the showed cleaning, its cancel without the code is refused and changes nothing, and with the code cancels the whitening and x-ray alone; through a cancelled cleaning, its move and its cancel without the code are refused and change nothing, and with it the move takes the whitening to the time asked and the x-ray by as much, and the cancel cancels the whitening and x-ray", async () => {
    const m = await menuOf3();
    const email = address('rosa', 'delgado');
    const rosa = await contact(h, { firstName: 'Rosa', lastName: 'Delgado', email });
    const dayA = freshDay(3);
    const dayB = freshDay(4);
    const a = await bookVisitFor(m, utc(dayA, '10:00'), rosa);
    const b = await bookVisitFor(m, utc(dayB, '10:00'), rosa);
    const c = await bookVisitFor(m, utc(freshDay(5), '10:00'), rosa);
    ok(await admin().call('calendars.bookings.update', { id: a[0] ?? '', status: 'showed' }), "marking the first visit's cleaning showed");
    await cleaningCancelled(b);
    await cleaningCancelled(c);
    await agentOnEmail([m.clean.id, m.white.id, m.xray.id]);
    const replyTo = await emailThread(h, { id: rosa, email, phone: '' });
    const aBefore = await rowsOf(a);
    const bBefore = await rowsOf(b);
    const cBefore = await rowsOf(c);

    const cancelAsk = { id: a[0] ?? '' };
    let ai = h.fakes.ai.calls.length;
    let from = h.fakes.email.sent.length;
    h.fakes.ai.script([
      { tool: 'calendars.bookings.cancel', input: cancelAsk },
      { tool: 'live-ai-agents.verify.send-code', input: { action: { tool: 'calendars.bookings.cancel', input: cancelAsk }, channel: 'email' } },
      { text: 'I have sent a code to the email we have on file.' },
    ]);
    await emailIn(h, email, replyTo, 'Cancel the rest of my visit', 'Please cancel the rest of my visit.');
    const cancelCode = await codeSent(from, email);
    const cancelNoCode = { refused: toldModel(ai).includes(CODE_REFUSAL), unchanged: same(aBefore, await rowsOf(a)) };
    h.fakes.ai.script([{ tool: 'calendars.bookings.cancel', input: { ...cancelAsk, code: cancelCode } }, { text: 'The rest of your visit is cancelled.' }]);
    await emailIn(h, email, replyTo, 'Re: Cancel the rest of my visit', `The code is ${cancelCode}.`);
    const aAfter = await rowsWhen(a, (r) => r[1]?.status === 'cancelled');

    const moveAsk = { id: b[0] ?? '', start: utc(dayB, '12:00') };
    ai = h.fakes.ai.calls.length;
    from = h.fakes.email.sent.length;
    h.fakes.ai.script([
      { tool: 'calendars.bookings.reschedule', input: moveAsk },
      { tool: 'live-ai-agents.verify.send-code', input: { action: { tool: 'calendars.bookings.reschedule', input: moveAsk }, channel: 'email' } },
      { text: 'I have sent a code to the email we have on file.' },
    ]);
    await emailIn(h, email, replyTo, 'Move my other visit', 'Please move my other visit to noon.');
    const moveCode = await codeSent(from, email);
    const moveNoCode = { refused: toldModel(ai).includes(CODE_REFUSAL), unchanged: same(bBefore, await rowsOf(b)) };
    h.fakes.ai.script([{ tool: 'calendars.bookings.reschedule', input: { ...moveAsk, code: moveCode } }, { text: 'Your visit is moved.' }]);
    await emailIn(h, email, replyTo, 'Re: Move my other visit', `The code is ${moveCode}.`);
    const bAfter = await rowsWhen(b, (r) => r[1]?.start === Date.parse(moveAsk.start));

    const cancelCAsk = { id: c[0] ?? '' };
    ai = h.fakes.ai.calls.length;
    from = h.fakes.email.sent.length;
    h.fakes.ai.script([
      { tool: 'calendars.bookings.cancel', input: cancelCAsk },
      { tool: 'live-ai-agents.verify.send-code', input: { action: { tool: 'calendars.bookings.cancel', input: cancelCAsk }, channel: 'email' } },
      { text: 'I have sent a code to the email we have on file.' },
    ]);
    await emailIn(h, email, replyTo, 'Cancel my last visit', 'Please cancel my last visit too.');
    const cancelCCode = await codeSent(from, email);
    const cancelCNoCode = { refused: toldModel(ai).includes(CODE_REFUSAL), unchanged: same(cBefore, await rowsOf(c)) };
    h.fakes.ai.script([{ tool: 'calendars.bookings.cancel', input: { ...cancelCAsk, code: cancelCCode } }, { text: 'Your last visit is cancelled.' }]);
    await emailIn(h, email, replyTo, 'Re: Cancel my last visit', `The code is ${cancelCCode}.`);
    const cAfter = await rowsWhen(c, (r) => r[1]?.status === 'cancelled');

    expect({
      cancelNoCode,
      cancelled: { statuses: aAfter.map((r) => r.status), showedUnmoved: aAfter[0]?.start === aBefore[0]?.start },
      moveNoCode,
      moved: { statuses: bAfter.map((r) => r.status), shifts: shifts(bBefore, bAfter), whiteningAt: bAfter[1]?.start },
      cancelCNoCode,
      cancelledC: cAfter.map((r) => r.status),
    }).toEqual({
      cancelNoCode: { refused: true, unchanged: true },
      cancelled: { statuses: ['showed', 'cancelled', 'cancelled'], showedUnmoved: true },
      moveNoCode: { refused: true, unchanged: true },
      moved: { statuses: ['cancelled', 'booked', 'booked'], shifts: [0, 75, 75], whiteningAt: Date.parse(moveAsk.start) },
      cancelCNoCode: { refused: true, unchanged: true },
      cancelledC: ['cancelled', 'cancelled', 'cancelled'],
    });
  }, 360_000);
});
