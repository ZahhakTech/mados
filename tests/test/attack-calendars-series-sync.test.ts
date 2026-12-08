// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiCalendarFake, ApiEvent } from '../src/fakes-calendar-apis.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { ADMIN, OWNER, allDay, calendar, contact, freshDay, ok, rest, userId } from './attack-calendars.ts';

let h: Harness;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const COUNT = 12;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (at: number | string) => new Date(at).toISOString();

const stamped: { api: string; eventId: string; ourId: string | null; t: number }[] = [];
function stamp(api: ApiCalendarFake): void {
  const writes = api.writes;
  const push = writes.push.bind(writes);
  writes.push = (...items) => {
    for (const w of items) stamped.push({ api: api.name, eventId: w.eventId, ourId: w.ourId, t: performance.now() });
    return push(...items);
  };
}

interface Side {
  who: string;
  sub: string;
  api: ApiCalendarFake;
  provider: 'google' | 'outlook';
  calendarId: string;
  connectionId: string;
}

const sides = new Map<string, Side>();
const side = (name: string): Side => {
  const s = sides.get(name);
  if (!s) throw new Error(`no side ${name}`);
  return s;
};

async function connect(who: string, sub: string, provider: 'google' | 'outlook'): Promise<string> {
  const d = rest(h, who, sub);
  const api = h.fakes.calendarApis[provider];
  const asked = ok<{ url: string; state: string }>(await d.call('calendars.connections.approval', { provider, kind: 'calendar' }), `${who} opening ${provider}'s approval screen`);
  const { code, state } = await api.approve(asked.url, userId(h, who));
  return ok<{ id: string }>(await d.call('calendars.connections.connect', { provider, kind: 'calendar', code, state }), `${who} connecting ${provider}`).id;
}

beforeAll(async () => {
  h = await boot();
  stamp(h.fakes.calendarApis.google);
  stamp(h.fakes.calendarApis.outlook);
  for (const [name, who, sub, provider] of [
    ['google', 'Sam', 'Acme', 'google'],
    ['outlook', 'Kim', 'Acme', 'outlook'],
    ['owner', OWNER, 'Acme', 'google'],
  ] as const) {
    const admin = rest(h, ADMIN);
    ok(await admin.call('calendars.schedules.set', { userId: userId(h, who), hours: allDay('UTC') }), `setting ${who}'s hours`);
    const connectionId = await connect(who, sub, provider);
    const cal = await calendar(h, { name: `Harbor Physio with ${who.split(' ')[0]}`, timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 60, hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, who)], bookerPicks: false } }, admin);
    sides.set(name, { who, sub, api: h.fakes.calendarApis[provider], provider, calendarId: cal.id, connectionId });
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Occ {
  originalDate: string;
  state: string;
  start: string;
  end: string;
  status: string;
}

interface Series {
  id: string;
  start: string;
  occurrences: Occ[];
}


