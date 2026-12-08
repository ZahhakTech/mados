// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { ADMIN, BRAND, OWNER, allDay, code, freshDay, instant, ok, rest, type BookingOut, type CalendarOut } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  console.log(`RACES ${JSON.stringify(tally)}`);
  await h?.close();
});

const LONG = 8 * 60_000;
const LONDON = 'Europe/London';
const VISITOR = 'visitor';
const ROUNDS = 6;
const TAG = newId().slice(-5).toLowerCase();

const tally = { calls: 0, gaveWay: 0, refused: {} as Record<string, number>, natural: {} as Record<string, string> };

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
  ['Felix', 'Brandt'],
  ['Nora', 'Lindqvist'],
];
let met = 0;

interface Patient {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

async function patient(): Promise<Patient> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const made = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id: made.id, firstName, lastName, email };
}

async function surgery(name: string): Promise<CalendarOut> {
  const room = ok<{ id: string }>(await rest(h, ADMIN).call('calendars.resources.create', { name: `${name} room`, timeZone: LONDON, hours: allDay(LONDON) }), 'adding a treatment room').id;
  return ok<CalendarOut>(
    await rest(h, ADMIN).call('calendars.create', {
      name,
      timeZone: LONDON,
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      noticeMinutes: 0,
      windowDays: 1500,
      resources: { pick: 'all', resourceIds: [room] },
    }),
    `adding the Calendar ${name}`,
  );
}

const freshStart = () => instant(freshDay(), '10:00', LONDON);

async function preview(keep: Patient, merged: Patient): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge').id;
}

async function linkTo(calendarId: string, who: Patient): Promise<string> {
  return ok<{ token: string }>(await rest(h, ADMIN).call('calendars.links.create', { calendarId, contactId: who.id }), 'making a booking link').token;
}

const person = (who: Patient) => ({ firstName: who.firstName, lastName: who.lastName, email: who.email });

interface Call {
  who: string;
  tool: string;
  input: Record<string, unknown>;
  after: number;
}

const call = (who: string, tool: string, input: Record<string, unknown>, after = 0): Call => ({ who, tool, input, after });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const as = (who: string): Driver => (who === VISITOR ? h.anonymous(BRAND, 'Acme').driver('rest') : rest(h, who));

function saysWhy(what: string, c: Call, outcome: Outcome): void {
  if (outcome.ok) return;
  const about = `${what}: ${c.who}'s ${c.tool} ${JSON.stringify(c.input).slice(0, 200)} answered ${JSON.stringify(outcome.error)}`;
  expect(outcome.error.code, about).not.toBe('internal');
  expect(outcome.error.code, about).not.toBe('operation_in_progress');
  expect(String(outcome.error.message ?? '').trim(), about).not.toBe('');
  tally.refused[outcome.error.code] = (tally.refused[outcome.error.code] ?? 0) + 1;
}

async function burst(what: string, calls: readonly Call[]): Promise<Outcome[]> {
  tally.calls += calls.length;
  const first = await Promise.all(calls.map(async (c) => (c.after > 0 ? pause(c.after).then(() => as(c.who).call(c.tool, c.input)) : as(c.who).call(c.tool, c.input))));
  const out: Outcome[] = [];
  for (const [i, c] of calls.entries()) {
    let outcome = first[i] as Outcome;
    for (let tries = 0; code(outcome) === 'operation_in_progress' && tries < 3; tries++) {
      tally.gaveWay++;
      outcome = await as(c.who).call(c.tool, c.input);
    }
    saysWhy(what, c, outcome);
    out.push(outcome);
  }
  return out;
}

const OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 12],
  [12, 0],
  [0, 4],
  [4, 0],
  [0, 25],
];
function offsets(round: number): readonly [number, number] {
  return OFFSETS[round % OFFSETS.length] ?? [0, 0];
}

