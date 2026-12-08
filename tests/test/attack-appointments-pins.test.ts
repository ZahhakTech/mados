// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { ADMIN, book, calendar, freshDay, getBooking, instant, resource, roomCalendar, unique } from './attack-calendars.ts';
import { FILE_SECRET, OWNER, ok, rest } from './attack-records.ts';
import { key, live, manual, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ engine: true, records: { fileSecret: FILE_SECRET }, tools: defaultTools });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const admin = () => rest(h, ADMIN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

async function person(firstName: string, lastName: string): Promise<{ id: string; email: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return { id: ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName, lastName, email }), `adding ${firstName}`).id, email };
}

const statusStep = (status: string): Step => ({ id: key('appt'), kind: 'appointment-status', appointment: 'trigger', status });

async function fromHook(step: Step): Promise<{ id: string; url: string }> {
  const t = { id: key('t'), kind: 'inbound-webhook', options: { mapping: { email: 'email' }, keep: ['bookingId'], mayAddContacts: false, requireSignature: false }, filter: null, start: step.id };
  const made = ok<{ id: string }>(await rest(h).call('workflows.create', { name: unique('Bayside Dental intake form'), type: 'marketing', from: { format: 1, triggers: [t], steps: [{ ...step, next: null }], settings: {} } }), 'making the workflow');
  ok(await rest(h).call('workflows.publish', { id: made.id }), 'publishing it');
  const wf = ok<{ inboundWebhooks: { triggerId: string; url: string | null }[] }>(await rest(h).call('workflows.get', { id: made.id }), 'reading it');
  const url = wf.inboundWebhooks.find((w) => w.triggerId === t.id)?.url;
  if (!url) throw new Error('no inbound webhook address');
  return { id: made.id, url };
}

async function post(hook: { id: string; url: string }, payload: Record<string, unknown>): Promise<string[]> {
  const sent = await h.fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  expect(sent.status, 'guard: the webhook takes the request').toBeLessThan(300);
  for (let i = 0; i < 20; i++) {
    await h.engine?.settle();
    const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM workflow_enrollments WHERE workflow_id = $1 AND status <> 'active'", [hook.id]);
    if ((rows[0]?.n ?? 0) > 0) break;
    await sleep(250);
  }
  const { rows } = await h.pools.admin.query<{ record_id: string }>('SELECT record_id FROM workflow_enrollments WHERE workflow_id = $1', [hook.id]);
  return rows.map((r) => r.record_id);
}

describe('Update appointment status step: only the enrolled Contact', () => {
  it("regression: an inbound webhook naming another Contact's appointment beside Rosa's email cancels that appointment through Rosa's run", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental cleaning'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const theirs = await book(admin(), { calendarId: cal.id, contactId: marcus.id, start: `${freshDay(1)}T10:00:00Z` }, "Marcus's appointment");
    const hook = await fromHook(statusStep('cancelled'));
    expect(await post(hook, { email: rosa.email, bookingId: theirs.id }), 'guard: Rosa, and only Rosa, is enrolled').toEqual([rosa.id]);
    expect((await getBooking(h, theirs.id)).status, "Marcus's appointment is not cancelled by Rosa's run").toBe('booked');
  }, 120_000);

  it("regression: the same with a status: Rosa's run marks Marcus's appointment a no-show", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental scale and polish'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const theirs = await book(admin(), { calendarId: cal.id, contactId: marcus.id, start: `${freshDay(1)}T11:00:00Z` }, "Marcus's appointment");
    const hook = await fromHook(statusStep('no-show'));
    expect(await post(hook, { email: rosa.email, bookingId: theirs.id }), 'guard: Rosa, and only Rosa, is enrolled').toEqual([rosa.id]);
    expect((await getBooking(h, theirs.id)).status, "Marcus's appointment keeps its status").toBe('booked');
  }, 120_000);
});

