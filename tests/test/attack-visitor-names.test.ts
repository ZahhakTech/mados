// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, OWNER, email, entryOf, freshDay, instant, ok, rest, roomCalendar, said, visitor, type BookingOut } from './attack-calendars.ts';

let h: Harness;
let browser: HarnessBrowser | null = null;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;
const WAIT = 20_000;
const LONDON = 'Europe/London';
const DAY = 86_400_000;
const admin = () => rest(h, ADMIN);
const ROSA = { firstName: 'Rosa', lastName: 'Delgado' };
const TYPED = { firstName: 'Rosa', lastName: 'Delgado' };
const FORM = { fields: [{ key: 'reason', label: 'Reason for visit', type: 'text' }], consent: null };
const usd = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'USD' });

interface Named {
  firstName: string | null;
  lastName: string | null;
  version: number;
}

interface Booked extends BookingOut {
  bookedAs?: { firstName: string; lastName: string | null } | null;
  answers: Record<string, unknown>;
  selfService: { token: string } | null;
}

async function staffAdds(names: { firstName?: string; lastName?: string }, mail = email('patient')): Promise<{ id: string; email: string }> {
  const made = ok<{ id: string }>(await admin().call('contacts.create', { email: mail, ...names }), `staff adding ${JSON.stringify(names)}`);
  return { id: made.id, email: mail };
}

async function named(contactId: string): Promise<Named> {
  const c = ok<{ firstName: string | null; lastName: string | null; version: number }>(await admin().call('contacts.get', { id: contactId }), 'reading the Contact');
  return { firstName: c.firstName, lastName: c.lastName, version: c.version };
}

async function booking(id: string): Promise<Booked> {
  return ok<Booked>(await admin().call('calendars.bookings.get', { id }), 'reading the booking');
}

async function contactLines(bookingId: string, contactId: string): Promise<number> {
  const entry = await entryOf(h, 'calendars.bookings.create', bookingId);
  const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'contact' AND record_id = $2", [entry, contactId]);
  return rows[0]?.n ?? 0;
}

