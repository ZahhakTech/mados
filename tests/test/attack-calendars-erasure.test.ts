// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { OWNER, allDay, freshDay, instant, ok, rest, said, slotsOn, userId, visitor, type BookingOut } from './attack-calendars.ts';
import { fund } from './attack-email.ts';

let h: Harness;
const W = 'Admin of Harbor';
const ACME_ADMIN = 'Acme Admin';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  for (const sub of ['Acme', 'Birch']) ok(await admin(sub).call('calendars.schedules.set', { userId: userId(h, W), hours: allDay('UTC') }), `${W}'s hours in ${sub}`);
  ok(await admin('Acme').call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "Kim's hours");
  ok(await admin('Acme').call('calendars.schedules.set', { userId: userId(h, ACME_ADMIN), hours: allDay('UTC') }), "Acme's Admin's hours");
}, 10 * 60_000);
afterAll(async () => {
  if (h) console.log(`ERASURE ${JSON.stringify(tally)}`);
  await h?.close();
});

const LONG = 6 * 60_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LONDON = 'Europe/London';
const TAG = newId().slice(-5).toLowerCase();
const tally: Record<string, unknown> = {};

const admin = (sub = 'Acme'): Driver => rest(h, sub === 'Acme' ? ACME_ADMIN : `${sub} Admin`, sub);
const owner = (sub = 'Acme'): Driver => rest(h, OWNER, sub);
const at = (date: string, time: string) => instant(date, time, 'UTC');
const plus = (start: string, minutes: number) => new Date(Date.parse(start) + minutes * MIN).toISOString();
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);
const dayPlus = (day: string, n: number) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * DAY);
const code = (o: Outcome) => (o.ok ? 'ok' : o.error.code);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await sleep(300);
  }
}

async function until<T>(read: () => Promise<T>, wanted: (v: T) => boolean, ms = 30_000): Promise<T> {
  let seen = await read();
  for (let waited = 0; !wanted(seen) && waited < ms; waited += 250) {
    await sleep(250);
    seen = await read();
  }
  return seen;
}

const SOON = (() => {
  const start = Math.floor(Date.now() / DAY) * DAY + 21 * DAY;
  const toMonday = (8 - new Date(start).getUTCDay()) % 7;
  return start + toMonday * DAY + Math.floor(Math.random() * 6) * 7 * DAY;
})();
let soonWeeks = 0;
const soonDay = (weekday = 0) => dayOf(SOON + (++soonWeeks * 7 + weekday) * DAY);

let pastHours = 0;
const pastSlot = () => iso(Math.floor(h.clock.now() / DAY) * DAY - 10 * DAY + 2 * HOUR * pastHours++);

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
  ['Daniel', 'Park'],
  ['Amara', 'Osei'],
];
let met = 0;

interface Patient {
  id: string;
  name: string;
  email: string;
  phone: string;
}

async function patient(sub = 'Acme'): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const phone = `+1415555${String(1000 + n).slice(-4)}`;
  const made = ok<{ id: string }>(await owner(sub).call('contacts.create', { firstName, lastName, email, phone }), `adding ${firstName} ${lastName} in ${sub}`);
  return { id: made.id, name: `${firstName} ${lastName}`, email, phone };
}

interface Given {
  title: string;
  answers: { insurer: string; allergies: string };
  guests: { name: string; email: string }[];
  markers: string[];
}
let gave = 0;
function given(who: Patient): Given {
  const m = `${TAG}g${++gave}`;
  const first = who.name.split(' ')[0] ?? 'Rosa';
  const guest = { name: `Sam ${first}son ${m}`, email: `guest.${m}@baysidedental.example` };
  const out = { title: `${first} private consult ${m}`, answers: { insurer: `Delta Dental PPO ${m}`, allergies: `Penicillin ${m}` }, guests: [guest] };
  return { ...out, markers: [out.title, out.answers.insurer, out.answers.allergies, guest.name, guest.email] };
}

let named = 0;
async function chair(sub: string, name: string, who: string[] = ['Kim'], extra: Record<string, unknown> = {}): Promise<string> {
  const id = ok<{ id: string }>(
    await admin(sub).call('calendars.create', {
      name: `${name} ${TAG}${++named}`,
      timeZone: 'UTC',
      durationMinutes: 60,
      slotIntervalMinutes: 60,
      noticeMinutes: 0,
      windowDays: 1500,
      hours: allDay('UTC'),
      assignment: { mode: 'one', userIds: who.map((w) => userId(h, w)), bookerPicks: false },
      ...extra,
    }),
    `adding the Calendar ${name} in ${sub}`,
  ).id;
  ok(
    await admin(sub).call('calendars.pages.update', {
      calendarId: id,
      published: true,
      form: {
        fields: [
          { key: 'insurer', label: 'Your dental insurer', required: false },
          { key: 'allergies', label: 'Allergies we should know of', required: false },
        ],
        consent: null,
      },
    }),
    'the form',
  );
  return id;
}

const bookIn = (sub: string, calendarId: string, contactId: string, start: string, extra: Record<string, unknown> = {}) => admin(sub).call('calendars.bookings.create', { calendarId, contactId, start, ...extra });
async function booked(sub: string, calendarId: string, contactId: string, start: string, extra: Record<string, unknown> = {}): Promise<BookingOut> {
  return ok<BookingOut>(await bookIn(sub, calendarId, contactId, start, extra), `booking in ${sub} at ${start}`);
}
const bookedWith = (sub: string, calendarId: string, contactId: string, start: string, g: Given, extra: Record<string, unknown> = {}) =>
  booked(sub, calendarId, contactId, start, { title: g.title, answers: g.answers, guests: g.guests, ...extra });
const offered = async (sub: string, calendarId: string, start: string) => (await slotsOn(admin(sub), calendarId, start.slice(0, 10), start.slice(0, 10), { timeZone: 'UTC' })).some((s) => s.start === new Date(start).toISOString());

async function erase(contactId: string, sub = 'Acme'): Promise<Outcome> {
  const out = await owner(sub).call('contacts.erase', { id: contactId });
  await settle();
  return out;
}

async function completed(contactId: string, sub = 'Acme'): Promise<boolean> {
  const done = await until(
    async () => {
      const read = await owner(sub).call('contacts.erasures.get', { id: contactId });
      return read.ok && (read.data as { completedAt: string | null }).completedAt !== null;
    },
    (v) => v,
    20_000,
  );
  await h.engine?.settle();
  return done;
}

async function erased(contactId: string, sub = 'Acme'): Promise<void> {
  ok(await erase(contactId, sub), 'erasing');
  if (!(await completed(contactId, sub))) throw new Error(`the erasure of ${contactId} never completed`);
}

interface Stored {
  id: string;
  contact_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  series_end_at: Date | null;
  answers: Record<string, unknown>;
  guests: unknown[];
  title: string | null;
  erased_at: Date | null;
  payment: { status: string; paymentIds: string[] };
  reminders: { status: string; detail: string | null; text: string }[];
  recurrence: StoredRule | null;
  exceptions: { originalDate: string; state: string; start: string | number; status?: string }[];
  video_url: string | null;
  public_token: string | null;
  whole: string;
  version: number;
}

interface StoredRule {
  rule: string;
  startsOn: string;
  count?: number;
  until?: string;
  exceptDates?: string[];
}

const STORED = `SELECT b.id, b.contact_id, b.status, b.start_at, b.end_at, b.series_end_at, b.answers, b.guests, b.title, b.erased_at, b.payment, b.reminders,
         b.recurrence, b.exceptions, b.location->>'videoUrl' AS video_url, b.public_token, to_jsonb(b)::text AS whole, r.version::int AS version
    FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id`;

async function rowOf(id: string): Promise<Stored> {
  const found = (await h.pools.admin.query<Stored>(`${STORED} WHERE b.id = $1`, [id])).rows[0];
  if (!found) throw new Error(`no booking ${id}`);
  return found;
}
const rowsOfContact = async (contactId: string) => (await h.pools.admin.query<Stored>(`${STORED} WHERE b.contact_id = $1 ORDER BY b.id`, [contactId])).rows;

