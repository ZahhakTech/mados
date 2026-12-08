// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { allDay, calendar, getBooking, unique, type BookingOut } from './attack-calendars.ts';
import { OWNER, bootRecords, ok, rest } from './attack-records.ts';
import { download } from './attack-reporting.ts';
import { draft, key, manual, publish, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
const owner = (): Driver => rest(h, OWNER);
const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);

interface Item {
  id: string;
  series: { id: string; originalDate: string | null } | null;
  display: { start: { date: string } };
}

interface Listed {
  bookings: Item[];
  cursor: string | null;
}

interface Series {
  calendarId: string;
  contactId: string;
  id: string;
  firstDay: string;
  today: string;
}

async function chair(name: string): Promise<string> {
  const room = ok<{ id: string }>(await owner().call('calendars.resources.create', { name: unique('Treatment room'), timeZone: 'UTC', hours: allDay('UTC') }), 'adding a room').id;
  return (await calendar(h, { name: unique(name), timeZone: 'UTC', durationMinutes: 60, resources: { pick: 'all', resourceIds: [room] } }, owner())).id;
}

let made: Promise<Series> | null = null;
function series(): Promise<Series> {
  made ??= (async () => {
    const calendarId = await chair('Harbor Physio weekly session');
    const contactId = ok<{ id: string }>(await owner().call('contacts.create', { firstName: 'Rosa', lastName: 'Delgado', email: `rosa.delgado.${key('m')}@example.com`.toLowerCase() }), 'adding Rosa').id;
    const now = h.clock.now();
    const firstAt = Math.floor(now / HOUR) * HOUR - 21 * DAY;
    const firstDay = dateOf(firstAt);
    const today = dateOf(now);
    const booked = ok<BookingOut>(
      await owner().call('calendars.bookings.create', { calendarId, contactId, start: new Date(firstAt).toISOString(), durationMinutes: 60, recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: firstDay } }),
      'booking the weekly series',
    );
    const todays = booked.occurrences?.find((o) => o.originalDate === today);
    expect({ firstStart: booked.start, today: todays?.state }, 'guard: the series starts three weeks back and has an occurrence booked today').toEqual({ firstStart: new Date(firstAt).toISOString(), today: 'booked' });
    return { calendarId, contactId, id: booked.id, firstDay, today };
  })();
  return made;
}

async function list(input: Record<string, unknown>): Promise<Item[]> {
  const out = ok<Listed>(await owner().call('calendars.bookings.list', { timeZone: 'UTC', limit: 200, ...input }), `listing ${JSON.stringify(input)}`);
  expect(out.cursor, 'guard: one page holds them').toBeNull();
  return out.bookings;
}

function todays(s: Series, items: readonly Item[]): boolean {
  return items.some((b) => {
    if (b.id !== s.id && b.series?.id !== s.id) return false;
    if (b.series === null) return false;
    return b.series.originalDate === null || b.series.originalDate === s.today || b.display.start.date === s.today;
  });
}

describe('A weekly series begun three weeks ago', () => {
  it("regression: the upcoming list with no dates has an item for the series' occurrence today", async () => {
    const s = await series();
    expect({ calendar: todays(s, await list({ filter: 'upcoming', calendarIds: [s.calendarId] })), contact: todays(s, await list({ filter: 'upcoming', contactId: s.contactId })) }).toEqual({ calendar: true, contact: true });
  }, 180_000);

  it("regression: the Day grid for today has an item for the series' occurrence today", async () => {
    const s = await series();
    expect(todays(s, await list({ filter: 'all', view: 'day', from: s.today, to: s.today, calendarIds: [s.calendarId] }))).toBe(true);
  }, 180_000);

  it('regression: Update appointment status in "next" mode finds the series\' next occurrence before a later one-off appointment', async () => {
    const s = await series();
    const other = await chair('Harbor Physio assessment');
    const later = ok<BookingOut>(await owner().call('calendars.bookings.create', { calendarId: other, contactId: s.contactId, start: new Date(Math.floor(h.clock.now() / HOUR) * HOUR + 10 * DAY + 2 * HOUR).toISOString() }), 'booking the later assessment');
    const step: Step = { id: key('appt'), kind: 'appointment-status', appointment: 'next', status: 'confirmed' };
    const wf = await draft(h, manual([step]), owner(), unique('Harbor Physio session confirmations'));
    await publish(owner(), wf.id);
    const enrolled = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [s.contactId] }), 'enrolling Rosa');
    const enrollmentId = enrolled.enrollments[0]?.id ?? '';
    let e: { status: string; log: { stepId: string | null; outcome: string; reason: string | null }[] } = { status: 'active', log: [] };
    for (let i = 0; i < 20 && e.status === 'active'; i++) {
      await h.engine?.settle();
      e = ok(await owner().call('workflows.enrollments.get', { id: enrollmentId }), 'reading the Enrollment');
    }
    const ran = e.log.filter((x) => x.stepId === step.id).at(-1);
    const full = ok<{ status: string; occurrences: { originalDate: string; end: string; status?: string }[] }>(await owner().call('calendars.bookings.get', { id: s.id }), 'reading the series');
    const next = full.occurrences.find((o) => Date.parse(o.end) > h.clock.now())?.originalDate;
    expect(
      { outcome: ran?.outcome, series: full.status, confirmed: full.occurrences.filter((o) => o.status === 'confirmed').map((o) => o.originalDate), later: (await getBooking(h, later.id, owner())).status },
      `the step's log: ${JSON.stringify(e.log)}`,
    ).toEqual({ outcome: 'done', series: 'booked', confirmed: [next], later: 'booked' });
  }, 180_000);

  it("regression: the Appointments list for today's day has no item for the occurrence today of a series begun three weeks ago", async () => {
    const s = await series();
    expect(todays(s, await list({ filter: 'all', view: 'list', from: s.today, to: s.today, calendarIds: [s.calendarId] }))).toBe(true);
  }, 180_000);

  it("regression: Export with today's day as its filter leaves out a series begun three weeks ago, which has an occurrence today", async () => {
    const s = await series();
    const out = ok<{ count: number; fileId: string | null }>(await owner().call('calendars.bookings.export', { filter: 'all', from: s.today, to: s.today, timeZone: 'UTC', calendarIds: [s.calendarId] }), 'exporting today');
    const text = out.fileId ? await download(h, owner(), out.fileId) : '';
    expect(text.includes(s.id)).toBe(true);
  }, 180_000);

  it.todo("Reporting's appointment figures count a weekly series as specified: once at its first start, or once per visit");
});