const slots = new Map<string, number>();
const HOURS = [6, 10, 14, 18];
async function series(s: Side, options: { calendarId?: string; contactId?: string } = {}): Promise<Series> {
  const n = slots.get(s.who) ?? 0;
  slots.set(s.who, n + 1);
  const hour = HOURS[Math.floor(n / 7)];
  if (hour === undefined) throw new Error(`the cases ran out of slots for ${s.who}`);
  const day = freshDay(n % 7);
  const start = `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const contactId = options.contactId ?? (await contact(h, { firstName: 'Rosa', lastName: 'Delgado' }));
  return ok<Series>(
    await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: options.calendarId ?? s.calendarId, contactId, start, durationMinutes: 60, recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: day, count: COUNT } }),
    `booking a series of ${COUNT} with ${s.who}`,
  );
}

async function get(id: string): Promise<Series> {
  return ok<Series>(await rest(h, ADMIN).call('calendars.bookings.get', { id }), `reading booking ${id}`);
}

async function until<T>(check: () => Promise<T | null> | T | null, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

async function synced(id: string, what: string): Promise<void> {
  await until(async () => {
    const { rows } = await h.pools.admin.query<{ done: boolean }>('SELECT synced_at IS NOT NULL AND sync_claimed_until IS NULL AS done FROM bookings WHERE id = $1', [id]);
    return rows[0]?.done ? true : null;
  }, `${what}: the sync`);
  await sleep(1_500);
  await until(async () => {
    const { rows } = await h.pools.admin.query<{ done: boolean }>('SELECT synced_at IS NOT NULL AND sync_claimed_until IS NULL AS done FROM bookings WHERE id = $1', [id]);
    return rows[0]?.done ? true : null;
  }, `${what}: the sync after the read`);
}

const eventsOf = (s: Side, id: string): ApiEvent[] => s.api.events.filter((e) => e.ourId === id || (e.ourId ?? '').startsWith(`${id}:`));
const shapeOf = (events: ApiEvent[]) => events.map((e) => ({ ourId: e.ourId, start: iso(e.start), end: iso(e.end) })).sort((a, b) => a.start.localeCompare(b.start));
function expected(b: Series, live: Occ[], bare = b.occurrences[0]?.originalDate): { ourId: string; start: string; end: string }[] {
  return live.map((o) => ({ ourId: o.originalDate === bare ? b.id : `${b.id}:${o.originalDate}`, start: iso(o.start), end: iso(o.end) })).sort((a, c) => a.start.localeCompare(c.start));
}
const writesOf = (s: Side, id: string, from = 0) => stamped.filter((w, i) => i >= from && w.api === s.api.name && (w.ourId === id || (w.ourId ?? '').startsWith(`${id}:`)));
function rounds(writes: { t: number }[]): number[] {
  const out: number[] = [];
  let last = -Infinity;
  for (const w of writes) {
    if (w.t - last >= 100) out.push(0);
    out[out.length - 1] = (out[out.length - 1] ?? 0) + 1;
    last = w.t;
  }
  return out;
}

async function pushed(s: Side, options: { calendarId?: string; contactId?: string } = {}): Promise<{ b: Series; from: number }> {
  const from = stamped.length;
  const b = await series(s, options);
  await synced(b.id, 'the new series');
  return { b, from };
}

async function syncAgain(ids: string[]): Promise<void> {
  await h.pools.migrator.query('UPDATE bookings SET synced_at = NULL, sync_attempts = 0 WHERE id = ANY ($1::uuid[])', [ids]);
}

describe('one event per occurrence', () => {
  for (const name of ['google', 'outlook'] as const) {
    it(`regression: a weekly series of 12 makes 12 events in ${name === 'google' ? "Sam's Google" : "Kim's Outlook"} calendar, one per occurrence at its own time, and repeated rounds make none twice`, async () => {
      const s = side(name);
      const { b, from } = await pushed(s);
      const want = expected(b, b.occurrences);
      expect({ n: want.length, events: shapeOf(eventsOf(s, b.id)) }, 'after the first push').toEqual({ n: COUNT, events: want });
      for (let i = 0; i < 2; i++) {
        await syncAgain([b.id]);
        await synced(b.id, `round ${i + 2}`);
      }
      await s.api.addEvent(userId(h, s.who), { title: 'Dentist', start: iso(Date.parse(b.start) + 400 * DAY + 2 * HOUR), end: iso(Date.parse(b.start) + 400 * DAY + 3 * HOUR), busy: true });
      await sleep(2_000);
      const events = eventsOf(s, b.id);
      expect({ events: shapeOf(events), ids: new Set(events.map((e) => e.id)).size, inserts: writesOf(s, b.id, from).filter((w, i, all) => all.findIndex((x) => x.eventId === w.eventId) === i).length }).toEqual({ events: want, ids: COUNT, inserts: COUNT });
      expect(new Set(events.map((e) => e.title)), "each is titled with the Calendar's name").toEqual(new Set([`Harbor Physio with ${s.who}`]));
    }, 5 * 60_000);
  }
});

describe('a change writes exactly the events it changes', () => {
  it('regression: moving one occurrence updates only its event', async () => {
    const s = side('google');
    const { b } = await pushed(s);
    const o = b.occurrences[4];
    if (!o) throw new Error('no fifth occurrence');
    const from = stamped.length;
    const to = iso(Date.parse(o.start) + 3 * HOUR);
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: o.originalDate, start: to }), 'moving the fifth');
    await synced(b.id, 'the move');
    const after = await get(b.id);
    expect({ writes: writesOf(s, b.id, from).map((w) => w.ourId), events: shapeOf(eventsOf(s, b.id)) }).toEqual({ writes: [`${b.id}:${o.originalDate}`], events: expected(b, after.occurrences) });
  }, 3 * 60_000);

  it('regression: cancelling one occurrence deletes only its event', async () => {
    const s = side('outlook');
    const { b } = await pushed(s);
    const o = b.occurrences[6];
    if (!o) throw new Error('no seventh occurrence');
    const from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.cancel', { id: b.id, occurrenceDate: o.originalDate }), 'cancelling the seventh');
    await synced(b.id, 'the cancel');
    expect({ writes: writesOf(s, b.id, from).map((w) => w.ourId), events: shapeOf(eventsOf(s, b.id)) }).toEqual({ writes: [`${b.id}:${o.originalDate}`], events: expected(b, b.occurrences.filter((x) => x !== o)) });
  }, 3 * 60_000);

  it('regression: a following cancel deletes the events from that occurrence on, and only those', async () => {
    const s = side('google');
    const { b } = await pushed(s);
    const o = b.occurrences[8];
    if (!o) throw new Error('no ninth occurrence');
    const from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.cancel', { id: b.id, occurrenceDate: o.originalDate, scope: 'following' }), 'cancelling the ninth and after');
    await synced(b.id, 'the following cancel');
    const gone = b.occurrences.slice(8).map((x) => `${b.id}:${x.originalDate}`);
    expect({ writes: writesOf(s, b.id, from).map((w) => w.ourId).sort(), events: shapeOf(eventsOf(s, b.id)) }).toEqual({ writes: gone.sort(), events: expected(b, b.occurrences.slice(0, 8)) });
  }, 3 * 60_000);

  it('regression: cancelling the whole series deletes all 12 events', async () => {
    const s = side('outlook');
    const { b } = await pushed(s);
    const from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.cancel', { id: b.id }), 'cancelling the series');
    await synced(b.id, 'the whole cancel');
    const writes = writesOf(s, b.id, from);
    expect({ events: eventsOf(s, b.id).length, writes: writes.length, each: new Set(writes.map((w) => w.ourId)).size }).toEqual({ events: 0, writes: COUNT, each: COUNT });
  }, 3 * 60_000);

  it('regression: moving all the series updates each of its 12 events once, and a following move from the sixth the seven it moves', async () => {
    const s = side('google');
    const { b } = await pushed(s);
    const first = b.occurrences[0];
    if (!first) throw new Error('no first occurrence');
    let from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: first.originalDate, scope: 'all', start: iso(Date.parse(first.start) + 30 * MINUTE) }), 'moving all half an hour later');
    await synced(b.id, 'the all move');
    let after = await get(b.id);
    let writes = writesOf(s, b.id, from);
    expect({ writes: writes.length, each: new Set(writes.map((w) => w.ourId)).size, events: shapeOf(eventsOf(s, b.id)) }).toEqual({ writes: COUNT, each: COUNT, events: expected(b, after.occurrences) });

    const sixth = after.occurrences[5];
    if (!sixth) throw new Error('no sixth occurrence');
    from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: sixth.originalDate, scope: 'following', start: iso(Date.parse(sixth.start) + 2 * HOUR) }), 'moving the sixth and after two hours later');
    await synced(b.id, 'the following move');
    after = await get(b.id);
    writes = writesOf(s, b.id, from);
    expect({ writes: writes.map((w) => w.ourId).sort(), events: shapeOf(eventsOf(s, b.id)) }).toEqual({ writes: b.occurrences.slice(5).map((x) => `${b.id}:${x.originalDate}`).sort(), events: expected(b, after.occurrences) });
  }, 4 * 60_000);
});

describe('writes per round', () => {
  it('regression: a series of 12 is pushed 10 writes a round at most, the rest after a pause', async () => {
    const s = side('outlook');
    const { b, from } = await pushed(s);
    const per = rounds(writesOf(s, b.id, from));
    expect({ most: Math.max(...per) <= 10, rounds: per.length >= 2, total: per.reduce((x, y) => x + y, 0) }, `writes per round: ${per.join(', ')}`).toEqual({ most: true, rounds: true, total: COUNT });
  }, 3 * 60_000);

  it('regression: three series due together share one connection\'s 10 writes a round', async () => {
    const s = side('google');
    const made = [await pushed(s), await pushed(s), await pushed(s)];
    const ids = made.map((m) => m.b.id);
    await h.pools.migrator.query(`UPDATE bookings SET outside_event_at = '{}'::jsonb, synced_at = NULL, sync_attempts = 0 WHERE id = ANY ($1::uuid[])`, [ids]);
    const from = stamped.length;
    for (const id of ids) await synced(id, 'the three again');
    const all = stamped.slice(from).filter((w) => w.api === s.api.name && ids.some((id) => w.ourId === id || (w.ourId ?? '').startsWith(`${id}:`)));
    const per = rounds(all);
    expect({ most: Math.max(...per) <= 10, total: all.length }, `writes per round: ${per.join(', ')}`).toEqual({ most: true, total: 3 * COUNT });
  }, 5 * 60_000);

  it('regression: the connection is asked at most 10 writes in any one second when a second series is moved a moment after the first', async () => {
    const s = side('outlook');
    const one = await pushed(s);
    const two = await pushed(s);
    const from = stamped.length;
    const later = (b: Series) => ({ id: b.id, occurrenceDate: b.occurrences[0]?.originalDate, scope: 'all', start: iso(Date.parse(b.occurrences[0]?.start ?? '') + 30 * MINUTE) });
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', later(one.b)), 'moving all the first');
    await until(() => (writesOf(s, one.b.id, from).length > 0 ? true : null), 'the first write of the first series', 30_000);
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', later(two.b)), 'moving all the second');
    await synced(one.b.id, 'the first');
    await synced(two.b.id, 'the second');
    const all = stamped.slice(from).filter((w) => w.api === s.api.name && [one.b.id, two.b.id].some((id) => w.ourId === id || (w.ourId ?? '').startsWith(`${id}:`)));
    const inASecond = Math.max(...all.map((w) => all.filter((x) => x.t >= w.t && x.t < w.t + 1_000).length));
    expect({ inASecond: inASecond <= 10, total: all.length }, `writes: ${all.map((w) => Math.round(w.t - (all[0]?.t ?? 0))).join(', ')}`).toEqual({ inASecond: true, total: 2 * COUNT });
  }, 5 * 60_000);
});

describe('a private Calendar', () => {
  it('regression: a Calendar titled Busy outside pushes each occurrence as Busy, with no name of the Calendar or the person', async () => {
    const s = side('google');
    const cal = await calendar(h, { name: 'Dr Okafor private consults', outsideTitle: 'busy', timeZone: 'UTC', durationMinutes: 60, slotIntervalMinutes: 60, hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, s.who)], bookerPicks: false } });
    const person = await contact(h, { firstName: 'Hana', lastName: 'Mori' });
    const { b } = await pushed(s, { calendarId: cal.id, contactId: person });
    const events = eventsOf(s, b.id);
    const text = JSON.stringify(events);
    expect({ n: events.length, titles: [...new Set(events.map((e) => e.title))], okafor: text.includes('Okafor'), mori: text.includes('Mori') }).toEqual({ n: COUNT, titles: ['Busy'], okafor: false, mori: false });
  }, 3 * 60_000);
});

describe('a series pushed before occurrences had events of their own', () => {
  it('regression: its one event, under the booking\'s id, is taken as the first occurrence\'s, and the other 11 are added with no second event for the first', async () => {
    const s = side('google');
    const { b } = await pushed(s);
    await h.pools.migrator.query(`UPDATE bookings SET sync_claimed_until = now() + interval '1 hour' WHERE id = $1`, [b.id]);
    const bare = eventsOf(s, b.id).find((e) => e.ourId === b.id);
    if (!bare) throw new Error('the series has no event under its own id');
    for (const e of eventsOf(s, b.id)) if (e !== bare) s.api.events.splice(s.api.events.indexOf(e), 1);
    const { rows } = await h.pools.migrator.query<{ outside_event_id: string | null }>('SELECT outside_event_id FROM bookings WHERE id = $1', [b.id]);
    expect(rows[0]?.outside_event_id, 'guard: the booking keeps its event as outside_event_id').toBe(bare.id);
    await h.pools.migrator.query(`UPDATE bookings SET outside_event_ids = '{}'::jsonb, outside_event_at = '{}'::jsonb, synced_at = NULL, sync_attempts = 0, sync_claimed_until = NULL WHERE id = $1`, [b.id]);
    await synced(b.id, 'the adoption');
    const events = eventsOf(s, b.id);
    expect({ events: shapeOf(events), ids: new Set(events.map((e) => e.id)).size, bare: events.filter((e) => e.ourId === b.id).map((e) => e.id) }).toEqual({ events: expected(b, b.occurrences), ids: COUNT, bare: [bare.id] });
  }, 3 * 60_000);
});

const dayWords = (at: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p['weekday'] ?? ''} ${p['day'] ?? ''} ${p['month'] ?? ''} ${p['year'] ?? ''}`;
};