async function lineText(recordIds: readonly string[]): Promise<{ n: number; text: string }> {
  const { rows } = await h.pools.admin.query<{ t: string }>("SELECT coalesce(before::text, '') || ' ' || coalesce(after::text, '') AS t FROM activity_log_lines WHERE record_id = ANY($1::uuid[])", [[...recordIds]]);
  return { n: rows.length, text: rows.map((r) => r.t).join('\n') };
}
const holding = (text: string, markers: readonly string[]) => markers.filter((m) => text.includes(m));
const blanked = (row: Stored, markers: readonly string[]) => ({ answers: row.answers, guests: row.guests, title: row.title, holds: holding(row.whole, markers) });
const BLANK = { answers: {}, guests: [], title: null, holds: [] };

async function followLines(id: string): Promise<{ n: number; principals: string[] }> {
  const { rows } = await h.pools.admin.query<{ p: string }>(
    `SELECT e.principal_kind AS p FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.action = 'calendars.bookings.erased.follow' AND l.record_id = $1`,
    [id],
  );
  return { n: rows.length, principals: [...new Set(rows.map((r) => r.p))] };
}

const seq = async () => (await h.pools.admin.query<{ s: string }>('SELECT coalesce(max(seq), 0)::text AS s FROM outbox_events')).rows[0]?.s ?? '0';
async function eventsSince(mark: string, type: string, ids: readonly string[]): Promise<number[]> {
  const { rows } = await h.pools.admin.query<{ r: string }>('SELECT record_id::text AS r FROM outbox_events WHERE seq > $1::bigint AND event_type = $2 AND record_id::text = ANY($3::text[])', [mark, type, [...ids]]);
  return ids.map((id) => rows.filter((x) => x.r === id).length);
}

async function deadlocks(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()')).rows[0]?.n ?? 0);
}

const recipients = (m: EmailMessage) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase());
const mailsTo = (mark: number, address: string) => h.fakes.email.sent.slice(mark).filter((m) => recipients(m).includes(address.toLowerCase())).length;
const textsTo = (mark: number, phone: string) => h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone).length;

async function attentionAbout(kind: string, ids: readonly string[]): Promise<number[]> {
  const count = async () => {
    const out = ok<{ items: { kind: string; about: { kind: string; id: string } | null }[] }>(await admin().call('needs-attention.list', {}), "reading Acme's Needs attention");
    return ids.map((id) => out.items.filter((i) => i.kind === kind && i.about?.id === id).length);
  };
  for (let i = 0; i < 60; i++) {
    const now = await count();
    if (now.some((n) => n > 0)) {
      await sleep(1_500);
      return count();
    }
    await h.engine?.settle();
    await sleep(250);
  }
  return count();
}

async function refundsSince(mark: number, wait = 15): Promise<number> {
  for (let i = 0; i < wait * 4 && h.fakes.payments.refunds.length === mark; i++) {
    await h.engine?.settle();
    await sleep(250);
  }
  await h.engine?.settle();
  await sleep(1_500);
  return h.fakes.payments.refunds.length - mark;
}

describe('the erasure blanks every booking of hers, and no other Contact\'s', () => {
  it("no booking row or Activity log line of Rosa's holds her answers, guests or title (one to come, retitled and answered again; one past); Marcus's booking on the same Calendar keeps his", async () => {
    const cal = await chair('Acme', 'Bayside Dental implant consult');
    const rosa = await patient();
    const marcus = await patient();
    const [g1, g2, g3, gm] = [given(rosa), given(rosa), given(rosa), given(marcus)];
    const future = await bookedWith('Acme', cal, rosa.id, at(freshDay(1), '10:00'), g1);
    const past = await bookedWith('Acme', cal, rosa.id, pastSlot(), g3);
    ok(await admin().call('calendars.bookings.update', { id: future.id, title: g2.title, answers: g2.answers }), 'retitling and answering again');
    const his = await bookedWith('Acme', cal, marcus.id, at(freshDay(1), '12:00'), gm);
    await settle();
    const hers = [...g1.markers, ...g2.markers, ...g3.markers, rosa.email];
    const ids = [future.id, past.id];
    const before = { row: holding((await rowOf(future.id)).whole, g2.markers).length, lines: holding((await lineText(ids)).text, hers).length };
    const done = await erase(rosa.id);
    const complete = await completed(rosa.id);
    const lines = await lineText([rosa.id, ...ids]);
    const marcusRow = await rowOf(his.id);
    expect({
      erase: code(done),
      complete,
      guard: { rowHeld: before.row > 0, linesHeld: before.lines > 0 },
      future: blanked(await rowOf(future.id), hers),
      past: blanked(await rowOf(past.id), hers),
      lines: { some: lines.n > 0, holds: holding(lines.text, hers) },
      marcus: { row: holding(marcusRow.whole, gm.markers).length, lines: holding((await lineText([his.id])).text, gm.markers).length > 0 },
    }).toEqual({
      erase: 'ok',
      complete: true,
      guard: { rowHeld: true, linesHeld: true },
      future: BLANK,
      past: BLANK,
      lines: { some: true, holds: [] },
      marcus: { row: gm.markers.length, lines: true },
    });
  }, LONG);

  it('a Contact erased from the trash: her booking there is blanked and cancelled too', async () => {
    const cal = await chair('Acme', 'Bayside Dental crown review');
    const rosa = await patient();
    const g = given(rosa);
    const made = await bookedWith('Acme', cal, rosa.id, at(freshDay(2), '09:00'), g);
    ok(await owner().call('contacts.delete', { id: rosa.id }), 'moving Rosa to the trash');
    await settle();
    await erased(rosa.id);
    const row = await rowOf(made.id);
    expect({ ...blanked(row, g.markers), status: row.status }).toEqual({ ...BLANK, status: 'cancelled' });
  }, LONG);

  it("regression: her first name, written into her reminder's words when she booked, does not stay on the booking row after the erasure", async () => {
    const cal = await chair('Acme', 'Bayside Dental check-up');
    ok(
      await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'Hi {{contact.first_name}}, see you at Bayside Dental {{booking.start}}.' }], window: null }),
      'a reminder in her name',
    );
    const philippa = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Philippa', lastName: 'Wexcombe', email: `philippa.wexcombe.${TAG}@baysidedental.example` }), 'adding Philippa');
    const made = await booked('Acme', cal, philippa.id, at(freshDay(2), '13:00'));
    const guard = (await rowOf(made.id)).whole.includes('Philippa');
    await erased(philippa.id);
    const row = await rowOf(made.id);
    expect({ guard, holds: holding(row.whole, ['Philippa', 'Wexcombe', `philippa.wexcombe.${TAG}`]) }).toEqual({ guard: true, holds: [] });
  }, LONG);
});

let outsideReady: Promise<void> | null = null;
const outside = () =>
  (outsideReady ??= (async () => {
    const asked = ok<{ url: string; state: string }>(await admin().call('calendars.connections.approval', { provider: 'google', kind: 'calendar' }), "opening Google's approval screen");
    const approved = await h.fakes.calendarApis.google.approve(asked.url, userId(h, ACME_ADMIN));
    ok(await admin().call('calendars.connections.connect', { provider: 'google', kind: 'calendar', code: approved.code, state: approved.state }), 'connecting Google');
    const video = ok<{ url: string; state: string }>(await admin().call('calendars.connections.approval', { provider: 'fake-video', kind: 'video' }), "opening the video provider's approval screen");
    const videoCode = new URL(video.url).searchParams.get('code') ?? '';
    ok(await admin().call('calendars.connections.connect', { provider: 'fake-video', kind: 'video', code: videoCode, state: video.state }), 'connecting the video provider');
  })());
const eventsOf = (bookingId: string) => h.fakes.calendarApis.google.events.filter((e) => e.ourId === bookingId).length;
const meetingsOf = (bookingId: string) => h.fakes.video.meetings.filter((m) => m.bookingId === bookingId);

