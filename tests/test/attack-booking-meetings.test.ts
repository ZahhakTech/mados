// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_ADDRESS } from '../src/fakes-http.ts';
import { boot, type Harness } from '../src/index.ts';
import { ADMIN, allDay, book, calendar, contact, freshDay, instant, iso, ok, rest, userId, type CalendarOut } from './attack-calendars.ts';

interface Meeting {
  id: string;
  userId: string;
  url: string;
  bookingId: string | null;
  start?: string;
  end?: string;
  ended?: boolean;
}

interface Booking {
  id: string;
  status: string;
  start: string;
  end: string;
  location: { kind: string; videoUrl: string | null };
}

interface Provider {
  name: string;
  who: string;
  provider: string;
  meetings(): Meeting[];
  approve(url: string, state: string): Promise<{ code: string; state: string }>;
  lookAlikes(victim: Meeting): string[];
  asked(meeting: Meeting): number;
  refuseMoves(): { refused(): number; stop(): void };
}

const MINUTES = 60_000;
const REFUSING_ADDRESS = '93.184.216.35';

let h: Harness;
const calendars = new Map<string, CalendarOut>();
const connections = new Map<string, string>();

const PROVIDERS: Provider[] = [
  {
    name: 'the fake video provider',
    who: 'Sam',
    provider: 'fake-video',
    meetings: () => h.fakes.video.meetings,
    approve: (url, state) => Promise.resolve({ code: new URL(url).searchParams.get('code') ?? '', state }),
    lookAlikes: (victim) => [`https://video.example.net.evil.example/j/${victim.id}`, `https://evil.example/j/${victim.id}`],
    asked: () => 0,
    refuseMoves() {
      const provider = h.fakes.video.provider;
      const real = provider.moveMeeting.bind(provider);
      let refused = 0;
      provider.moveMeeting = () => {
        refused++;
        return Promise.reject(Object.assign(new Error('The meeting cannot be moved.'), { kind: 'refused' }));
      };
      return {
        refused: () => refused,
        stop: () => {
          provider.moveMeeting = real;
        },
      };
    },
  },
  {
    name: 'Zoom',
    who: 'Kim',
    provider: 'zoom',
    meetings: () => h.fakes.calendarApis.zoom.meetings,
    approve: (url) => h.fakes.calendarApis.zoom.approve(url, userId(h, 'Kim')),
    lookAlikes: (victim) => [`https://us05web.zoom.us.evil.example/j/${victim.id}`, `https://evilzoom.us/j/${victim.id}?pwd=x`, `https://evil.example/j/${victim.id}`],
    asked: (meeting) => h.fakes.calendarApis.network.requests.filter((r) => (r.method === 'PATCH' || r.method === 'DELETE') && new URL(r.url).pathname === `/v2/meetings/${meeting.id}`).length,
    refuseMoves() {
      const network = h.fakes.calendarApis.network;
      network.route(REFUSING_ADDRESS, [{ status: 400, body: { code: 3000, message: 'Cannot update this meeting.' } }]);
      network.resolve('api.zoom.us', REFUSING_ADDRESS);
      return {
        refused: () => network.requests.filter((r) => r.address === REFUSING_ADDRESS && r.method === 'PATCH').length,
        stop: () => network.resolve('api.zoom.us', PUBLIC_ADDRESS),
      };
    },
  },
];

