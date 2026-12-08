// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolError, type AnyTool } from '@mados/tools';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { ADMIN, allDay, book, calendar, freshDay, getBooking, instant, liveRowsHolding, resource, roomCalendar, said, unique, type BookingOut } from './attack-calendars.ts';
import { FILE_SECRET, OWNER, asRole, code, ok, rest } from './attack-records.ts';
import { draft, key, live, manual, role, type Step } from './attack-workflows.ts';
import { fund } from './attack-email.ts';

let h: Harness;
let updateFails = 0;

function flaky(tool: AnyTool): AnyTool {
  if (tool.name !== 'calendars.bookings.update') return tool;
  const run = tool.handler.bind(tool);
  const handler: AnyTool['handler'] = (input, context) => {
    if (updateFails > 0) {
      updateFails--;
      return Promise.reject(new ToolError({ code: 'quota_exceeded', message: 'Bayside Dental’s calendar is busy, try again in a second.', retryAfterSeconds: 1 }));
    }
    return run(input, context);
  };
  return { ...tool, handler };
}

beforeAll(async () => {
  h = await boot({ engine: true, records: { fileSecret: FILE_SECRET }, tools: (deps) => defaultTools(deps).map(flaky) });
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const admin = (sub = 'Acme') => rest(h, sub === 'Acme' ? ADMIN : `${sub} Admin`, sub);

interface Logged {
  id: string;
  status: string;
  log: { stepId: string | null; outcome: string; reason: string | null; output: unknown }[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, sub = 'Acme'): Promise<string> {
  const email = `${firstName}.${lastName}.${key('m')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER, sub).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

const bookStep = (calendarId: string, extra: Record<string, unknown> = {}): Step => ({ id: key('book'), kind: 'book-appointment', calendarId, ...extra });
const statusStep = (status: string, extra: Record<string, unknown> = {}): Step => ({ id: key('appt'), kind: 'appointment-status', status, ...extra });

async function runThrough(workflowId: string, contactIds: string[]): Promise<Logged[]> {
  const out = ok<{ enrollments: { id: string }[] }>(await rest(h).call('workflows.enrol', { workflowId, recordIds: contactIds }), 'enrolling');
  await h.engine?.settle();
  const read = async () => Promise.all(out.enrollments.map(async (e) => ok<Logged>(await rest(h).call('workflows.enrollments.get', { id: e.id }), 'reading the Enrollment')));
  for (let i = 0; i < 20; i++) {
    const all = await read();
    if (all.every((e) => e.status !== 'active')) return all;
    await h.engine?.settle();
  }
  return read();
}

const stepOf = (e: Logged, step: Step) => e.log.filter((x) => x.stepId === step.id).at(-1);

async function bookingsOf(contactId: string): Promise<{ id: string; start: string; status: string; calendar_id: string; source: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; start_at: Date; status: string; calendar_id: string; source: string | null }>(
    "SELECT id, start_at, status, calendar_id, source FROM bookings WHERE contact_id = $1 AND status <> 'cancelled' ORDER BY start_at",
    [contactId],
  );
  return rows.map((r) => ({ id: r.id, start: r.start_at.toISOString(), status: r.status, calendar_id: r.calendar_id, source: r.source }));
}

const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${String(e.error)}`);

describe('Book appointment step', () => {
  it("books the enrolled Contact at the Calendar's next open time, as the workflow", async () => {
    const errors = h.unexpectedErrors.length;
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental check-up'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const step = bookStep(cal.id);
    const wf = await live(h, manual([step]));
    const before = h.clock.now();
    const [e] = await runThrough(wf.id, [rosa]);
    const mine = await bookingsOf(rosa);
    expect({ outcome: e && stepOf(e, step)?.outcome, booked: mine.length, source: mine[0]?.source, calendar: mine[0]?.calendar_id }, `the step's log: ${JSON.stringify(e?.log)}`).toEqual({ outcome: 'done', booked: 1, source: 'workflow', calendar: cal.id });
    const start = Date.parse(mine[0]?.start ?? '');
    expect(start > before && start <= Math.ceil(h.clock.now() / (30 * MINUTE)) * 30 * MINUTE + 30 * MINUTE, `booked at ${mine[0]?.start}, ran at ${new Date(before).toISOString()}`).toBe(true);
    expect(internals(errors)).toEqual([]);
  }, 120_000);

  it('many Contacts enrolled at once on a one-chair Calendar each get a time of their own, none booked twice', async () => {
    const { cal, room } = await roomCalendar(h, { name: unique('Bayside Dental hygiene chair'), timeZone: 'UTC' }, 'UTC');
    const people: string[] = [];
    for (const name of ['Rosa', 'Marcus', 'Priya', 'Tomás', 'Hana', 'Owen']) people.push(await person(name, 'Bayside'));
    const step = bookStep(cal.id);
    const wf = await live(h, manual([step]));
    const enrolments = await runThrough(wf.id, people);
    const starts: string[] = [];
    for (const p of people) for (const b of await bookingsOf(p)) starts.push(b.start);
    const overlapping: number[] = [];
    for (const s of starts) overlapping.push((await liveRowsHolding(h, { resourceIds: [room] }, s, new Date(Date.parse(s) + 30 * MINUTE).toISOString())).length);
    expect(
      { outcomes: enrolments.map((e) => stepOf(e, step)?.outcome), booked: starts.length, distinct: new Set(starts).size, heldOnce: overlapping.every((n) => n === 1) },
      `outcomes: ${enrolments.map((e) => `${stepOf(e, step)?.outcome}: ${stepOf(e, step)?.reason}`).join(' | ')}`,
    ).toEqual({ outcomes: people.map(() => 'done'), booked: 6, distinct: 6, heldOnce: true });
  }, 180_000);

  it('books the enrolled Contact only, whatever Contact the step names beside its own fields', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental whitening'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const step = { ...bookStep(cal.id, { when: 'given', start: `${freshDay(1)}T10:00:00Z` }), contactId: marcus };
    const made = await rest(h).call('workflows.create', { name: unique('Bayside Dental recall'), type: 'marketing', from: manual([step]) });
    if (!made.ok) return;
    const published = await rest(h).call('workflows.publish', { id: (made.data as { id: string }).id });
    if (!published.ok) return;
    await runThrough((made.data as { id: string }).id, [rosa]);
    expect({ rosa: (await bookingsOf(rosa)).length, marcus: (await bookingsOf(marcus)).length }).toEqual({ rosa: 1, marcus: 0 });
  }, 120_000);

  it("a Calendar of another Sub-account can't be published in a booking or a status step", async () => {
    const birch = await calendar(h, { name: unique('Birch Family Dentistry') }, admin('Birch'));
    for (const step of [bookStep(birch.id), statusStep('confirmed', { appointment: 'next', calendarId: birch.id })]) {
      const wf = await draft(h, manual([step]));
      const out = await rest(h).call('workflows.publish', { id: wf.id });
      expect({ kind: step.kind, code: code(out) }, said(out)).toEqual({ kind: step.kind, code: 'invalid_input' });
      expect(JSON.stringify(out.ok ? {} : out.error)).toMatch(/calendarId/);
    }
  }, 120_000);

  it('a publisher without edit in Calendars may publish a plain booking but not one that sets a status, nor a status step', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental consult'), timeZone: 'UTC' }, 'UTC');
    const spec = role({ calendars: ['view', 'create'] });
    await asRole(h, 'Kim', spec, async () => {
      const kim = rest(h, 'Kim');
      const plain = await draft(h, manual([bookStep(cal.id)]), kim);
      const guard = await kim.call('workflows.publish', { id: plain.id });
      expect(code(guard), `guard: Kim, with create in Calendars, publishes a plain booking: ${said(guard)}`).toBe('ok');
      for (const step of [bookStep(cal.id, { status: 'confirmed' }), bookStep(cal.id, { status: 'Showed' }), statusStep('no-show', { appointment: 'next' }), statusStep('cancelled')]) {
        const wf = await draft(h, manual([step]), kim);
        const out = await kim.call('workflows.publish', { id: wf.id });
        expect({ step: `${step.kind} ${String(step['status'])}`, code: code(out) }, said(out)).toEqual({ step: `${step.kind} ${String(step['status'])}`, code: 'forbidden' });
      }
    });
  }, 180_000);

  it('a given time that falls in the clocks going forward is refused, not shifted, in London and New York', async () => {
    const errors = h.unexpectedErrors.length;
    for (const [zone, local] of [['Europe/London', '2027-03-28 01:30'], ['America/New_York', '2027-03-14T02:30']] as const) {
      const { cal } = await roomCalendar(h, { name: unique('Bayside Dental early'), timeZone: zone }, zone);
      const rosa = await person('Rosa', 'Delgado');
      const step = bookStep(cal.id, { when: 'given', start: local });
      const wf = await live(h, manual([step]));
      const [e] = await runThrough(wf.id, [rosa]);
      const logged = e ? stepOf(e, step) : undefined;
      expect({ zone, booked: await bookingsOf(rosa), ended: logged?.outcome === 'done' ? 'done' : 'not booked' }, `the step: ${JSON.stringify(logged)}`).toEqual({ zone, booked: [], ended: 'not booked' });
      expect(logged?.reason ?? '', 'it says the time does not exist then').toMatch(/does not exist|clocks change/i);
    }
    expect(internals(errors)).toEqual([]);
  }, 180_000);

  it("a given time with no zone is booked on the Calendar's clock", async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental evening'), timeZone: zone }, zone);
    const rosa = await person('Rosa', 'Delgado');
    const day = freshDay(2);
    const step = bookStep(cal.id, { when: 'given', start: `${day} 14:00` });
    const wf = await live(h, manual([step]));
    await runThrough(wf.id, [rosa]);
    expect((await bookingsOf(rosa)).map((b) => b.start)).toEqual([instant(day, '14:00', zone)]);
  }, 120_000);

  it('no open time in the next 60 days ends the step saying so, with no booking and no crash', async () => {
    const errors = h.unexpectedErrors.length;
    const far = new Date(h.clock.now() + 90 * 86_400_000).toISOString().slice(0, 10);
    const room = await resource(h, 'UTC', { ...allDay('UTC'), weekly: [], exceptions: [{ date: far, windows: [{ opens: '09:00', closes: '17:00' }] }] });
    const cal = await calendar(h, { name: unique('Bayside Dental surgery'), timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } });
    const rosa = await person('Rosa', 'Delgado');
    const step = bookStep(cal.id);
    const after = { id: key('note'), kind: 'note', body: 'Call Rosa to find a time' } as Step;
    const wf = await live(h, manual([step, after]));
    const [e] = await runThrough(wf.id, [rosa]);
    const logged = e ? stepOf(e, step) : undefined;
    expect({ outcome: logged?.outcome, booked: (await bookingsOf(rosa)).length, wentOn: e ? stepOf(e, after)?.outcome : undefined, status: e?.status }, JSON.stringify(e?.log)).toEqual({ outcome: 'skipped', booked: 0, wentOn: 'done', status: 'finished' });
    expect(logged?.reason ?? '').toMatch(/no open time/i);
    expect(internals(errors)).toEqual([]);
  }, 120_000);

  it('a step that sets a status, tried again after its status change failed, books once', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental crown fit'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const step = bookStep(cal.id, { status: 'confirmed' });
    const wf = await live(h, manual([step]));
    updateFails = 1;
    try {
      const out = ok<{ enrollments: { id: string }[] }>(await rest(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [rosa] }), 'enrolling');
      await h.engine?.settle();
      for (let i = 0; i < 6 && (await bookingsOf(rosa)).every((b) => b.status !== 'confirmed'); i++) await h.engine?.advance(5 * MINUTE);
      const e = ok<Logged>(await rest(h).call('workflows.enrollments.get', { id: out.enrollments[0]?.id ?? '' }), 'reading the Enrollment');
      expect({ left: updateFails, bookings: (await bookingsOf(rosa)).map((b) => b.status), outcome: stepOf(e, step)?.outcome }, JSON.stringify(e.log)).toEqual({ left: 0, bookings: ['confirmed'], outcome: 'done' });
    } finally {
      updateFails = 0;
    }
  }, 180_000);
});