describe('a booking still to come is cancelled once, for good, telling nobody', () => {
  it('through the relay: cancelled once by the platform, its outside copy removed and its video meeting ended; no cancelled event and no mail or text to her, her guest or the front desk (a staff cancel of Marcus does tell); told the erasure again, nothing more', async () => {
    await outside();
    const frontDesk = `front.desk.${TAG}@baysidedental.example`;
    const cal = await chair('Acme', 'Bayside Dental video consult', [ACME_ADMIN], { locations: [{ kind: 'video', provider: 'fake-video' }] });
    ok(
      await admin().call('calendars.notifications.update', { calendarId: cal, confirmations: [{ channel: 'email', body: 'Your Bayside Dental video consult is booked for {{booking.start}}.' }], notifyEmails: [frontDesk] }),
      'the front desk hears of each booking',
    );
    const rosa = await patient();
    const marcus = await patient();
    const g = given(rosa);
    const day = freshDay(1);
    const made = await bookedWith('Acme', cal, rosa.id, at(day, '18:00'), g);
    const his = await booked('Acme', cal, marcus.id, at(day, '20:00'));
    const pushed = await until(() => Promise.resolve({ events: eventsOf(made.id), meetings: meetingsOf(made.id).length }), (v) => v.events === 1 && v.meetings === 1);
    const linked = (await rowOf(made.id)).video_url !== null;
    await settle();
    const controlMail = h.fakes.email.sent.length;
    ok(await admin().call('calendars.bookings.cancel', { id: his.id }), "cancelling Marcus's booking");
    await settle();
    const control = { marcus: mailsTo(controlMail, marcus.email), frontDesk: mailsTo(controlMail, frontDesk) };
    const mail = h.fakes.email.sent.length;
    const texts = h.fakes.sms.sent.length;
    const mark = await seq();
    const relayMark = await h.engine?.relay.mark();
    await erased(rosa.id);
    const gone = await until(() => Promise.resolve({ events: eventsOf(made.id), ended: meetingsOf(made.id).every((m) => m.ended === true) }), (v) => v.events === 0 && v.ended);
    const after = await rowOf(made.id);
    const once = { lines: await followLines(made.id), version: after.version };
    if (relayMark) await h.engine?.relay.rewind(relayMark);
    await settle();
    await sleep(3_000);
    const again = await rowOf(made.id);
    expect({
      control,
      pushed,
      linked,
      gone,
      status: after.status,
      videoUrl: after.video_url,
      meetings: meetingsOf(made.id).length,
      follow: once.lines,
      cancelledEvents: await eventsSince(mark, 'calendars.booking.cancelled', [made.id]),
      told: { rosa: mailsTo(mail, rosa.email), guest: mailsTo(mail, g.guests[0]?.email ?? ''), frontDesk: mailsTo(mail, frontDesk), texts: textsTo(texts, rosa.phone) },
      toldAgain: { lines: (await followLines(made.id)).n, version: again.version, events: eventsOf(made.id), meetings: meetingsOf(made.id).length },
    }).toEqual({
      control: { marcus: 1, frontDesk: 1 },
      pushed: { events: 1, meetings: 1 },
      linked: true,
      gone: { events: 0, ended: true },
      status: 'cancelled',
      videoUrl: null,
      meetings: 1,
      follow: { n: 1, principals: ['system'] },
      cancelledEvents: [0],
      told: { rosa: 0, guest: 0, frontDesk: 0, texts: 0 },
      toldAgain: { lines: 1, version: once.version, events: 0, meetings: 1 },
    });
  }, LONG);

  it("its time is free again: Birch is offered the hour Rosa's Acme booking held, and Acme's clash item naming her other booking clears", async () => {
    const acme = await chair('Acme', 'Bayside Dental sedation visit', [W]);
    const birch = await chair('Birch', 'Harbourside Smiles sedation visit', [W]);
    const day = soonDay(5);
    const clashAt = at(day, '19:00');
    const freeAt = at(day, '21:00');
    const rosa = await patient();
    await booked('Acme', acme, rosa.id, clashAt);
    await booked('Acme', acme, rosa.id, freeAt);
    ok(await owner().call('contacts.delete', { id: rosa.id }), 'moving Rosa to the trash');
    await settle();
    await booked('Birch', birch, (await patient('Birch')).id, clashAt);
    ok(await owner().call('contacts.restore', { id: rosa.id }), 'restoring Rosa');
    await settle();
    const elsewhere = async () => (await h.pools.admin.query<{ key: string }>(`SELECT data->>'key' AS key FROM platform_attention WHERE sub_account_id = $1 AND data->>'key' = 'bookings-clash-elsewhere'`, [h.world.subAccount('Acme').id])).rows.length;
    const raised = await until(elsewhere, (n) => n > 0);
    const heldBefore = !(await offered('Birch', birch, freeAt));
    await erased(rosa.id);
    const cleared = await until(elsewhere, (n) => n === 0);
    expect({ raised, heldBefore, cleared, freeInBirch: await offered('Birch', birch, freeAt) }).toEqual({ raised: 1, heldBefore: true, cleared: 0, freeInBirch: true });
  }, LONG);
});

const check = <T = void>(name: string, givenTo: Record<string, string> = {}) => attackCheck<T>('calendars-top-tier.ts', name, { h, expect: acceptanceExpect, given: givenTo });
interface PaidCal {
  calendarId: string;
  paymentAccountId: string;
}
const gbp = (pounds: number) => ({ amountMicros: pounds * 1_000_000, currency: 'GBP' });

async function pay(checkoutId: string, paymentAccountId: string): Promise<void> {
  const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
  const charged = h.fakes.payments.sent.length;
  ok(await visitor(h).call(tool, { id: checkoutId, card }), 'paying the checkout');
  const c = h.fakes.payments.sent[charged];
  if (!c) throw new Error('no charge captured');
  await check('deliver', { paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: c.id, amountMicros: c.amountMicros, currency: c.currency, checkoutId } }) });
}

const paidRow = (id: string) => until(() => rowOf(id), (r) => r.status === 'booked' && r.payment.status === 'paid', 20_000);