async function bookOnPage(calendarId: string, start: string, person: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Booked> {
  const made = ok<Booked>(await visitor(h).call('calendars.bookings.create', { calendarId, start, person, ...extra }), `the visitor booking as ${JSON.stringify(person)}`);
  return { ...made, contactId: (await booking(made.id)).contactId };
}

const names = (n: Named) => ({ firstName: n.firstName, lastName: n.lastName });

describe('a booking page or Sites booking widget (calendars.bookings.create with a typed person)', () => {
  it("regression: the email of a Contact with no name: she takes the first and last name typed, on one \"contact\" line of the booking's entry, and the booking keeps the name typed", async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const blank = await staffAdds({});
    const before = await named(blank.id);
    const made = await bookOnPage(cal.id, instant(freshDay(1), '10:00', LONDON), { ...TYPED, email: blank.email, phone: '+12025550147' }, { answers: { reason: 'New patient check-up' }, source: 'embed' });
    const after = await named(blank.id);
    const read = await booking(made.id);
    expect({
      sameContact: made.contactId === blank.id,
      names: names(after),
      versionStep: after.version - before.version,
      contactLines: await contactLines(made.id, blank.id),
      bookedAs: read.bookedAs,
      answers: read.answers,
    }).toEqual({ sameContact: true, names: ROSA, versionStep: 1, contactLines: 1, bookedAs: TYPED, answers: { reason: 'New patient check-up' } });
  }, SLOW);

  it('regression: a Contact staff named keeps her name (same version, no "contact" line in the booking\'s entry), and the booking still keeps what the visitor typed', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const rosie = await staffAdds({ firstName: 'Rosie', lastName: 'Dee' });
    const before = await named(rosie.id);
    const made = await bookOnPage(cal.id, instant(freshDay(1), '10:00', LONDON), { ...TYPED, email: rosie.email });
    const after = await named(rosie.id);
    expect({ sameContact: made.contactId === rosie.id, names: names(after), version: after.version, contactLines: await contactLines(made.id, rosie.id), bookedAs: (await booking(made.id)).bookedAs }).toEqual({
      sameContact: true,
      names: { firstName: 'Rosie', lastName: 'Dee' },
      version: before.version,
      contactLines: 0,
      bookedAs: TYPED,
    });
  }, SLOW);

  it('regression: each name on its own: a Contact with only a first name takes the typed last name and keeps her first; one with only a last name takes the typed first name and keeps her last', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const day = freshDay(2);
    const firstOnly = await staffAdds({ firstName: 'Rosie' });
    const lastOnly = await staffAdds({ lastName: 'Dee' });
    const a = await bookOnPage(cal.id, instant(day, '10:00', LONDON), { ...TYPED, email: firstOnly.email });
    const b = await bookOnPage(cal.id, instant(day, '11:00', LONDON), { ...TYPED, email: lastOnly.email });
    expect({
      firstOnly: names(await named(firstOnly.id)),
      lastOnly: names(await named(lastOnly.id)),
      bookedAs: [(await booking(a.id)).bookedAs, (await booking(b.id)).bookedAs],
      lines: [await contactLines(a.id, firstOnly.id), await contactLines(b.id, lastOnly.id)],
    }).toEqual({ firstOnly: { firstName: 'Rosie', lastName: 'Delgado' }, lastOnly: { firstName: 'Rosa', lastName: 'Dee' }, bookedAs: [TYPED, TYPED], lines: [1, 1] });
  }, SLOW);

  it('regression: a first name only typed fills only the blank first name, and a whitespace name staff left counts as blank', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const day = freshDay(3);
    const blank = await staffAdds({});
    const made = await bookOnPage(cal.id, instant(day, '10:00', LONDON), { firstName: 'Rosa', email: blank.email });
    const spaced = await staffAdds({ firstName: 'Rosie' });
    await h.pools.admin.query("UPDATE contacts SET last_name = '   ' WHERE id = $1", [spaced.id]);
    const other = await bookOnPage(cal.id, instant(day, '11:00', LONDON), { ...TYPED, email: spaced.email });
    expect({ blank: names(await named(blank.id)), bookedAs: (await booking(made.id)).bookedAs, spaced: names(await named(spaced.id)), spacedBookedAs: (await booking(other.id)).bookedAs }).toEqual({
      blank: { firstName: 'Rosa', lastName: null },
      bookedAs: { firstName: 'Rosa', lastName: null },
      spaced: { firstName: 'Rosie', lastName: 'Delgado' },
      spacedBookedAs: TYPED,
    });
  }, SLOW);

  it('regression: a new email adds the Contact with the name typed, and the booking keeps it', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const made = await bookOnPage(cal.id, instant(freshDay(1), '10:00', LONDON), { ...TYPED, email: email('rosa') });
    expect({ names: names(await named(made.contactId)), bookedAs: (await booking(made.id)).bookedAs }).toEqual({ names: ROSA, bookedAs: TYPED });
  }, SLOW);

  it("regression: a booking moved by staff, that move undone, then moved by the visitor's own link keeps the names, the name typed and the answers, for a Contact filled and for one staff named", async () => {
    const out: Record<string, unknown> = {};
    for (const [label, start] of [['blank', {}], ['named', { firstName: 'Rosie', lastName: 'Dee' }]] as const) {
      const { cal } = await roomCalendar(h, { name: `New patient exam ${label}`, form: FORM });
      const day = freshDay(4);
      const who = await staffAdds(start);
      const made = await bookOnPage(cal.id, instant(day, '10:00', LONDON), { ...TYPED, email: who.email }, { answers: { reason: 'Toothache' } });
      const view = async () => {
        const b = await booking(made.id);
        return { names: names(await named(who.id)), bookedAs: b.bookedAs, answers: b.answers, contactId: b.contactId };
      };
      const booked = await view();
      const token = (await booking(made.id)).selfService?.token ?? '';
      const staffMove = await admin().call('calendars.bookings.reschedule', { id: made.id, start: instant(day, '11:00', LONDON) });
      const staffMoved = await view();
      const undo = await admin().call('activity-log.undo', { entryId: await entryOf(h, 'calendars.bookings.reschedule', made.id) });
      const undone = await view();
      const selfMove = await visitor(h).call('calendars.bookings.reschedule', { id: made.id, token, start: instant(day, '12:00', LONDON) });
      const selfMoved = await view();
      out[label] = { calls: [staffMove.ok ? 'ok' : said(staffMove), undo.ok ? 'ok' : said(undo), selfMove.ok ? 'ok' : said(selfMove)], booked, staffMoved, undone, selfMoved };
    }
    const want = (n: { firstName: string; lastName: string }, contactId: string) => ({ names: n, bookedAs: TYPED, answers: { reason: 'Toothache' }, contactId });
    const pick = (label: string) => out[label] as { booked: { contactId: string } };
    expect(out).toEqual({
      blank: { calls: ['ok', 'ok', 'ok'], booked: want(ROSA, pick('blank').booked.contactId), staffMoved: want(ROSA, pick('blank').booked.contactId), undone: want(ROSA, pick('blank').booked.contactId), selfMoved: want(ROSA, pick('blank').booked.contactId) },
      named: {
        calls: ['ok', 'ok', 'ok'],
        booked: want({ firstName: 'Rosie', lastName: 'Dee' }, pick('named').booked.contactId),
        staffMoved: want({ firstName: 'Rosie', lastName: 'Dee' }, pick('named').booked.contactId),
        undone: want({ firstName: 'Rosie', lastName: 'Dee' }, pick('named').booked.contactId),
        selfMoved: want({ firstName: 'Rosie', lastName: 'Dee' }, pick('named').booked.contactId),
      },
    });
  }, SLOW);

  it('regression: a service menu visit booked by a visitor fills the blank name once and keeps the name typed on every booking of the visit', async () => {
    const options = { timeZone: 'UTC', hours: { timeZone: 'UTC', weekly: (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const).map((day) => ({ day, windows: [{ opens: '09:00', closes: '15:00' }] })), exceptions: [] }, slotIntervalMinutes: 15 };
    const a = await roomCalendar(h, { ...options, name: 'Bayside Dental cleaning', durationMinutes: 30 }, 'UTC');
    const b = await roomCalendar(h, { ...options, name: 'Bayside Dental x-ray', durationMinutes: 30 }, 'UTC');
    ok(
      await admin().call('calendars.menus.update', { categories: [{ name: 'Dental care', services: [{ calendarId: a.cal.id, price: usd(80), addOns: [] }, { calendarId: b.cal.id, price: usd(40), addOns: [] }] }] }),
      'setting the service menu',
    );
    const blank = await staffAdds({});
    const before = await named(blank.id);
    const made = ok<Booked & { visit: Booked[] }>(
      await visitor(h).call('calendars.bookings.create', { calendarId: a.cal.id, start: instant(freshDay(5), '10:00', 'UTC'), person: { ...TYPED, email: blank.email }, services: [{ calendarId: a.cal.id, addOnIds: [] }, { calendarId: b.cal.id, addOnIds: [] }] }),
      'the visitor booking the visit',
    );
    const all = [made, ...made.visit];
    const after = await named(blank.id);
    expect({ bookings: all.length, contacts: [...new Set(await Promise.all(all.map(async (x) => (await booking(x.id)).contactId)))], names: names(after), versionStep: after.version - before.version, bookedAs: await Promise.all(all.map(async (x) => (await booking(x.id)).bookedAs)) }).toEqual({
      bookings: 2,
      contacts: [blank.id],
      names: ROSA,
      versionStep: 1,
      bookedAs: [TYPED, TYPED],
    });
  }, SLOW);

  it('a booking staff make for a Contact by id, and one a visitor makes through a one-time link, keep no typed name', async () => {
    const { cal } = await roomCalendar(h, { name: 'Recall visit', form: FORM });
    const day = freshDay(6);
    const marcus = await staffAdds({ firstName: 'Marcus', lastName: 'Bell' });
    const byId = ok<Booked>(await admin().call('calendars.bookings.create', { calendarId: cal.id, contactId: marcus.id, start: instant(day, '10:00', LONDON) }), 'staff booking Marcus by id');
    const link = ok<{ token: string }>(await admin().call('calendars.links.create', { calendarId: cal.id, contactId: marcus.id }), 'a one-time link for Marcus').token;
    const byLink = ok<Booked>(await visitor(h).call('calendars.bookings.create', { calendarId: cal.id, linkToken: link, start: instant(day, '11:00', LONDON), person: TYPED }), 'Marcus booking through his link');
    expect({ byId: (await booking(byId.id)).bookedAs, byLink: (await booking(byLink.id)).bookedAs, linkContact: (await booking(byLink.id)).contactId === marcus.id, names: names(await named(marcus.id)) }).toEqual({
      byId: null,
      byLink: null,
      linkContact: true,
      names: { firstName: 'Marcus', lastName: 'Bell' },
    });
  }, SLOW);
});