async function lockWaits(): Promise<number> {
  return Number(
    (
      await h.pools.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IS DISTINCT FROM 'advisory'`,
      )
    ).rows[0]?.n ?? 0,
  );
}

interface Parked {
  first: Outcome;
  second: Outcome;
  waited: boolean;
}

async function parked(at: { table: string; match: Record<string, unknown> }, first: Call, second: Call): Promise<Parked> {
  const held = await holdWrite(h, at.table, at.match);
  let one: Promise<Outcome>;
  let two: Promise<Outcome>;
  let waited = false;
  try {
    one = as(first.who).call(first.tool, first.input);
    await held.reached(`${first.who}'s ${first.tool}`);
    const answered = { yet: false };
    two = as(second.who).call(second.tool, second.input);
    const done = () => {
      answered.yet = true;
    };
    void two.then(done, done);
    const until = Date.now() + 20_000;
    while (!answered.yet && Date.now() < until) {
      if ((await lockWaits()) > 0) {
        waited = !answered.yet;
        break;
      }
      await pause(20);
    }
  } finally {
    await held.release();
  }
  const out: Parked = { first: await one, second: await two, waited };
  saysWhy('parked', first, out.first);
  saysWhy('parked', second, out.second);
  return out;
}

interface Stored {
  id: string;
  contact_id: string;
  status: string;
  deleted_at: Date | null;
  version: number;
}

async function bookingsOf(contactIds: readonly string[]): Promise<Stored[]> {
  const { rows } = await h.pools.admin.query<Stored>(
    `SELECT b.id, b.contact_id, b.status, r.deleted_at, r.version::int AS version
       FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id
      WHERE b.contact_id = ANY ($1::uuid[]) ORDER BY b.id`,
    [[...contactIds]],
  );
  return rows;
}

async function bookingRow(id: string): Promise<Stored | null> {
  const { rows } = await h.pools.admin.query<Stored>(
    `SELECT b.id, b.contact_id, b.status, r.deleted_at, r.version::int AS version
       FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id WHERE b.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

async function contactTrashedAt(id: string): Promise<Date | null> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at ?? null;
}

interface AfterTrash {
  statusKept: boolean;
  onTheContact: boolean;
  inTheTrash: boolean;
}

let normalAfterTrash: AfterTrash | null = null;
async function normally(): Promise<AfterTrash> {
  if (normalAfterTrash) return normalAfterTrash;
  const cal = await surgery('Bayside Dental routine check-up');
  const who = await patient();
  const made = ok<BookingOut>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart() }), 'booking before the trash');
  ok(await rest(h, OWNER).call('contacts.delete', { id: who.id }), 'moving the Contact to the trash');
  const after = await bookingRow(made.id);
  if (!after) throw new Error(`the booking ${made.id} is not stored`);
  normalAfterTrash = { statusKept: after.status === made.status, onTheContact: after.contact_id === who.id, inTheTrash: after.deleted_at !== null };
  tally.natural['a booking then its Contact trashed, one after the other'] = JSON.stringify(normalAfterTrash);
  return normalAfterTrash;
}

async function afterTrash(made: BookingOut, contactId: string): Promise<AfterTrash> {
  const row = await bookingRow(made.id);
  if (!row) throw new Error(`the booking ${made.id} that was answered is not stored`);
  return { statusKept: row.status === made.status, onTheContact: row.contact_id === contactId, inTheTrash: row.deleted_at !== null };
}

const booking = (outcome: Outcome) => (outcome.ok ? (outcome.data as BookingOut) : null);

describe('a booking by contactId as its Contact is merged into another', () => {
  it('fired at once: the merge applies, and the booking is on the kept Contact or refused as not found; nothing stays on the merged Contact', async () => {
    const cal = await surgery('Bayside Dental hygiene visit');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const keep = await patient();
      const merged = await patient();
      const previewId = await preview(keep, merged);
      const [a, b] = offsets(round);
      const [applied, booked] = await burst('merge against a booking', [
        call(OWNER, 'contacts.merge.apply', { previewId }, a),
        call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged.id, start: freshStart() }, b),
      ]);
      expect(code(applied as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(booked as Outcome));
      seen.push(code(booked as Outcome));
      const made = booking(booked as Outcome);
      if (made) {
        const row = await bookingRow(made.id);
        expect({ round, contact: row?.contact_id, inTheTrash: row?.deleted_at ?? null }).toEqual({ round, contact: keep.id, inTheTrash: null });
      }
      expect({ round, onMerged: await bookingsOf([merged.id]), mergedInTheTrash: (await contactTrashedAt(merged.id)) !== null, keptLive: await contactTrashedAt(keep.id) }).toEqual({
        round,
        onMerged: [],
        mergedInTheTrash: true,
        keptLive: null,
      });
    }
    tally.natural['merge against a booking by contactId'] = JSON.stringify(seen);
  }, LONG);

  it('driven both ways: a merge waits for a booking that holds the Contact and carries it over; a booking that meets a merge under way waits, then finds the Contact gone (not_found)', async () => {
    const cal = await surgery('Bayside Dental filling');

    const keep = await patient();
    const merged = await patient();
    const previewId = await preview(keep, merged);
    const bookingFirst = await parked(
      { table: 'bookings', match: { contact_id: merged.id } },
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged.id, start: freshStart() }),
      call(OWNER, 'contacts.merge.apply', { previewId }),
    );
    expect({ waited: bookingFirst.waited, booked: code(bookingFirst.first), merged: code(bookingFirst.second) }).toEqual({ waited: true, booked: 'ok', merged: 'ok' });
    const made = booking(bookingFirst.first);
    const row = made ? await bookingRow(made.id) : null;
    expect({ contact: row?.contact_id, inTheTrash: row?.deleted_at ?? null, onMerged: await bookingsOf([merged.id]) }).toEqual({ contact: keep.id, inTheTrash: null, onMerged: [] });

    const keep2 = await patient();
    const merged2 = await patient();
    const had = ok<BookingOut>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: merged2.id, start: freshStart() }), 'an appointment the merged Contact had');
    const preview2 = await preview(keep2, merged2);
    const mergeFirst = await parked(
      { table: 'bookings', match: { id: had.id } },
      call(OWNER, 'contacts.merge.apply', { previewId: preview2 }),
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged2.id, start: freshStart() }),
    );
    expect({ waited: mergeFirst.waited, merged: code(mergeFirst.first), booked: code(mergeFirst.second) }).toEqual({ waited: true, merged: 'ok', booked: 'not_found' });
    expect({ onMerged: await bookingsOf([merged2.id]), onKept: (await bookingsOf([keep2.id])).map((b) => b.id) }).toEqual({ onMerged: [], onKept: [had.id] });
  }, LONG);
});

describe('a booking by contactId as its Contact is moved to the trash', () => {
  it('fired at once: the trash move applies, and the booking is refused as not found, or stands as a booking made just before a trash normally does', async () => {
    const normal = await normally();
    const cal = await surgery('Bayside Dental whitening consultation');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await patient();
      const [a, b] = offsets(round);
      const [trashed, booked] = await burst('trash against a booking', [
        call(OWNER, 'contacts.delete', { id: who.id }, a),
        call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart() }, b),
      ]);
      expect(code(trashed as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(booked as Outcome));
      seen.push(code(booked as Outcome));
      expect((await contactTrashedAt(who.id)) !== null).toBe(true);
      const made = booking(booked as Outcome);
      if (made) expect({ round, ...(await afterTrash(made, who.id)) }).toEqual({ round, ...normal });
      else expect({ round, onTheContact: await bookingsOf([who.id]) }).toEqual({ round, onTheContact: [] });
    }
    tally.natural['trash against a booking by contactId'] = JSON.stringify(seen);
  }, LONG);

  it('driven both ways: a trash move waits for a booking that holds the Contact, which then stands as normal; a booking that meets a trash move under way waits, then finds the Contact gone (not_found)', async () => {
    const normal = await normally();
    const cal = await surgery('Bayside Dental crown fitting');

    const who = await patient();
    const bookingFirst = await parked(
      { table: 'bookings', match: { contact_id: who.id } },
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart() }),
      call(OWNER, 'contacts.delete', { id: who.id }),
    );
    expect({ waited: bookingFirst.waited, booked: code(bookingFirst.first), trashed: code(bookingFirst.second) }).toEqual({ waited: true, booked: 'ok', trashed: 'ok' });
    const made = booking(bookingFirst.first);
    if (made) expect(await afterTrash(made, who.id)).toEqual(normal);

    const who2 = await patient();
    const trashFirst = await parked(
      { table: 'records', match: { id: who2.id } },
      call(OWNER, 'contacts.delete', { id: who2.id }),
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who2.id, start: freshStart() }),
    );
    expect({ waited: trashFirst.waited, trashed: code(trashFirst.first), booked: code(trashFirst.second) }).toEqual({ waited: true, trashed: 'ok', booked: 'not_found' });
    expect({ inTheTrash: (await contactTrashedAt(who2.id)) !== null, onTheContact: await bookingsOf([who2.id]) }).toEqual({ inTheTrash: true, onTheContact: [] });
  }, LONG);
});

describe('a booking link with a fixed Contact that is merged into another', () => {
  it('merged away first: booking through the link is refused as not found, and nothing is booked for either Contact', async () => {
    const cal = await surgery('Bayside Dental orthodontic review');
    for (let round = 0; round < 3; round++) {
      const keep = await patient();
      const merged = await patient();
      const token = await linkTo(cal.id, merged);
      ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await preview(keep, merged) }), 'merging the Contact away');
      const outcome = await as(VISITOR).call('calendars.bookings.create', { calendarId: cal.id, linkToken: token, start: freshStart(), person: person(merged) });
      expect({ round, booked: code(outcome) }).toEqual({ round, booked: 'not_found' });
      expect({ round, onEither: await bookingsOf([merged.id, keep.id]) }).toEqual({ round, onEither: [] });
    }
  }, LONG);

  it('fired at once: the booking through the link is on the kept Contact or refused as not found; nothing stays on the merged Contact', async () => {
    const cal = await surgery('Bayside Dental implant consultation');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const keep = await patient();
      const merged = await patient();
      const token = await linkTo(cal.id, merged);
      const previewId = await preview(keep, merged);
      const [a, b] = offsets(round);
      const [applied, booked] = await burst('merge against a link booking', [
        call(OWNER, 'contacts.merge.apply', { previewId }, a),
        call(VISITOR, 'calendars.bookings.create', { calendarId: cal.id, linkToken: token, start: freshStart(), person: person(merged) }, b),
      ]);
      expect(code(applied as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(booked as Outcome));
      seen.push(code(booked as Outcome));
      const made = booking(booked as Outcome);
      if (made) {
        const row = await bookingRow(made.id);
        expect({ round, contact: row?.contact_id, inTheTrash: row?.deleted_at ?? null }).toEqual({ round, contact: keep.id, inTheTrash: null });
      }
      expect({ round, onMerged: await bookingsOf([merged.id]) }).toEqual({ round, onMerged: [] });
    }
    tally.natural['merge against a link booking'] = JSON.stringify(seen);
  }, LONG);

  it('a link booking that meets a merge under way waits, then finds the Contact gone (not_found)', async () => {
    const cal = await surgery('Bayside Dental root canal follow-up');
    const keep = await patient();
    const merged = await patient();
    const token = await linkTo(cal.id, merged);
    const previewId = await preview(keep, merged);
    const mergeFirst = await parked(
      { table: 'records', match: { id: merged.id } },
      call(OWNER, 'contacts.merge.apply', { previewId }),
      call(VISITOR, 'calendars.bookings.create', { calendarId: cal.id, linkToken: token, start: freshStart(), person: person(merged) }),
    );
    expect({ waited: mergeFirst.waited, merged: code(mergeFirst.first), booked: code(mergeFirst.second) }).toEqual({ waited: true, merged: 'ok', booked: 'not_found' });
    expect(await bookingsOf([merged.id, keep.id])).toEqual([]);
  }, LONG);
});

describe("a booking page visitor matched to an existing Contact by email as that Contact is moved to the trash", () => {
  async function holdsTheRule(what: string, outcome: Outcome, who: Patient, normal: AfterTrash): Promise<string> {
    expect(['ok', 'not_found'], what).toContain(code(outcome));
    const made = booking(outcome);
    if (!made) {
      expect({ what, onTheContact: await bookingsOf([who.id]) }).toEqual({ what, onTheContact: [] });
      return 'not_found';
    }
    const row = await bookingRow(made.id);
    if (row?.contact_id === who.id) {
      expect({ what, ...(await afterTrash(made, who.id)) }).toEqual({ what, ...normal });
      return 'ok on the Contact';
    }
    expect({ what, booked: row !== null, contactLive: row ? await contactTrashedAt(row.contact_id) : 'none', onTheTrashed: await bookingsOf([who.id]) }).toEqual({
      what,
      booked: true,
      contactLive: null,
      onTheTrashed: [],
    });
    return 'ok on a new Contact';
  }

  it('fired at once: the trash move applies, and the visitor is refused, booked on the Contact as normal, or booked on a new live Contact', async () => {
    const normal = await normally();
    const cal = await surgery('Bayside Dental new patient exam');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await patient();
      const [a, b] = offsets(round);
      const [trashed, booked] = await burst('trash against a page booking', [
        call(OWNER, 'contacts.delete', { id: who.id }, a),
        call(VISITOR, 'calendars.bookings.create', { calendarId: cal.id, start: freshStart(), person: person(who) }, b),
      ]);
      expect(code(trashed as Outcome)).toBe('ok');
      expect((await contactTrashedAt(who.id)) !== null).toBe(true);
      seen.push(await holdsTheRule(`round ${round}`, booked as Outcome, who, normal));
    }
    tally.natural['trash against a page booking'] = JSON.stringify(seen);
  }, LONG);

  it('driven both ways: a trash move waits for a page booking that holds the matched Contact, which then stands as normal; a page booking that meets a trash move under way is never left on the trashed Contact', async () => {
    const normal = await normally();
    const cal = await surgery('Bayside Dental emergency appointment');

    const who = await patient();
    const bookingFirst = await parked(
      { table: 'bookings', match: { contact_id: who.id } },
      call(VISITOR, 'calendars.bookings.create', { calendarId: cal.id, start: freshStart(), person: person(who) }),
      call(OWNER, 'contacts.delete', { id: who.id }),
    );
    expect({ waited: bookingFirst.waited, booked: code(bookingFirst.first), trashed: code(bookingFirst.second) }).toEqual({ waited: true, booked: 'ok', trashed: 'ok' });
    const made = booking(bookingFirst.first);
    expect(made ? (await bookingRow(made.id))?.contact_id : null).toBe(who.id);
    if (made) expect(await afterTrash(made, who.id)).toEqual(normal);

    const who2 = await patient();
    const trashFirst = await parked(
      { table: 'records', match: { id: who2.id } },
      call(OWNER, 'contacts.delete', { id: who2.id }),
      call(VISITOR, 'calendars.bookings.create', { calendarId: cal.id, start: freshStart(), person: person(who2) }),
    );
    expect(code(trashFirst.first)).toBe('ok');
    const outcome = await holdsTheRule('the trash move first', trashFirst.second, who2, normal);
    expect({ outcome, trashed: (await contactTrashedAt(who2.id)) !== null }).toEqual({ outcome: expect.stringMatching(/^(not_found|ok on a new Contact)$/) as string, trashed: true });
    tally.natural['a page booking meeting a trash move under way'] = JSON.stringify({ outcome, waited: trashFirst.waited });
  }, LONG);
});