const bookedContact = async (id: string): Promise<string> => (await h.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM bookings WHERE id = $1', [id])).rows[0]?.contact_id ?? '';

async function paidBooking(cal: PaidCal, start: string, first: string, last: string): Promise<{ id: string; contactId: string }> {
  const held = ok<BookingOut & { checkout: { id: string } | null }>(
    await visitor(h).call('calendars.bookings.create', { calendarId: cal.calendarId, start, person: { firstName: first, lastName: last, email: `${first}.${last}.${TAG}${++gave}@baysidedental.example`.toLowerCase() } }),
    `${first} holds a paid booking`,
  );
  await pay(held.checkout?.id ?? '', cal.paymentAccountId);
  const row = await paidRow(held.id);
  if (row.payment.status !== 'paid') throw new Error(`the booking is ${row.status}, its payment ${row.payment.status}`);
  return { id: held.id, contactId: await bookedContact(held.id) };
}

describe('no money moves', () => {
  it('a paid booking to come: cancelled, nothing refunded, its payment still paid, and one refund-due item about it in Needs attention (a staff cancel of another paid booking does refund)', async () => {
    const cal = await check<PaidCal>('paid-calendar', { name: `Bayside Dental deep clean ${TAG}`, refundFullHoursBefore: '48' });
    const day = freshDay(2);
    const rosa = await paidBooking(cal, instant(day, '14:00', LONDON), 'Rosa', 'Delgado');
    const marcus = await paidBooking(cal, instant(day, '16:00', LONDON), 'Marcus', 'Bell');
    const controlMark = h.fakes.payments.refunds.length;
    ok(await admin().call('calendars.bookings.cancel', { id: marcus.id }), "cancelling Marcus's paid booking");
    const control = await refundsSince(controlMark);
    const mark = h.fakes.payments.refunds.length;
    const events = await seq();
    await erased(rosa.contactId);
    const refunded = await refundsSince(mark, 6);
    const row = await rowOf(rosa.id);
    expect({
      control,
      refunded,
      status: row.status,
      payment: row.payment.status,
      refundDue: await eventsSince(events, 'calendars.booking.refund-due', [rosa.id]),
      attention: await attentionAbout('refund-due', [rosa.id]),
    }).toEqual({ control: 1, refunded: 0, status: 'cancelled', payment: 'paid', refundDue: [1], attention: [1] });
  }, LONG);
});

function ruleGives(rule: StoredRule, date: string): boolean {
  const weeks = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${rule.startsOn}T00:00:00Z`)) / (7 * DAY));
  if (weeks < 0 || dayPlus(rule.startsOn, 7 * weeks) !== date) return false;
  const count = rule.count ?? (/COUNT=(\d+)/.exec(rule.rule)?.[1] === undefined ? undefined : Number(/COUNT=(\d+)/.exec(rule.rule)?.[1]));
  const untilPart = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(rule.rule);
  const untilDay = rule.until?.slice(0, 10) ?? (untilPart ? `${untilPart[1]}-${untilPart[2]}-${untilPart[3]}` : undefined);
  if (count !== undefined && weeks >= count) return false;
  if (untilDay !== undefined && date > untilDay) return false;
  return !(rule.exceptDates ?? []).includes(date);
}

function nowAs(row: Stored, date: string): string {
  if (!row.recurrence || !ruleGives(row.recurrence, date)) return 'gone';
  const entry = row.exceptions.find((e) => e.originalDate === date);
  if (entry?.state === 'cancelled') return 'cancelled';
  if (entry?.state === 'moved') return iso(typeof entry.start === 'number' ? entry.start : Date.parse(entry.start));
  return 'rule';
}

type Occ = { originalDate: string; state: string; start: string | null };
const occurrencesOf = async (id: string) => ok<BookingOut>(await admin().call('calendars.bookings.get', { id }), 'reading the series').occurrences ?? [];

async function seriesAfter(id: string, before: readonly Occ[], at: number) {
  const row = await rowOf(id);
  const begun = before.filter((o) => o.state !== 'cancelled' && o.start !== null && Date.parse(o.start) <= at);
  const coming = before.filter((o) => o.state !== 'cancelled' && o.start !== null && Date.parse(o.start) > at);
  return {
    status: row.status,
    begun: begun.map((o) => nowAs(row, o.originalDate)),
    coming: coming.map((o) => (['gone', 'cancelled'].includes(nowAs(row, o.originalDate)) ? 'cancelled' : `still on: ${nowAs(row, o.originalDate)}`)),
    want: { begun: begun.map((o) => (o.state === 'moved' ? iso(Date.parse(o.start ?? '')) : 'rule')), coming: coming.map(() => 'cancelled') },
  };
}

describe('bookings past stay, blanked', () => {
  it('a past booking stays booked at its time, untouched by the job; a weekly series begun three weeks ago keeps its occurrences begun and loses those to come', async () => {
    const cal = await chair('Acme', 'Bayside Dental hygiene visit');
    const rosa = await patient();
    const g = given(rosa);
    const past = await bookedWith('Acme', cal, rosa.id, pastSlot(), g);
    const day0 = dayOf(h.clock.now() - 21 * DAY);
    const series = await bookedWith('Acme', cal, rosa.id, at(day0, '11:00'), given(rosa), { recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day0, count: 8 } });
    const occurrences = await occurrencesOf(series.id);
    const pastBefore = await rowOf(past.id);
    await erased(rosa.id);
    const now = h.clock.now();
    const pastAfter = await rowOf(past.id);
    const s = await seriesAfter(series.id, occurrences, now);
    expect({
      past: { status: pastAfter.status, start: pastAfter.start_at.toISOString(), ...blanked(pastAfter, g.markers), follow: (await followLines(past.id)).n },
      series: { status: s.status, begun: s.begun, coming: s.coming, follow: (await followLines(series.id)).n },
    }).toEqual({
      past: { status: pastBefore.status, start: pastBefore.start_at.toISOString(), ...BLANK, follow: 0 },
      series: { status: 'booked', begun: s.want.begun, coming: s.want.coming, follow: 1 },
    });
  }, LONG);
});

describe("an erased Contact's booking changes no more", () => {
  it('cancel, move and update (status, title, answers) on her past booking and on her cancelled one answer not_found and change nothing', async () => {
    const cal = await chair('Acme', 'Bayside Dental root canal');
    const rosa = await patient();
    const future = await bookedWith('Acme', cal, rosa.id, at(freshDay(3), '10:00'), given(rosa));
    const past = await bookedWith('Acme', cal, rosa.id, pastSlot(), given(rosa));
    await erased(rosa.id);
    const answers: Record<string, string> = {};
    const unchanged: Record<string, boolean> = {};
    for (const [which, id] of [
      ['future', future.id],
      ['past', past.id],
    ] as const) {
      const was = await rowOf(id);
      const tries: [string, string, Record<string, unknown>][] = [
        ['cancel', 'calendars.bookings.cancel', { id }],
        ['move', 'calendars.bookings.reschedule', { id, start: at(freshDay(3), '14:00') }],
        ['confirm', 'calendars.bookings.update', { id, status: 'confirmed' }],
        ['showed', 'calendars.bookings.update', { id, status: 'showed' }],
        ['title', 'calendars.bookings.update', { id, title: 'Rosa Delgado, recovered' }],
        ['answers', 'calendars.bookings.update', { id, answers: { insurer: 'Recovered insurer' } }],
      ];
      for (const [name, tool, input] of tries) answers[`${which} ${name}`] = code(await admin().call(tool, input));
      await settle();
      const now = await rowOf(id);
      unchanged[which] = now.whole === was.whole && now.version === was.version;
    }
    expect({ answers, unchanged }).toEqual({ answers: Object.fromEntries(Object.keys(answers).map((k) => [k, 'not_found'])), unchanged: { future: true, past: true } });
  }, LONG);

  it('her self-service link opens nothing and changes nothing, and an undo of a move made before the erasure is refused and puts nothing back', async () => {
    const cal = await chair('Acme', 'Bayside Dental filling');
    const rosa = await patient();
    const made = await bookedWith('Acme', cal, rosa.id, at(freshDay(3), '16:00'), given(rosa));
    const moved = await admin().call('calendars.bookings.reschedule', { id: made.id, start: at(freshDay(3), '17:00') });
    const entryId = moved.ok ? moved.operation?.entryId : undefined;
    if (!entryId) throw new Error(`the move answered no entry: ${said(moved)}`);
    const token = (await rowOf(made.id)).public_token ?? '';
    await erased(rosa.id);
    const was = await rowOf(made.id);
    const link = visitor(h);
    const tries = {
      manage: code(await link.call('calendars.bookings.manage-get', { id: made.id, token })),
      details: code(await link.call('calendars.bookings.details-get', { id: made.id, token })),
      cancel: code(await link.call('calendars.bookings.cancel', { id: made.id, token })),
      move: code(await link.call('calendars.bookings.reschedule', { id: made.id, token, start: at(freshDay(3), '18:00') })),
      undo: code(await owner().call('activity-log.undo', { entryId })),
    };
    await settle();
    const now = await rowOf(made.id);
    tally['refusals of an erased booking: link and undo'] = tries;
    expect({ tokenKept: token.length > 0, opened: Object.entries(tries).filter(([, c]) => c === 'ok').map(([k]) => k), unchanged: now.whole === was.whole && now.version === was.version }, JSON.stringify(tries)).toEqual({
      tokenKept: true,
      opened: [],
      unchanged: true,
    });
  }, LONG);

  it('calendars.bookings.get answers her past booking and her cancelled one blanked: none of her answers, guests, title, name, email or reminder words', async () => {
    const cal = await chair('Acme', 'Bayside Dental extraction');
    ok(
      await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'Hi {{contact.first_name}}, your Bayside Dental visit is {{booking.start}}.' }], window: null }),
      'a reminder in her name',
    );
    const rosa = await patient();
    const [g1, g2] = [given(rosa), given(rosa)];
    const future = await bookedWith('Acme', cal, rosa.id, at(freshDay(3), '20:00'), g1);
    const past = await bookedWith('Acme', cal, rosa.id, pastSlot(), g2);
    const [first = '', last = ''] = rosa.name.split(' ');
    const hers = [...g1.markers, ...g2.markers, first, last, rosa.email, rosa.phone];
    const guard = holding(JSON.stringify(ok(await admin().call('calendars.bookings.get', { id: future.id }), 'reading her booking before')), hers).length > 0;
    await erased(rosa.id);
    const read = async (id: string) => {
      const got = await admin().call('calendars.bookings.get', { id });
      return { code: code(got), holds: got.ok ? holding(JSON.stringify(got.data), hers) : [] };
    };
    expect({ guard, future: await read(future.id), past: await read(past.id) }).toEqual({ guard: true, future: { code: 'ok', holds: [] }, past: { code: 'ok', holds: [] } });
  }, LONG);
});

async function lockWaits(): Promise<number> {
  return Number(
    (await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`)).rows[0]?.n ?? 0,
  );
}
async function advisoryWaits(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`)).rows[0]?.n ?? 0);
}

async function waitedOn(call: Promise<Outcome>, seen: () => Promise<number>): Promise<boolean> {
  const answered = { yet: false };
  const done = () => {
    answered.yet = true;
  };
  void call.then(done, done);
  const end = Date.now() + 20_000;
  while (!answered.yet && Date.now() < end) {
    if ((await seen()) > 0) return !answered.yet;
    await sleep(20);
  }
  return false;
}

async function parked(table: string, match: Record<string, unknown>, first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<{ first: Outcome; second: Outcome; waited: boolean }> {
  const held = await holdWrite(h, table, match);
  let one: Promise<Outcome> | undefined;
  let two: Promise<Outcome> | undefined;
  let waited: boolean;
  try {
    one = first();
    await held.reached('the first call');
    two = second();
    waited = await waitedOn(two, lockWaits);
  } finally {
    await held.release();
  }
  if (one === undefined || two === undefined) throw new Error('a parked call was not sent');
  return { first: await one, second: await two, waited };
}

async function holdKeys(keys: readonly string[]): Promise<{ release(): Promise<void> }> {
  const client = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-keys' });
  client.on('error', () => undefined);
  await client.connect();
  for (const key of [...keys].sort()) await client.query(`SELECT pg_advisory_lock(hashtextextended('calendars:' || $1, 0))`, [key]);
  let open = true;
  return {
    async release() {
      if (!open) return;
      open = false;
      await client.query('SELECT pg_advisory_unlock_all()');
      await client.end();
    },
  };
}

const OFFSETS: readonly [number, number][] = [
  [0, 0],
  [0, 4],
  [4, 0],
  [0, 12],
  [12, 0],
  [0, 30],
];
const later = (ms: number, call: () => Promise<Outcome>) => (async () => (ms > 0 ? (await sleep(ms), call()) : call()))();
const eraseCall = (who: Patient) => () => owner().call('contacts.erase', { id: who.id });

async function leftFor(who: Patient, markers: readonly string[]) {
  await settle();
  const done = await completed(who.id);
  const rows = await rowsOfContact(who.id);
  const lines = await lineText(rows.map((r) => r.id));
  return {
    complete: done,
    live: rows.filter((r) => r.status !== 'cancelled').map((r) => r.id),
    unblanked: rows.filter((r) => Object.keys(r.answers).length > 0 || r.guests.length > 0 || r.title !== null || r.reminders.some((m) => m.text !== '') || holding(r.whole, markers).length > 0).map((r) => r.id),
    lines: holding(lines.text, markers),
  };
}
const CLEAN = { complete: true, live: [], unblanked: [], lines: [] };

describe('the erasure racing a booking made or moved for her', () => {
  let before = 0;
  beforeAll(async () => {
    before = await deadlocks();
  });

  it('fired at once (create): the booking is refused as not found, or made and then blanked and cancelled; never live or unblanked', async () => {
    const cal = await chair('Acme', 'Bayside Dental scale and polish');
    const seen: string[] = [];
    for (let round = 0; round < OFFSETS.length; round++) {
      const who = await patient();
      const g = given(who);
      const [a, b] = OFFSETS[round] ?? [0, 0];
      const [erasedNow, made] = await Promise.all([later(a, eraseCall(who)), later(b, () => bookIn('Acme', cal, who.id, at(freshDay(2), '12:00'), { title: g.title, answers: g.answers, guests: g.guests }))]);
      seen.push(`${code(erasedNow)}/${code(made)}`);
      expect({ round, erase: code(erasedNow), made: ['ok', 'not_found'].includes(code(made)) ? 'ok-or-not-found' : said(made), ...(await leftFor(who, g.markers)) }).toEqual({ round, erase: 'ok', made: 'ok-or-not-found', ...CLEAN });
    }
    tally['erase against a create, fired at once'] = seen;
  }, LONG);

  it('fired at once (move): the booking ends blanked and cancelled whichever lands first, and no line keeps what she gave (rounds that left it unblanked are counted)', async () => {
    const cal = await chair('Acme', 'Bayside Dental crown prep');
    const seen: string[] = [];
    let unblanked = 0;
    for (let round = 0; round < OFFSETS.length; round++) {
      const who = await patient();
      const g = given(who);
      const made = await bookedWith('Acme', cal, who.id, at(freshDay(2), '15:00'), g);
      await settle();
      const [a, b] = OFFSETS[round] ?? [0, 0];
      const [erasedNow, moved] = await Promise.all([later(a, eraseCall(who)), later(b, () => admin().call('calendars.bookings.reschedule', { id: made.id, start: plus(made.start, 120) }))]);
      const left = await leftFor(who, g.markers);
      if (left.unblanked.length > 0) unblanked++;
      seen.push(`${code(erasedNow)}/${code(moved)}${left.unblanked.length > 0 ? ' unblanked' : ''}`);
      expect({ round, erase: code(erasedNow), moved: ['ok', 'not_found'].includes(code(moved)) ? 'ok-or-not-found' : said(moved), ...left }).toEqual({ round, erase: 'ok', moved: 'ok-or-not-found', ...CLEAN });
    }
    tally['erase against a move, fired at once'] = { seen, unblanked };
  }, LONG);

  it('parked (create under way): a booking being made holds Rosa, so her erasure waits for it and then blanks it, and the job cancels it', async () => {
    const cal = await chair('Acme', 'Bayside Dental wisdom tooth review');
    const rosa = await patient();
    const g = given(rosa);
    const raced = await parked('bookings', { contact_id: rosa.id }, () => bookIn('Acme', cal, rosa.id, at(freshDay(2), '17:00'), { title: g.title, answers: g.answers, guests: g.guests }), eraseCall(rosa));
    expect({ waited: raced.waited, made: code(raced.first), erase: code(raced.second), ...(await leftFor(rosa, g.markers)) }).toEqual({ waited: true, made: 'ok', erase: 'ok', ...CLEAN });
  }, LONG);

  it('parked (erasure under way): a booking asked for Rosa while she is being erased waits and is refused as not found', async () => {
    const cal = await chair('Acme', 'Bayside Dental bridge fitting');
    const rosa = await patient();
    const g = given(rosa);
    const raced = await parked('contact_erasures', { contact_id: rosa.id }, eraseCall(rosa), () => bookIn('Acme', cal, rosa.id, at(freshDay(2), '19:00'), { title: g.title, answers: g.answers, guests: g.guests }));
    expect({ waited: raced.waited, erase: code(raced.first), made: code(raced.second), ...(await leftFor(rosa, g.markers)) }).toEqual({ waited: true, erase: 'ok', made: 'not_found', ...CLEAN });
  }, LONG);

  it("regression: a move that read and checked Rosa's booking before her erasure, waiting for its Calendar's keys meanwhile, is refused at its save as not found and writes nothing of hers back", async () => {
    const cal = await chair('Acme', 'Bayside Dental veneer consult');
    const rosa = await patient();
    const g = given(rosa);
    const made = await bookedWith('Acme', cal, rosa.id, at(freshDay(2), '08:00'), g);
    await settle();
    const keys = await holdKeys([cal]);
    let moved: Promise<Outcome> | undefined;
    let erasedFirst: boolean;
    let waited: boolean;
    let erasure: Outcome | undefined;
    try {
      moved = admin().call('calendars.bookings.reschedule', { id: made.id, start: plus(made.start, 120) });
      waited = await waitedOn(moved, advisoryWaits);
      const call = owner().call('contacts.erase', { id: rosa.id });
      erasure = await Promise.race([call, sleep(20_000).then(() => undefined)]);
      erasedFirst = erasure !== undefined;
      if (erasure === undefined) {
        await keys.release();
        erasure = await call;
      }
    } finally {
      await keys.release();
    }
    const move = moved === undefined ? undefined : await moved;
    tally['parked move, erased meanwhile'] = { waited, erasedFirst, move: move ? code(move) : 'not sent' };
    expect({ waited, erasedFirst, erase: erasure ? code(erasure) : 'none', move: move ? code(move) : 'none', ...(await leftFor(rosa, g.markers)) }, move ? said(move) : '').toEqual({
      waited: true,
      erasedFirst: true,
      erase: 'ok',
      move: 'not_found',
      ...CLEAN,
    });
  }, LONG);

  it("regression: a move sent while the erasure is blanking Rosa's booking waits on the row and is then refused as not found, writing nothing of hers back", async () => {
    const cal = await chair('Acme', 'Bayside Dental implant review');
    const rosa = await patient();
    const g = given(rosa);
    const made = await bookedWith('Acme', cal, rosa.id, at(freshDay(2), '06:00'), g);
    await settle();
    const raced = await parked('bookings', { id: made.id, title: null }, eraseCall(rosa), () => admin().call('calendars.bookings.reschedule', { id: made.id, start: plus(made.start, 120) }));
    tally['erasure parked at the booking, moved meanwhile'] = { waited: raced.waited, move: code(raced.second) };
    expect({ waited: raced.waited, erase: code(raced.first), move: code(raced.second), ...(await leftFor(rosa, g.markers)) }, said(raced.second)).toEqual({ waited: true, erase: 'ok', move: 'not_found', ...CLEAN });
  }, LONG);

  const UNDONE = ['ok', 'invalid_input', 'not_found'];
  async function retitled(name: string, start: string) {
    const cal = await chair('Acme', name);
    ok(await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 1440, channel: 'email', body: 'Hi {{contact.first_name}}, your Bayside Dental recall is {{booking.start}}.' }], window: null }), 'a reminder in her name');
    const rosa = await patient();
    const [g1, g2] = [given(rosa), given(rosa)];
    const made = await bookedWith('Acme', cal, rosa.id, start, g1);
    const changed = await admin().call('calendars.bookings.update', { id: made.id, title: g2.title, answers: g2.answers });
    const entryId = changed.ok ? changed.operation?.entryId : undefined;
    if (!entryId) throw new Error(`the change answered no entry: ${said(changed)}`);
    await settle();
    return { rosa, made, entryId, first: g1, markers: [...g1.markers, ...g2.markers] };
  }
  const undoCall = (entryId: string) => () => owner().call('activity-log.undo', { entryId });

  it('fired at once (undo): an undo of her booking\'s retitling racing her erasure leaves the booking blanked whichever lands first, and no line keeps what she gave', async () => {
    const seen: string[] = [];
    for (let round = 0; round < OFFSETS.length; round++) {
      const r = await retitled(`Bayside Dental recall ${round}`, at(freshDay(2), '13:00'));
      const [a, b] = OFFSETS[round] ?? [0, 0];
      const [erasedNow, undone] = await Promise.all([later(a, eraseCall(r.rosa)), later(b, undoCall(r.entryId))]);
      seen.push(`${code(erasedNow)}/${code(undone)}`);
      expect({ round, erase: code(erasedNow), undo: UNDONE.includes(code(undone)) ? 'ok-or-refused' : said(undone), ...(await leftFor(r.rosa, r.markers)) }).toEqual({ round, erase: 'ok', undo: 'ok-or-refused', ...CLEAN });
    }
    tally['erase against an undo, fired at once'] = seen;
  }, LONG);

  it('parked (erasure under way at her booking): an undo sent while the erasure blanks the booking waits on the row, is refused, and puts nothing of hers back', async () => {
    const r = await retitled('Bayside Dental recall parked', at(freshDay(2), '18:00'));
    const raced = await parked('bookings', { id: r.made.id, title: null }, eraseCall(r.rosa), undoCall(r.entryId));
    tally['erasure parked at the booking, undone meanwhile'] = { waited: raced.waited, undo: code(raced.second) };
    expect({ waited: raced.waited, erase: code(raced.first), undo: raced.second.ok ? 'ok' : 'refused', ...(await leftFor(r.rosa, r.markers)) }, said(raced.second)).toEqual({ waited: true, erase: 'ok', undo: 'refused', ...CLEAN });
  }, LONG);

  it('parked (undo under way at her booking): an erasure sent while an undo writes the booking back waits for it, then blanks what the undo put back', async () => {
    const r = await retitled('Bayside Dental recall undone', at(freshDay(2), '20:00'));
    const raced = await parked('bookings', { id: r.made.id, title: r.first.title }, undoCall(r.entryId), eraseCall(r.rosa));
    tally['undo parked at the booking, erased meanwhile'] = { waited: raced.waited, undo: code(raced.first) };
    expect({ waited: raced.waited, undo: code(raced.first), erase: code(raced.second), ...(await leftFor(r.rosa, r.markers)) }, said(raced.first)).toEqual({ waited: true, undo: 'ok', erase: 'ok', ...CLEAN });
  }, LONG);

  it('no deadlock was broken in these races (read after the database settles)', async () => {
    await sleep(12_000);
    expect(await deadlocks()).toBe(before);
  }, LONG);
});

async function menuOf2(): Promise<{ clean: string; white: string }> {
  const clean = await chair('Acme', 'Bayside Dental cleaning', ['Kim'], { durationMinutes: 30, slotIntervalMinutes: 15 });
  const white = await chair('Acme', 'Bayside Dental whitening', [W], { durationMinutes: 30, slotIntervalMinutes: 15 });
  const usd = (n: number) => ({ amountMicros: n * 1_000_000, currency: 'USD' });
  ok(await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: clean, price: usd(80), addOns: [] }, { calendarId: white, price: usd(120), addOns: [] }] }] }), 'setting the menu');
  return { clean, white };
}

describe('a service-menu visit follows whole', () => {
  it('a visit staff booked for Rosa: every booking of it blanked and cancelled, and nobody told', async () => {
    const m = await menuOf2();
    const rosa = await patient();
    const g = given(rosa);
    const visit = ok<BookingOut & { visit: BookingOut[] }>(
      await bookIn('Acme', m.clean, rosa.id, at(freshDay(4), '10:00'), { title: g.title, answers: g.answers, services: [{ calendarId: m.clean, addOnIds: [] }, { calendarId: m.white, addOnIds: [] }] }),
      'booking the visit',
    );
    const ids = [visit.id, ...visit.visit.map((b) => b.id)];
    await settle();
    const mail = h.fakes.email.sent.length;
    const mark = await seq();
    await erased(rosa.id);
    const rows = await Promise.all(ids.map(rowOf));
    expect({
      bookings: ids.length,
      statuses: rows.map((r) => r.status),
      blanked: rows.map((r) => blanked(r, g.markers)),
      follow: await Promise.all(ids.map(async (id) => (await followLines(id)).n)),
      cancelledEvents: await eventsSince(mark, 'calendars.booking.cancelled', ids),
      mails: mailsTo(mail, rosa.email),
    }).toEqual({ bookings: 2, statuses: ['cancelled', 'cancelled'], blanked: [BLANK, BLANK], follow: [1, 1], cancelledEvents: [0, 0], mails: 0 });
  }, LONG);

  it('regression: a paid visit erased raises one refund-due item for its one payment, on its first booking, and refunds nothing', async () => {
    const one = await check<PaidCal>('paid-calendar', { name: `Bayside Dental deep clean visit ${TAG}`, refundFullHoursBefore: '48' });
    const two = await check<PaidCal>('paid-calendar', { name: `Bayside Dental polish visit ${TAG}`, refundFullHoursBefore: '48' });
    ok(await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: one.calendarId, price: gbp(60), addOns: [] }, { calendarId: two.calendarId, price: gbp(40), addOns: [] }] }] }), 'setting the paid menu');
    const held = ok<BookingOut & { visit: BookingOut[]; checkout: { id: string } | null }>(
      await visitor(h).call('calendars.bookings.create', {
        calendarId: one.calendarId,
        start: instant(freshDay(5), '14:00', LONDON),
        person: { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.delgado.${TAG}visit@baysidedental.example` },
        services: [{ calendarId: one.calendarId, addOnIds: [] }, { calendarId: two.calendarId, addOnIds: [] }],
      }),
      'Rosa holds the paid visit',
    );
    await pay(held.checkout?.id ?? '', one.paymentAccountId);
    const ids = [held.id, ...held.visit.map((b) => b.id)];
    for (const id of ids) await paidRow(id);
    const mark = h.fakes.payments.refunds.length;
    const events = await seq();
    await erased(await bookedContact(held.id));
    const refunded = await refundsSince(mark, 6);
    const rows = await Promise.all(ids.map(rowOf));
    expect({
      statuses: rows.map((r) => r.status),
      payments: rows.map((r) => r.payment.status),
      refunded,
      refundDue: await eventsSince(events, 'calendars.booking.refund-due', ids),
      attention: await attentionAbout('refund-due', ids),
    }).toEqual({ statuses: ['cancelled', 'cancelled'], payments: ['paid', 'paid'], refunded: 0, refundDue: [1, 0], attention: [1, 0] });
  }, LONG);

  it('a held visit, and a held visit whose hold has run out: each erased has both its bookings cancelled and its one checkout closed once, so nothing more can be paid for it', async () => {
    const live = await heldVisit(await heldMenu('3600'), freshDay(5), 'Hannah', 'Okafor');
    const lapsed = await heldVisit(await heldMenu('2'), freshDay(5), 'Daniel', 'Park');
    await sleep(3_000);
    const ranOut = (await h.pools.admin.query<{ out: boolean }>('SELECT bool_and(hold_expires_at < now()) AS out FROM bookings WHERE id = ANY ($1::uuid[])', [lapsed.ids])).rows[0]?.out ?? false;
    const before = { live: await checkoutOf(live.checkoutId), lapsed: await checkoutOf(lapsed.checkoutId), lapsedHeld: (await Promise.all(lapsed.ids.map(rowOf))).map((r) => r.status) };
    const charges = h.fakes.payments.sent.length;
    await erased(live.contactId);
    await erased(lapsed.contactId);
    const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
    const after = async (v: HeldVisit, was: { status: string; version: number }) => {
      const now = await checkoutOf(v.checkoutId);
      const paid = await visitor(h).call(tool, { id: v.checkoutId, card });
      return { statuses: (await Promise.all(v.ids.map(rowOf))).map((r) => r.status), checkout: now.status, written: now.version > was.version, closeLines: await closeLines(v.checkoutId), jobs: await followEntries(v.ids), payable: paid.ok };
    };
    const want = { statuses: ['cancelled', 'cancelled'], checkout: 'closed', written: true, closeLines: 1, jobs: 1, payable: false };
    expect({ ranOut, before: { live: before.live.status, lapsed: before.lapsed.status, lapsedHeld: before.lapsedHeld }, live: await after(live, before.live), lapsed: await after(lapsed, before.lapsed), charged: h.fakes.payments.sent.length - charges }).toEqual({
      ranOut: true,
      before: { live: 'open', lapsed: 'open', lapsedHeld: ['held', 'held'] },
      live: want,
      lapsed: want,
      charged: 0,
    });
  }, LONG);

  it('a payment on its way at the provider when her held visit is erased: the visit is cancelled, the payment settles and books nothing, and exactly one refund-due item is raised for it; no refund is made, and the word told again raises no second', async () => {
    const menu = await heldMenu('3600');
    const v = await heldVisit(menu, freshDay(5), 'Amara', 'Osei');
    const { tool, card } = await check<{ tool: string; card: unknown }>('checkout-call');
    const charges = h.fakes.payments.sent.length;
    const refunds = h.fakes.payments.refunds.length;
    h.fakes.payments.unknownNext();
    const paying = await visitor(h).call(tool, { id: v.checkoutId, card });
    const events = await seq();
    await erased(v.contactId);
    const cancelled = (await Promise.all(v.ids.map(rowOf))).map((r) => r.status);
    h.fakes.payments.settleUnknown();
    const settled = async () => (await h.pools.admin.query<{ status: string; provider_payment_id: string | null; provider_key: string | null; amount: string; currency: string }>('SELECT status, provider_payment_id, provider_key, amount_micros::text AS amount, currency FROM payments.payments WHERE checkout_id = $1', [v.checkoutId])).rows[0];
    const payment = await until(
      async () => {
        await admin().call('calendars.bookings.get', { id: v.ids[0] ?? '' });
        await settle();
        return settled();
      },
      (p) => p?.status === 'succeeded',
    );
    const items = await attentionAbout('refund-due', v.ids);
    if (payment) await check('deliver', { paymentAccountId: menu.one.paymentAccountId, event: JSON.stringify({ type: 'payment.succeeded', data: { paymentId: payment.provider_payment_id, idempotencyKey: payment.provider_key, amountMicros: Number(payment.amount), currency: payment.currency } }) });
    await settle();
    await sleep(1_500);
    const again = await attentionAbout('refund-due', v.ids);
    expect({
      paying: code(paying),
      cancelled,
      payment: payment?.status ?? 'none',
      statuses: (await Promise.all(v.ids.map(rowOf))).map((r) => r.status),
      items: items.reduce((n, x) => n + x, 0),
      refundDue: (await eventsSince(events, 'calendars.booking.refund-due', v.ids)).reduce((n, x) => n + x, 0),
      again: again.reduce((n, x) => n + x, 0),
      provider: { charges: h.fakes.payments.sent.length - charges, refunds: h.fakes.payments.refunds.length - refunds },
    }, said(paying)).toEqual({
      paying: 'ok',
      cancelled: ['cancelled', 'cancelled'],
      payment: 'succeeded',
      statuses: ['cancelled', 'cancelled'],
      items: 1,
      refundDue: 1,
      again: 1,
      provider: { charges: 1, refunds: 0 },
    });
  }, LONG);
});