beforeAll(async () => {
  h = await boot();
  for (const p of PROVIDERS) {
    ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, p.who), hours: allDay('UTC') }), `setting ${p.who}'s hours`);
    const asked = ok<{ url: string; state: string }>(await rest(h, p.who).call('calendars.connections.approval', { provider: p.provider, kind: 'video' }), `opening ${p.name}'s approval screen`);
    const { code, state } = await p.approve(asked.url, asked.state);
    const connection = ok<{ id: string; status: string }>(await rest(h, p.who).call('calendars.connections.connect', { provider: p.provider, kind: 'video', code, state }), `${p.who} connecting ${p.name}`);
    connections.set(p.name, connection.id);
    calendars.set(p.name, await calendar(h, { timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, p.who)], bookerPicks: false }, locations: [{ kind: 'video' }] }));
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function until<T>(check: () => Promise<T | null> | T | null, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const read = async (id: string): Promise<Booking> => ok<Booking>(await rest(h, ADMIN).call('calendars.bookings.get', { id }), 'reading the booking');

async function synced(id: string, what: string): Promise<Booking> {
  await until(async () => {
    const { rows } = await h.pools.admin.query<{ done: boolean }>('SELECT synced_at IS NOT NULL AND sync_claimed_until IS NULL AS done FROM bookings WHERE id = $1', [id]);
    return rows[0]?.done ? true : null;
  }, `${what}: the sync`);
  return read(id);
}

const at = (day: string, time: string) => instant(day, time, 'UTC');

async function booked(p: Provider, time = '10:00'): Promise<{ booking: Booking; meeting: Meeting; link: string; day: string }> {
  const cal = calendars.get(p.name);
  if (!cal) throw new Error(`no Calendar for ${p.name}`);
  const day = freshDay(1);
  const made = await book(rest(h, ADMIN), { calendarId: cal.id, contactId: await contact(h), start: at(day, time) }, `booking with ${p.who}`);
  const booking = await until(async () => {
    const b = await read(made.id);
    return b.location.videoUrl !== null ? b : null;
  }, `the booking's link from ${p.name}`);
  const link = booking.location.videoUrl ?? '';
  const meeting = p.meetings().find((m) => m.url === link);
  if (!meeting) throw new Error(`${p.name} holds no meeting with the booking's link ${link}: ${JSON.stringify(p.meetings().slice(-3))}`);
  await synced(made.id, 'the new booking');
  return { booking, meeting, link, day };
}

const move = async (id: string, start: string) => ok<Booking>(await rest(h, ADMIN).call('calendars.bookings.reschedule', { id, start }), 'moving the booking');
const cancel = async (id: string) => ok<Booking>(await rest(h, ADMIN).call('calendars.bookings.cancel', { id }), 'cancelling the booking');

async function connectionStatus(p: Provider): Promise<string> {
  const list = ok<{ connections: { id: string; status: string }[] }>(await rest(h, p.who).call('calendars.connections.list', {}), `listing ${p.who}'s connections`);
  return list.connections.find((c) => c.id === connections.get(p.name))?.status ?? 'missing';
}

const state = (m: Meeting) => ({ start: m.start === undefined ? null : iso(m.start), end: m.end === undefined ? null : iso(m.end), ended: m.ended === true });

async function setLink(id: string, url: string): Promise<void> {
  const changed = await h.pools.migrator.query(`UPDATE bookings SET location = location || jsonb_build_object('videoUrl', $2::text) WHERE id = $1`, [id, url]);
  if (changed.rowCount !== 1) throw new Error('the booking to give another link is missing');
}

describe.each(PROVIDERS)("a booking's meeting at $name", (p) => {
  it('regression: a moved booking keeps its link, and its meeting takes the new start and end', async () => {
    const { booking, meeting, link, day } = await booked(p);
    expect(state(meeting), 'the meeting is made at the booking\'s time').toEqual({ start: iso(booking.start), end: iso(booking.end), ended: false });
    const count = p.meetings().length;
    const moved = await move(booking.id, at(day, '14:00'));
    expect([moved.start, Date.parse(moved.end) - Date.parse(moved.start)], 'the booking moved').toEqual([at(day, '14:00'), 30 * MINUTES]);
    const after = await synced(booking.id, 'the move');
    expect(after.location.videoUrl, 'the booking keeps the link the person already has').toBe(link);
    expect(state(meeting), 'its meeting takes the new start and end').toEqual({ start: iso(moved.start), end: iso(moved.end), ended: false });
    expect([p.meetings().length, await connectionStatus(p)], 'no second meeting is made, and the account stays connected').toEqual([count, 'connected']);
  }, 2 * 60_000);

  it('regression: a cancelled booking has its meeting cancelled and keeps no link', async () => {
    const { booking, meeting } = await booked(p);
    await cancel(booking.id);
    const after = await synced(booking.id, 'the cancel');
    expect([after.status, after.location.videoUrl], 'the cancelled booking keeps no link').toEqual(['cancelled', null]);
    expect(state(meeting).ended, 'its meeting is cancelled at the provider').toBe(true);
    expect(await connectionStatus(p), 'the account stays connected').toBe('connected');
  }, 2 * 60_000);

  it("attack held: a link on another host, carrying the id of another meeting of the same account, moves and cancels nothing at the provider", async () => {
    const victim = await booked(p, '09:00');
    const ours = await booked(p, '11:00');
    const before = state(victim.meeting);
    const times = ['13:00', '15:00', '16:00'];
    const links = p.lookAlikes(victim.meeting);
    for (const [i, url] of links.entries()) {
      await setLink(ours.booking.id, url);
      await move(ours.booking.id, at(ours.day, times[i] ?? '17:00'));
      const after = await synced(ours.booking.id, `the move with ${url}`);
      expect([after.location.videoUrl, state(victim.meeting), p.asked(victim.meeting)], `moved with ${url}: the other meeting is as it was, and never asked for`).toEqual([url, before, 0]);
    }
    await cancel(ours.booking.id);
    await synced(ours.booking.id, 'the cancel');
    expect([state(victim.meeting), p.asked(victim.meeting)], 'cancelled with it: the other meeting is still on, and never asked for').toEqual([before, 0]);
    expect((await read(victim.booking.id)).location.videoUrl, "the other booking keeps its own link").toBe(victim.link);
    expect(await connectionStatus(p), 'the account stays connected').toBe('connected');
  }, 3 * 60_000);

  it('attack held: a meeting already gone at the provider fails neither the move nor the cancel, and the account stays connected', async () => {
    const { booking, meeting, link, day } = await booked(p);
    const held = p.meetings();
    held.splice(held.indexOf(meeting), 1);
    await move(booking.id, at(day, '14:00'));
    const moved = await synced(booking.id, 'the move');
    expect([moved.start, moved.location.videoUrl, await connectionStatus(p)], 'the move is synced, the link kept and the account connected').toEqual([at(day, '14:00'), link, 'connected']);
    await cancel(booking.id);
    const cancelled = await synced(booking.id, 'the cancel');
    expect([cancelled.status, cancelled.location.videoUrl, await connectionStatus(p)], 'the cancel is synced, the link dropped and the account connected').toEqual(['cancelled', null, 'connected']);
    const next = await booked(p, '12:00');
    expect(state(next.meeting).ended, 'the account still makes meetings').toBe(false);
  }, 3 * 60_000);

  it('attack held: a move the provider refuses leaves the link and the connection as they are', async () => {
    const { booking, meeting, link, day } = await booked(p);
    const before = state(meeting);
    const refusing = p.refuseMoves();
    let moved: Booking;
    try {
      await move(booking.id, at(day, '14:00'));
      moved = await synced(booking.id, 'the refused move');
      expect(refusing.refused(), 'the provider was asked to move the meeting, and refused').toBeGreaterThan(0);
    } finally {
      refusing.stop();
    }
    expect([moved.start, moved.location.videoUrl], 'the booking moved and keeps its link').toEqual([at(day, '14:00'), link]);
    expect(state(meeting), 'the meeting is as the provider left it').toEqual(before);
    expect(await connectionStatus(p), 'the account stays connected').toBe('connected');
    const next = await booked(p, '12:00');
    expect(next.link, 'a later booking still gets a link').not.toBe(link);
  }, 3 * 60_000);
});