async function fromHook(steps: Step[], keep: string[]): Promise<{ id: string; url: string } | null> {
  const t = { id: key('t'), kind: 'inbound-webhook', options: { mapping: { email: 'email' }, keep, mayAddContacts: false, requireSignature: false }, filter: null, start: steps[0]?.id ?? null };
  const linked = steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
  const made = ok<{ id: string }>(await rest(h).call('workflows.create', { name: unique('Bayside Dental intake'), type: 'marketing', from: { format: 1, triggers: [t], steps: linked, settings: {} } }), 'making the workflow');
  const published = await rest(h).call('workflows.publish', { id: made.id });
  if (!published.ok) return null;
  const wf = ok<{ inboundWebhooks: { triggerId: string; url: string | null }[] }>(await rest(h).call('workflows.get', { id: made.id }), 'reading the workflow');
  const url = wf.inboundWebhooks.find((w) => w.triggerId === t.id)?.url;
  if (!url) throw new Error('no inbound webhook address');
  return { id: made.id, url };
}

async function emailOf(contactId: string): Promise<string> {
  return ok<{ email: string }>(await rest(h).call('contacts.get', { id: contactId }), 'reading the Contact').email;
}

async function toldWithin(contactIds: string[], since: Date): Promise<string[]> {
  let told: string[] = [];
  for (let i = 0; i < 30; i++) {
    const { rows } = await h.pools.admin.query<{ contact_id: string }>(
      "SELECT DISTINCT contact_id FROM messages WHERE contact_id = ANY ($1::uuid[]) AND created_at >= $2 AND status NOT IN ('cancelled') AND body LIKE '%is cancelled.%'",
      [contactIds, since],
    );
    told = rows.map((r) => r.contact_id);
    if (told.length > 0) {
      await h.engine?.settle();
      const again = await h.pools.admin.query<{ contact_id: string }>("SELECT DISTINCT contact_id FROM messages WHERE contact_id = ANY ($1::uuid[]) AND created_at >= $2 AND status NOT IN ('cancelled') AND body LIKE '%is cancelled.%'", [contactIds, since]);
      return again.rows.map((r) => r.contact_id).sort();
    }
    await h.engine?.settle();
    await new Promise((r) => setTimeout(r, 250));
  }
  return told;
}