describe('an erasure of the booked Contact', () => {
  it('regression: erasing her blanks the name her booking kept (booked_as), and no Activity log line about the booking keeps it once the erasure worker ran', async () => {
    const { cal } = await roomCalendar(h, { name: 'New patient exam', form: FORM });
    const rosie = await staffAdds({ firstName: 'Rosie', lastName: 'Dee' });
    const made = await bookOnPage(cal.id, instant(freshDay(7), '10:00', LONDON), { firstName: 'Rosalind', lastName: 'Okonkwo-Delgado', email: rosie.email }, { answers: { reason: 'Second opinion' } });
    const kept = (await booking(made.id)).bookedAs;
    const linesBefore = await lineText(made.id);
    ok(await rest(h, OWNER).call('contacts.erase', { id: rosie.id }), 'erasing her');
    await h.engine?.settle();
    let completed = false;
    for (const until = Date.now() + 30_000; !completed && Date.now() < until; ) {
      const read = await rest(h, OWNER).call('contacts.erasures.get', { id: rosie.id });
      completed = read.ok && (read.data as { completedAt: string | null }).completedAt !== null;
      if (!completed) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ booked_as: unknown; erased: boolean; whole: string }>('SELECT booked_as, erased_at IS NOT NULL AS erased, to_jsonb(b)::text AS whole FROM bookings b WHERE id = $1', [made.id]);
    const linesAfter = await lineText(made.id);
    expect({
      keptBefore: kept,
      linesHeldIt: linesBefore.includes('Okonkwo-Delgado'),
      completed,
      row: rows[0] ? { bookedAs: rows[0].booked_as, erased: rows[0].erased, holdsName: rows[0].whole.includes('Okonkwo') } : 'no row',
      linesHoldName: linesAfter.includes('Okonkwo'),
    }).toEqual({ keptBefore: { firstName: 'Rosalind', lastName: 'Okonkwo-Delgado' }, linesHeldIt: true, completed: true, row: { bookedAs: null, erased: true, holdsName: false }, linesHoldName: false });
  }, SLOW);
});