interface ClashOut {
  id: string;
  bookingId: string;
  outsideEventId: string;
  message: string;
  status: string;
}

async function openClashes(d: Driver, bookingId: string): Promise<ClashOut[]> {
  return ok<{ clashes: ClashOut[] }>(await d.call('calendars.clashes.list', { status: 'open' }), 'listing clashes').clashes.filter((c) => c.bookingId === bookingId);
}

describe('a clash with one occurrence', () => {
  it('regression: a busy outside event over the fifth occurrence is a clash naming its day, and cancelling for it cancels the fifth alone, deleting only its event', async () => {
    const s = side('google');
    const sam = rest(h, s.who);
    const { b } = await pushed(s);
    const o = b.occurrences[4];
    if (!o) throw new Error('no fifth occurrence');
    await s.api.addEvent(userId(h, s.who), { title: 'Physio CPD course', start: iso(Date.parse(o.start) - 30 * MINUTE), end: iso(Date.parse(o.start) + 30 * MINUTE), busy: true });
    const clashes = await until(async () => {
      const found = await openClashes(sam, b.id);
      return found.length > 0 ? found : null;
    }, 'the clash');
    expect({ n: clashes.length, day: clashes[0]?.message.includes(dayWords(o.start)), other: clashes[0]?.message.includes('Physio CPD course') }, clashes.map((c) => c.message).join(' | ')).toEqual({ n: 1, day: true, other: true });
    const from = stamped.length;
    ok(await sam.call('calendars.clashes.resolve', { id: clashes[0]?.id, fix: 'cancel' }), 'cancelling for the clash');
    await synced(b.id, 'the cancel for the clash');
    const after = await get(b.id);
    expect({
      cancelled: after.occurrences.filter((x) => x.state === 'cancelled' || x.status === 'cancelled').map((x) => x.originalDate),
      series: after.occurrences.length,
      writes: writesOf(s, b.id, from).map((w) => w.ourId),
      events: eventsOf(s, b.id).length,
    }).toEqual({ cancelled: [o.originalDate], series: COUNT, writes: [`${b.id}:${o.originalDate}`], events: COUNT - 1 });
  }, 3 * 60_000);

  it("regression: the seventh occurrence's event moved in Google is a clash naming its day, and moving for it moves the seventh alone", async () => {
    const s = side('google');
    const sam = rest(h, s.who);
    const { b } = await pushed(s);
    const o = b.occurrences[6];
    if (!o) throw new Error('no seventh occurrence');
    const event = eventsOf(s, b.id).find((e) => e.ourId === `${b.id}:${o.originalDate}`);
    if (!event) throw new Error('the seventh has no event');
    const to = iso(Date.parse(o.start) + 2 * HOUR);
    await s.api.moveEvent(event.id, to, iso(Date.parse(to) + HOUR));
    const clashes = await until(async () => {
      const found = await openClashes(sam, b.id);
      return found.length > 0 ? found : null;
    }, 'the clash for the moved event');
    expect({ n: clashes.length, day: clashes[0]?.message.includes(dayWords(o.start)), event: clashes[0]?.outsideEventId }, clashes.map((c) => c.message).join(' | ')).toEqual({ n: 1, day: true, event: event.id });
    const from = stamped.length;
    ok(await sam.call('calendars.clashes.resolve', { id: clashes[0]?.id, fix: 'reschedule', start: to }), 'moving to where it was dragged');
    await synced(b.id, 'the move for the clash');
    const after = await get(b.id);
    const moved = after.occurrences.filter((x, i) => x.start !== b.occurrences[i]?.start).map((x) => ({ date: x.originalDate, start: iso(x.start) }));
    expect({ moved, writes: writesOf(s, b.id, from).map((w) => w.ourId).filter((x, i, all) => all.indexOf(x) === i), events: shapeOf(eventsOf(s, b.id)) }).toEqual({
      moved: [{ date: o.originalDate, start: to }],
      writes: [`${b.id}:${o.originalDate}`],
      events: expected(b, after.occurrences),
    });
  }, 3 * 60_000);
});