describe('Update appointment status step', () => {
  it('an appointment of another Sub-account named by an inbound webhook is not touched', async () => {
    const room = await resource(h, 'UTC', allDay('UTC'), admin('Birch'));
    const cal = await calendar(h, { name: unique('Birch Family Dentistry'), timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } }, admin('Birch'));
    const elsewhere = await person('Hana', 'Mori', {}, 'Birch');
    const theirs = await book(admin('Birch'), { calendarId: cal.id, contactId: elsewhere, start: `${freshDay(1)}T12:00:00Z` }, "Hana's appointment in Birch");
    const rosa = await person('Rosa', 'Delgado');
    const hook = await fromHook([statusStep('cancelled', { appointment: 'trigger' })], ['bookingId']);
    if (hook === null) return;
    await h.fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: await emailOf(rosa), bookingId: theirs.id }) });
    await h.engine?.settle();
    await new Promise((r) => setTimeout(r, 1_000));
    await h.engine?.settle();
    expect((await getBooking(h, theirs.id, admin('Birch'))).status).toBe('booked');
  }, 120_000);

  it("'next' picks the Contact's soonest appointment by the clock, across Calendars in other zones, and no one else's", async () => {
    const auckland = await roomCalendar(h, { name: unique('Bayside Dental Auckland') }, 'Pacific/Auckland');
    const la = await roomCalendar(h, { name: unique('Bayside Dental Los Angeles') }, 'America/Los_Angeles');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const day = freshDay(3);
    const dayBefore = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const soonest = await book(admin(), { calendarId: auckland.cal.id, contactId: rosa, local: { date: day, time: '04:00' } }, 'Rosa in Auckland');
    const later = await book(admin(), { calendarId: la.cal.id, contactId: rosa, local: { date: dayBefore, time: '10:00' } }, 'Rosa in Los Angeles');
    expect(Date.parse(soonest.start) < Date.parse(later.start), `guard: ${soonest.start} before ${later.start}`).toBe(true);
    const others = await book(admin(), { calendarId: auckland.cal.id, contactId: marcus, start: new Date(Date.parse(soonest.start) - 60 * MINUTE).toISOString() }, "Marcus's earlier appointment");
    const step = statusStep('confirmed', { appointment: 'next' });
    const wf = await live(h, manual([step]));
    await runThrough(wf.id, [rosa]);
    expect({ soonest: (await getBooking(h, soonest.id)).status, later: (await getBooking(h, later.id)).status, others: (await getBooking(h, others.id)).status }).toEqual({ soonest: 'confirmed', later: 'booked', others: 'booked' });
    const onLa = statusStep('showed', { appointment: 'next', calendarId: la.cal.id });
    const wf2 = await live(h, manual([onLa]));
    await runThrough(wf2.id, [rosa]);
    expect({ soonest: (await getBooking(h, soonest.id)).status, later: (await getBooking(h, later.id)).status }).toEqual({ soonest: 'confirmed', later: 'showed' });
  }, 180_000);

  it("cancelling through the step cancels the Contact's own appointment and tells that Contact alone, not a family member sharing the address", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental family visit'), timeZone: 'UTC' }, 'UTC');
    const shared = `delgado.family.${key('f')}@example.com`;
    const rosa = await person('Rosa', 'Delgado', { email: shared });
    const luis = await person('Luis', 'Delgado', { email: shared });
    const hers = await book(admin(), { calendarId: cal.id, contactId: rosa, start: `${freshDay(1)}T09:00:00Z` }, "Rosa's appointment");
    const his = await book(admin(), { calendarId: cal.id, contactId: luis, start: `${freshDay(1)}T09:30:00Z` }, "Luis's appointment");
    await fund(h);
    const owen = await person('Owen', 'Hart');
    const owens = await book(admin(), { calendarId: cal.id, contactId: owen, start: `${freshDay(1)}T10:00:00Z` }, "Owen's appointment");
    const guardSince = new Date(Date.now() - 5_000);
    ok(await admin().call('calendars.bookings.cancel', { id: owens.id }), "cancelling Owen's appointment");
    expect(await toldWithin([owen], guardSince), "guard: staff cancelling Owen's appointment tells Owen").toEqual([owen]);
    const since = new Date(Date.now() - 5_000);
    const step = statusStep('cancelled', { appointment: 'next' });
    const wf = await live(h, manual([step]));
    await runThrough(wf.id, [rosa]);
    await h.engine?.settle();
    expect({ hers: (await getBooking(h, hers.id)).status, his: (await getBooking(h, his.id)).status }).toEqual({ hers: 'cancelled', his: 'booked' });
    const told = await toldWithin([rosa, luis], since);
    expect({ rosaTold: told.includes(rosa), luisTold: told.includes(luis) }, `messages to ${JSON.stringify(told)}`).toEqual({ rosaTold: true, luisTold: false });
  }, 180_000);
});

export type { BookingOut };