async function lineText(recordId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ t: string }>("SELECT coalesce(before::text, '') || ' ' || coalesce(after::text, '') AS t FROM activity_log_lines WHERE record_id = $1", [recordId]);
  return rows.map((r) => r.t).join('\n');
}

describe('the appointment drawer', () => {
  it('regression: the drawer shows "Name given" with the name typed: for a Contact the booking filled, and for one who kept the name staff gave', async () => {
    browser ??= await h.browser();
    const day = new Date(Date.now() + 4 * DAY).toISOString().slice(0, 10);
    const one = await roomCalendar(h, { name: 'New patient exam (drawer)' });
    const two = await roomCalendar(h, { name: 'Hygiene visit (drawer)' });
    const blank = await staffAdds({});
    const tom = await staffAdds({ firstName: 'Tom', lastName: 'Ferris' });
    await bookOnPage(one.cal.id, instant(day, '10:00', LONDON), { firstName: 'Inés', lastName: 'Carvalho', email: blank.email });
    await bookOnPage(two.cal.id, instant(day, '11:00', LONDON), { firstName: 'Tomás', lastName: 'Ferreira', email: tom.email });
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme', timezoneId: LONDON });
    await page.goto(browser.path('Acme', 'calendars/list'));
    const drawerFor = async (search: string) => {
      await page.getByTestId('appointment-list').waitFor({ state: 'visible', timeout: WAIT });
      await page.getByTestId('list-search').fill(search);
      const row = page.getByTestId('appointment-row').filter({ hasText: search }).first();
      await row.waitFor({ state: 'visible', timeout: WAIT });
      await row.click();
      const sheet = page.getByTestId('booking-sheet');
      await sheet.getByTestId('booking-source').waitFor({ state: 'visible', timeout: WAIT });
      const given = sheet.getByTestId('booking-booked-as');
      const shown = (await given.count()) > 0 ? (await given.innerText()).trim() : null;
      const label = shown === null ? null : (await sheet.locator('dl').innerText()).includes('Name given');
      const text = (await sheet.innerText()).slice(0, 800);
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden', timeout: WAIT }).catch(() => undefined);
      return { shown, label, text };
    };
    const filled = await drawerFor('Carvalho');
    const kept = await drawerFor('Ferris');
    expect({ filled: { shown: filled.shown, label: filled.label }, kept: { shown: kept.shown, label: kept.label } }, `drawers read:\n${filled.text}\n---\n${kept.text}`).toEqual({
      filled: { shown: 'Inés Carvalho', label: true },
      kept: { shown: 'Tomás Ferreira', label: true },
    });
  }, SLOW);
});