describe('another Sub-account', () => {
  it("regression: the same person's Google calendar connected in Birch too: Birch's sync reads Acme's events, finds no clash with them and writes none", async () => {
    const acme = side('owner');
    const owner = rest(h, OWNER, 'Birch');
    const birchConnection = await connect(OWNER, 'Birch', 'google');
    try {
      const { b } = await pushed(acme);
      const from = stamped.length;
      const before = eventsOf(acme, b.id).map((e) => ({ ...e }));
      await acme.api.addEvent(userId(h, OWNER), { title: 'Board meeting', start: iso(Date.parse(b.start) + 2 * DAY + 2 * HOUR), end: iso(Date.parse(b.start) + 2 * DAY + 3 * HOUR), busy: true });
      await sleep(3_000);
      await syncAgain([b.id]);
      await synced(b.id, 'a round after Birch read the calendar');
      expect({
        events: eventsOf(acme, b.id).map((e) => ({ ...e })),
        writes: writesOf(acme, b.id, from).length,
        birchClashes: (await openClashes(owner, b.id)).length,
        birchSees: ok<{ bookings: { id: string }[] }>(await owner.call('calendars.bookings.list', { filter: 'all' }), "Birch's bookings").bookings.some((x) => x.id === b.id),
      }).toEqual({ events: before, writes: 0, birchClashes: 0, birchSees: false });
    } finally {
      await owner.call('calendars.connections.disconnect', { id: birchConnection });
    }
  }, 4 * 60_000);
});