describe('Book appointment step: a given time', () => {
  it("regression: a given time written another way (a US date, or a date alone) is booked at a time the server's clock picks, not the Calendar's", async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental afternoon'), timeZone: zone }, zone);
    const day = freshDay(2);
    const [y, m, d] = day.split('-');
    const seen: Record<string, string[]> = {};
    for (const given of [`${m}/${d}/${y} 14:00`, day]) {
      const rosa = await person('Rosa', 'Delgado');
      const step: Step = { id: key('book'), kind: 'book-appointment', calendarId: cal.id, when: 'given', start: given };
      const wf = await live(h, manual([step]));
      ok(await rest(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [rosa.id] }), 'enrolling Rosa');
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ start_at: Date }>("SELECT start_at FROM bookings WHERE contact_id = $1 AND status <> 'cancelled'", [rosa.id]);
      seen[given] = rows.map((r) => r.start_at.toISOString());
    }
    const usDate = `${m}/${d}/${y} 14:00`;
    expect({ us: (seen[usDate] ?? []).every((s) => s === instant(day, '14:00', zone)), dateAlone: seen[day] ?? [] }, JSON.stringify(seen)).toEqual({ us: true, dateAlone: [] });
  }, 180_000);
});

describe('appointment.rescheduled webhook event', () => {
  it('regression: a delivery of a move carries the new time but not the time it moved from', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental hygiene'), timeZone: 'UTC' }, 'UTC');
    const hookName = key('moves-');
    const sub = ok<{ id: string }>(await rest(h).call('webhooks.subscriptions.create', { events: ['appointment.rescheduled'], url: h.fakes.hooks.url(hookName) }), 'subscribing');
    try {
      const rosa = await person('Rosa', 'Delgado');
      const day = freshDay(1);
      const booking = await book(admin(), { calendarId: cal.id, contactId: rosa.id, start: `${day}T09:00:00.000Z` }, "Rosa's appointment");
      ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: `${day}T14:00:00.000Z` }), 'moving it to the afternoon');
      for (let i = 0; i < 40 && h.fakes.hooks.received(hookName).length === 0; i++) {
        await h.engine?.settle();
        await sleep(200);
      }
      const body = h.fakes.hooks.received(hookName)[0]?.body ?? '{}';
      const times = new Set([...body.matchAll(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g)].map((x) => Date.parse(x[0])));
      expect({ to: times.has(Date.parse(`${day}T14:00:00Z`)), from: times.has(Date.parse(`${day}T09:00:00Z`)) }, body.slice(0, 800)).toEqual({ to: true, from: true });
    } finally {
      await rest(h).call('webhooks.subscriptions.delete', { id: sub.id });
    }
  }, 120_000);
});

describe('Appointment report: figures against the table', () => {
  it('regression: an appointment that starts the evening before and runs past midnight is listed and exported for the day but not counted in its figures', async () => {
    const room = await resource(h, 'UTC');
    const cal = (await calendar(h, { name: unique('Bayside Dental late clinic'), timeZone: 'UTC', durationMinutes: 60, resources: { pick: 'all', resourceIds: [room] } })).id;
    const day = freshDay(2);
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    await book(admin(), { calendarId: cal, contactId: rosa.id, start: `${addDays(day, -1)}T23:30:00Z` }, 'the late appointment');
    await book(admin(), { calendarId: cal, contactId: marcus.id, start: `${day}T10:00:00Z` }, 'the day appointment');
    const query = (from: string, days: number) =>
      rest(h).call('metrics.query', { metric: 'calendars.bookings', period: { from: `${from}T00:00:00.000Z`, to: `${addDays(from, days)}T00:00:00.000Z` }, timeZone: 'UTC', dateBy: 'appointment', filter: { field: 'calendarId', op: 'is', value: cal } });
    for (let i = 0; i < 60; i++) {
      const both = ok<{ total: { value: number | null } }>(await query(addDays(day, -1), 2), 'two days');
      if (both.total.value === 2) break;
      await sleep(250);
    }
    const figure = ok<{ total: { value: number | null } }>(await query(day, 1), 'the day').total.value;
    const table = ok<{ bookings: unknown[] }>(await rest(h).call('calendars.bookings.list', { filter: 'all', from: day, to: day, dateBy: 'appointment', timeZone: 'UTC', calendarIds: [cal] }), 'the table').bookings.length;
    const exported = ok<{ count: number }>(await rest(h).call('calendars.bookings.export', { filter: 'all', from: day, to: day, dateBy: 'appointment', timeZone: 'UTC', calendarIds: [cal] }), 'the export').count;
    expect({ figure, table, exported }).toEqual({ figure: table, table, exported: table });
  }, 120_000);
});