interface HeldVisit {
  ids: string[];
  checkoutId: string;
  contactId: string;
}

async function heldMenu(holdSeconds: string): Promise<{ one: PaidCal; two: PaidCal }> {
  const one = await check<PaidCal>('paid-calendar', { name: `Bayside Dental deep clean held ${holdSeconds} ${TAG}`, holdSeconds, refundFullHoursBefore: '48' });
  const two = await check<PaidCal>('paid-calendar', { name: `Bayside Dental polish held ${holdSeconds} ${TAG}`, holdSeconds, refundFullHoursBefore: '48' });
  ok(await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: one.calendarId, price: gbp(60), addOns: [] }, { calendarId: two.calendarId, price: gbp(40), addOns: [] }] }] }), 'setting the paid menu');
  return { one, two };
}

async function heldVisit(menu: { one: PaidCal; two: PaidCal }, day: string, first: string, last: string): Promise<HeldVisit> {
  const held = ok<BookingOut & { visit: BookingOut[]; checkout: { id: string } | null }>(
    await visitor(h).call('calendars.bookings.create', {
      calendarId: menu.one.calendarId,
      start: instant(day, '14:00', LONDON),
      person: { firstName: first, lastName: last, email: `${first}.${last}.${TAG}${++gave}@baysidedental.example`.toLowerCase() },
      services: [{ calendarId: menu.one.calendarId, addOnIds: [] }, { calendarId: menu.two.calendarId, addOnIds: [] }],
    }),
    `${first} holds a visit`,
  );
  if (held.status !== 'held' || held.checkout === null) throw new Error(`the visit is ${held.status}, its checkout ${JSON.stringify(held.checkout)}`);
  return { ids: [held.id, ...held.visit.map((b) => b.id)], checkoutId: held.checkout.id, contactId: await bookedContact(held.id) };
}