describe('disconnecting and connecting again', () => {
  it('regression: a calendar disconnected and connected again makes no second event for any occurrence, and a later move writes only its own', async () => {
    const s = side('google');
    const sam = rest(h, s.who);
    const { b } = await pushed(s);
    ok(await sam.call('calendars.connections.disconnect', { id: s.connectionId }), 'Sam disconnecting Google');
    const away = b.occurrences[9];
    if (!away) throw new Error('no tenth occurrence');
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: away.originalDate, start: iso(Date.parse(away.start) + HOUR) }), 'moving the tenth while disconnected');
    await synced(b.id, 'the move while disconnected');
    const again = await connect(s.who, s.sub, 'google');
    sides.set('google', { ...s, connectionId: again });
    await s.api.addEvent(userId(h, s.who), { title: 'Team lunch', start: iso(Date.parse(b.start) + 3 * DAY + 2 * HOUR), end: iso(Date.parse(b.start) + 3 * DAY + 3 * HOUR), busy: true });
    await sleep(2_000);
    await syncAgain([b.id]);
    await synced(b.id, 'after connecting again');
    const moved = await get(b.id);
    let events = eventsOf(s, b.id);
    expect({ events: shapeOf(events), ids: new Set(events.map((e) => e.id)).size }, `after connecting again as ${again}`).toEqual({ events: expected(b, moved.occurrences), ids: COUNT });
    const o = b.occurrences[2];
    if (!o) throw new Error('no third occurrence');
    const from = stamped.length;
    ok(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id: b.id, occurrenceDate: o.originalDate, start: iso(Date.parse(o.start) + HOUR) }), 'moving the third');
    await synced(b.id, 'the move after connecting again');
    const after = await get(b.id);
    events = eventsOf(s, b.id);
    expect({ writes: writesOf(s, b.id, from).map((w) => w.ourId), events: shapeOf(events), ids: new Set(events.map((e) => e.id)).size }).toEqual({ writes: [`${b.id}:${o.originalDate}`], events: expected(b, after.occurrences), ids: COUNT });
  }, 4 * 60_000);
});