async function checkoutOf(id: string): Promise<{ status: string; version: number }> {
  const row = (await h.pools.admin.query<{ status: string; version: string }>('SELECT status, version::text FROM payments.checkouts WHERE id = $1', [id])).rows[0];
  return { status: row?.status ?? 'missing', version: Number(row?.version ?? 0) };
}

async function followEntries(ids: readonly string[]): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `SELECT count(DISTINCT e.id)::int AS n FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE e.action = 'calendars.bookings.erased.follow' AND l.record_id = ANY ($1::uuid[])`,
    [[...ids]],
  );
  return rows[0]?.n ?? 0;
}

async function closeLines(checkoutId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE e.action = 'calendars.bookings.erased.follow' AND l.record_id = $1`,
    [checkoutId],
  );
  return rows[0]?.n ?? 0;
}

describe('her reminders never send', () => {
  it("her reminder is removed at the erasure and is not sent once its time passes; Marcus's on the same Calendar goes (the control)", async () => {
    const cal = await chair('Acme', 'Bayside Dental reminder visit', [W]);
    const marker = `Bayside Dental reminder ${TAG}`;
    ok(await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 60, channel: 'email', body: `${marker} for {{booking.start}}` }], window: null }), 'setting a reminder');
    const base = Math.ceil(h.clock.now() / HOUR) * HOUR;
    const rosa = await patient();
    const marcus = await patient();
    const hers = await booked('Acme', cal, rosa.id, iso(base + 3 * HOUR));
    await booked('Acme', cal, marcus.id, iso(base + 4 * HOUR));
    await settle();
    const statuses = async () => (await rowOf(hers.id)).reminders.map((r) => r.status);
    const queued = await statuses();
    await erased(rosa.id);
    const atErasure = await statuses();
    const withMarker = () => h.fakes.email.sent.filter((m) => `${m.subject}\n${m.text ?? ''}\n${m.html ?? ''}`.includes(marker));
    const sentBefore = withMarker().length;
    await h.clock.advance(base + 3.5 * HOUR - h.clock.now());
    await settle();
    await h.clock.advance(MIN);
    await settle();
    const sent = withMarker().slice(sentBefore);
    expect({ queued, atErasure, later: await statuses(), toMarcus: sent.filter((m) => recipients(m).includes(marcus.email)).length, toAnyoneElse: sent.filter((m) => !recipients(m).includes(marcus.email)).length }).toEqual({
      queued: ['queued'],
      atErasure: ['removed'],
      later: ['removed'],
      toMarcus: 1,
      toAnyoneElse: 0,
    });
  }, LONG);

  it("regression: a reminder going out to Rosa as she is erased writes nothing of hers back on the booking (her reminder's words stay blanked), and nothing is sent to her once the erasure stands", async () => {
    const name = `Bayside Dental reminder race ${TAG}`;
    const cal = await chair('Acme', name, [W]);
    ok(await admin().call('calendars.reminders.set', { calendarId: cal, reminders: [{ minutesBefore: 60, channel: 'email', body: 'Hi {{contact.first_name}}, see you at Bayside Dental {{booking.start}}.' }], window: null }), 'a reminder in her name');
    const base = Math.ceil(h.clock.now() / HOUR) * HOUR;
    const rosa = await patient();
    const first = rosa.name.split(' ')[0] ?? '';
    const made = await booked('Acme', cal, rosa.id, iso(base + 3 * HOUR));
    await settle();
    const guard = (await rowOf(made.id)).reminders.some((r) => r.text.includes(first));
    const held = await holdWrite(h, 'messages', { contact_id: rosa.id });
    const mail = h.fakes.email.sent.length;
    let advancing: Promise<void> | undefined;
    let erasing: Promise<Outcome> | undefined;
    const seen = { reached: false, erasedFirst: false };
    try {
      advancing = h.clock.advance(base + 2 * HOUR + MIN - h.clock.now());
      await held.reached("the reminder job's message to Rosa");
      seen.reached = true;
      erasing = owner().call('contacts.erase', { id: rosa.id });
      seen.erasedFirst = await until(async () => (await h.pools.admin.query<{ e: boolean }>('SELECT erased_at IS NOT NULL AS e FROM contacts WHERE id = $1', [rosa.id])).rows[0]?.e === true, (v) => v, 20_000);
    } finally {
      await held.release();
    }
    const { reached, erasedFirst } = seen;
    if (advancing !== undefined) await advancing;
    const erasure = erasing === undefined ? undefined : await erasing;
    await settle();
    await completed(rosa.id);
    await sleep(1_500);
    const row = await rowOf(made.id);
    tally['a reminder going out as she is erased'] = { reached, erasedFirst };
    expect({ guard, reached, erase: erasure ? code(erasure) : 'none', words: row.reminders.map((r) => r.text), holds: holding(row.whole, [first, rosa.email]), mailedAfter: erasedFirst ? mailsTo(mail, rosa.email) : 0 }).toEqual({
      guard: true,
      reached: true,
      erase: 'ok',
      words: [''],
      holds: [],
      mailedAfter: 0,
    });
  }, LONG);

  it('a booking held for payment whose time has passed is cancelled at the erasure (it never became an appointment) and its checkout closed; her past appointment stays booked, blanked', async () => {
    const paid = await check<PaidCal>('paid-calendar', { name: `Bayside Dental check-up held ${TAG}`, holdSeconds: '3600', refundFullHoursBefore: '48' });
    const start = Math.ceil(h.clock.now() / HOUR) * HOUR + 2 * HOUR;
    const held = ok<BookingOut & { checkout: { id: string } | null }>(
      await visitor(h).call('calendars.bookings.create', { calendarId: paid.calendarId, start: iso(start), person: { firstName: 'Priya', lastName: 'Natarajan', email: `priya.natarajan.${TAG}held@baysidedental.example` } }),
      'Priya holds a check-up',
    );
    if (held.status !== 'held' || held.checkout === null) throw new Error(`the booking is ${held.status}`);
    const cal = await chair('Acme', 'Bayside Dental cleaning past');
    const priya = await bookedContact(held.id);
    const g = given({ id: priya, name: 'Priya Natarajan', email: '', phone: '' });
    const past = await bookedWith('Acme', cal, priya, pastSlot(), g);
    const pastBefore = await rowOf(past.id);
    await h.clock.advance(start + 2 * HOUR - h.clock.now());
    await settle();
    const heldBefore = (await rowOf(held.id)).status;
    await erased(priya);
    const heldAfter = await rowOf(held.id);
    const pastAfter = await rowOf(past.id);
    expect({
      heldBefore,
      held: { status: heldAfter.status, checkout: (await checkoutOf(held.checkout.id)).status, closeLines: await closeLines(held.checkout.id) },
      past: { status: pastAfter.status, start: pastAfter.start_at.toISOString(), ...blanked(pastAfter, g.markers), follow: (await followLines(past.id)).n },
    }).toEqual({
      heldBefore: 'held',
      held: { status: 'cancelled', checkout: 'closed', closeLines: 1 },
      past: { status: pastBefore.status, start: pastBefore.start_at.toISOString(), ...BLANK, follow: 0 },
    });
  }, LONG);
});

async function eraseTolerant(contactId: string): Promise<string | null> {
  const errors = h.unexpectedErrors.length;
  ok(await owner().call('contacts.erase', { id: contactId }), 'erasing');
  try {
    await settle();
    await completed(contactId);
    return null;
  } catch (error) {
    const seen = h.unexpectedErrors.slice(errors).map((e) => `${e.tool}: ${JSON.stringify(e.error, Object.getOwnPropertyNames(e.error ?? {})).slice(0, 600)}`);
    return `${error instanceof Error ? error.message : String(error)} | ${seen.join(' | ')}`;
  }
}

async function letGo(contactId: string, failed: string | null): Promise<void> {
  if (failed === null) return;
  await h.pools.admin.query('UPDATE bookings SET erased_at = NULL WHERE contact_id = $1', [contactId]);
  await settle();
}

async function movedSeries(time: string, moves: (id: string, day0: string, today: string) => Promise<void>) {
  const cal = await chair('Acme', `Bayside Dental orthodontic adjustment ${time}`);
  const rosa = await patient();
  const day0 = dayOf(h.clock.now() - 21 * DAY);
  const today = dayOf(h.clock.now());
  const series = await booked('Acme', cal, rosa.id, at(day0, time), { recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day0, count: 8 }, title: `Rosa orthodontics ${TAG}` });
  await moves(series.id, day0, today);
  const before = await occurrencesOf(series.id);
  const failed = await eraseTolerant(rosa.id);
  const after = await seriesAfter(series.id, before, h.clock.now());
  const follow = (await followLines(series.id)).n;
  await letGo(rosa.id, failed);
  return { got: { failed, status: after.status, begun: after.begun, coming: after.coming, follow }, want: { failed: null, status: 'booked', begun: after.want.begun, coming: after.want.coming, follow: 1 }, before };
}

describe("a series begun, with occurrences moved out of the rule's order", () => {
  it("regression: a series whose second appointment (begun) was moved later, past the third and fourth, keeps every appointment begun at the erasure, and each one to come is cancelled once", async () => {
    const s = await movedSeries('05:00', async (id, day0, today) => {
      ok(await admin().call('calendars.bookings.reschedule', { id, occurrenceDate: dayPlus(day0, 7), start: at(dayPlus(today, 3), '05:00') }), 'moving a begun appointment later');
    });
    expect(s.got, JSON.stringify(s.before)).toEqual(s.want);
  }, LONG);

  it("regression: a series whose first appointment was moved four days ahead no longer fails the job at the erasure: its appointments begun stay, the series is not emptied, and each one to come is cancelled once", async () => {
    const s = await movedSeries('07:00', async (id, day0, today) => {
      ok(await admin().call('calendars.bookings.reschedule', { id, occurrenceDate: day0, start: at(dayPlus(today, 4), '07:00') }), 'moving the first appointment later');
    });
    expect(s.got, JSON.stringify(s.before)).toEqual(s.want);
  }, LONG);

  it("regression: a series whose sixth appointment (to come) was moved to yesterday and attended keeps it at the erasure, with the others begun, and each one to come is cancelled once", async () => {
    const s = await movedSeries('09:00', async (id, day0, today) => {
      const sixth = dayPlus(day0, 35);
      ok(await admin().call('calendars.bookings.reschedule', { id, occurrenceDate: sixth, start: at(dayPlus(today, -1), '09:00') }), 'moving an appointment to come earlier');
      ok(await admin().call('calendars.bookings.update', { id, occurrenceDate: sixth, status: 'showed' }), 'marking it showed');
    });
    expect(s.got, JSON.stringify(s.before)).toEqual(s.want);
  }, LONG);
});
