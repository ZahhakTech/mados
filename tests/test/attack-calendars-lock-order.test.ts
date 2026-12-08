// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { HarnessBrowser } from '../src/browser.ts';
import type { EmailMessage } from '../src/fakes.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { holdWrite } from '../src/hold.ts';
import { deadlocksAtStart, settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { ADMIN, BRAND, OWNER, allDay, code, freshDay, instant, ok, rest, said, userId, type BookingOut, type CalendarOut } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';
import { fund } from './attack-email.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
  ok(await rest(h, ADMIN).call('calendars.schedules.set', { userId: userId(h, 'Kim'), hours: allDay('UTC') }), "setting Kim's hours");
}, 10 * 60_000);
afterAll(async () => {
  if (h) tally.natural['deadlocks broken in the whole file'] = String(await deadlocks());
  console.log(`LOCK-ORDER ${JSON.stringify(tally)}`);
  await h?.close();
});

const LONG = 8 * 60_000;
const LONDON = 'Europe/London';
const VISITOR = 'visitor';
const ROUNDS = 4;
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
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`;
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

async function workshop(name: string, seats: number): Promise<CalendarOut> {
  return ok<CalendarOut>(
    await rest(h, ADMIN).call('calendars.create', {
      name,
      timeZone: 'UTC',
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      noticeMinutes: 0,
      windowDays: 1500,
      seats,
      hours: allDay('UTC'),
      assignment: { mode: 'one', userIds: [userId(h, 'Kim')], bookerPicks: false },
    }),
    `adding the class ${name}`,
  );
}

const freshStart = () => instant(freshDay(), '10:00', LONDON);

let plans: { id: string; stages: { id: string }[] } | null = null;
async function treatmentPlans(): Promise<{ id: string; stageId: string }> {
  if (!plans) {
    plans = ok<{ id: string; stages: { id: string }[] }>(
      await rest(h, OWNER).call('pipelines.create', { name: `Bayside Dental treatment plans ${TAG}`, stages: [{ name: 'Consultation' }, { name: 'Plan sent' }, { name: 'Accepted' }] }),
      'making the treatment plans pipeline',
    );
  }
  const stageId = plans.stages[0]?.id;
  if (!stageId) throw new Error('the pipeline has no stage');
  return { id: plans.id, stageId };
}

const PLANS = ['Invisalign', 'Two implants', 'Full mouth restoration', 'Veneers, upper arch', 'Crown and bridge'];
let planned = 0;

async function plan(who: Patient): Promise<string> {
  const p = await treatmentPlans();
  const name = `${PLANS[planned++ % PLANS.length]} for ${who.firstName} ${who.lastName}`;
  return ok<{ id: string }>(await rest(h, OWNER).call('opportunities.create', { name, pipelineId: p.id, stageId: p.stageId, contactId: who.id }), `adding ${name}`).id;
}

async function patientWithPlan(order: 'below' | 'above'): Promise<{ who: Patient; opportunityId: string }> {
  if (order === 'above') {
    const who = await patient();
    return { who, opportunityId: await plan(who) };
  }
  const walkIn = await patient();
  const opportunityId = await plan(walkIn);
  const who = await patient();
  ok(await rest(h, OWNER).call('opportunities.update', { id: opportunityId, contactId: who.id }), 'moving the plan to the patient');
  return { who, opportunityId };
}

async function preview(keep: Patient, merged: Patient): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('contacts.merge.preview', { keepId: keep.id, mergeId: merged.id }), 'previewing the merge').id;
}

async function linkTo(calendarId: string, who: Patient): Promise<string> {
  return ok<{ token: string }>(await rest(h, ADMIN).call('calendars.links.create', { calendarId, contactId: who.id }), 'making a one-time link').token;
}

async function inStep<T>(fn: () => Promise<T>): Promise<T> {
  ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners in step');
  try {
    return await fn();
  } finally {
    ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners back to the default');
  }
}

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
      tally.natural[`gave way: ${what}`] = String(Number(tally.natural[`gave way: ${what}`] ?? 0) + 1);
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

async function waitersReach(n: number, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await lockWaits()) >= n) return true;
    await pause(20);
  }
  return false;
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
  return { first: await one, second: await two, waited };
}

async function deadlocks(): Promise<number> {
  return deadlocksAtStart(h);
}

async function deadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}

async function queuedOn(recordId: string, first: Call, second: Call): Promise<{ first: Outcome; second: Outcome; queued: boolean; deadlocks: number }> {
  const broken = await deadlocks();
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-lock-order' });
  admin.on('error', () => undefined);
  await admin.connect();
  const send = async (): Promise<{ one: Promise<Outcome>; two: Promise<Outcome>; queued: boolean }> => {
    await admin.query('BEGIN');
    await admin.query('SELECT id FROM records WHERE id = $1 FOR UPDATE', [recordId]);
    const base = await lockWaits();
    const one = as(first.who).call(first.tool, first.input);
    const firstWaits = await waitersReach(base + 1);
    const two = as(second.who).call(second.tool, second.input);
    return { one, two, queued: firstWaits && (await waitersReach(base + 2)) };
  };
  let sent: Awaited<ReturnType<typeof send>>;
  try {
    sent = await send();
  } finally {
    await admin.query('COMMIT').catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  const answers = { first: await sent.one, second: await sent.two };
  const queued = sent.queued;
  return { ...answers, queued, deadlocks: await deadlocksSince(broken) };
}

interface Stored {
  id: string;
  contact_id: string;
  status: string;
  title: string | null;
  seats: number;
  guests: { name: string; email: string }[];
  deleted_at: Date | null;
  version: number;
}

const STORED = `SELECT b.id, b.contact_id, b.status, b.title, b.seats, b.guests, r.deleted_at, r.version::int AS version
  FROM bookings b JOIN records r ON r.sub_account_id = b.sub_account_id AND r.id = b.id`;

async function bookingsOf(contactIds: readonly string[]): Promise<Stored[]> {
  return (await h.pools.admin.query<Stored>(`${STORED} WHERE b.contact_id = ANY ($1::uuid[]) ORDER BY b.id`, [[...contactIds]])).rows;
}

async function bookingRow(id: string): Promise<Stored | null> {
  return (await h.pools.admin.query<Stored>(`${STORED} WHERE b.id = $1`, [id])).rows[0] ?? null;
}

async function linkedOpportunities(bookingId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ other: string }>(
    `SELECT CASE WHEN l.from_id = $1 THEN l.to_id ELSE l.from_id END AS other
       FROM record_links l JOIN records r ON r.id = CASE WHEN l.from_id = $1 THEN l.to_id ELSE l.from_id END
      WHERE (l.from_id = $1 OR l.to_id = $1) AND l.deleted_at IS NULL AND r.kind = 'opportunity' ORDER BY 1`,
    [bookingId],
  );
  return rows.map((r) => r.other);
}

async function opportunityRow(id: string): Promise<{ contact: string | null; trashed: boolean }> {
  const { rows } = await h.pools.admin.query<{ contact_id: string | null; deleted_at: Date | null }>(
    'SELECT o.contact_id, r.deleted_at FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id WHERE o.id = $1',
    [id],
  );
  const row = rows[0];
  return { contact: row?.contact_id ?? null, trashed: row ? row.deleted_at !== null : false };
}

async function contactTrashedAt(id: string): Promise<Date | null> {
  return (await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id])).rows[0]?.deleted_at ?? null;
}

const booking = (outcome: Outcome) => (outcome.ok ? (outcome.data as Partial<BookingOut> & { id: string }) : null);

async function mergeLeftItRight(what: string, outcome: Outcome, keep: Patient, merged: Patient, opportunityId: string, allowed: readonly string[] = ['ok', 'not_found']): Promise<string> {
  expect(allowed, `${what}: ${said(outcome)}`).toContain(code(outcome));
  const made = booking(outcome);
  if (made) {
    const row = await bookingRow(made.id);
    expect({ what, contact: row?.contact_id, inTheTrash: row?.deleted_at ?? null, linked: await linkedOpportunities(made.id) }).toEqual({
      what,
      contact: keep.id,
      inTheTrash: null,
      linked: [opportunityId],
    });
  }
  expect({ what, onMerged: await bookingsOf([merged.id]), mergedInTheTrash: (await contactTrashedAt(merged.id)) !== null, keptLive: await contactTrashedAt(keep.id), plan: await opportunityRow(opportunityId) }).toEqual({
    what,
    onMerged: [],
    mergedInTheTrash: true,
    keptLive: null,
    plan: { contact: keep.id, trashed: false },
  });
  return code(outcome);
}

describe('a booking by contactId with its Opportunity as the Contact is merged into another', () => {
  for (const settings of ['default owners', 'owners in step'] as const) {
    for (const order of ['below', 'above'] as const) {
      it(`fired at once (${settings}, the Opportunity's id ${order} the Contact's): the merge applies, the booking is on the kept Contact linked to its Opportunity or refused as not found, nothing on the merged Contact`, async () => {
        const run = async () => {
          const cal = await surgery(`Bayside Dental treatment start ${settings} ${order}`);
          const seen: string[] = [];
          for (let round = 0; round < ROUNDS; round++) {
            const keep = await patient();
            const { who: merged, opportunityId } = await patientWithPlan(order);
            expect(order === 'below' ? opportunityId < merged.id : opportunityId > merged.id).toBe(true);
            const previewId = await preview(keep, merged);
            const [a, b] = offsets(round);
            const [applied, booked] = await burst(`merge against a booking with an Opportunity (${settings}, ${order})`, [
              call(OWNER, 'contacts.merge.apply', { previewId }, a),
              call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged.id, start: freshStart(), opportunityId }, b),
            ]);
            expect(code(applied as Outcome), said(applied as Outcome)).toBe('ok');
            seen.push(await mergeLeftItRight(`round ${round}`, booked as Outcome, keep, merged, opportunityId));
          }
          tally.natural[`merge against a booking with an Opportunity (${settings}, ${order})`] = JSON.stringify(seen);
        };
        if (settings === 'owners in step') await inStep(run);
        else await run();
      }, LONG);
    }
  }

  it('driven both ways (default owners): a merge waits for a booking that holds the Contact and its Opportunity and carries both over; a booking that meets a merge under way waits, then finds the Contact gone', async () => {
    const cal = await surgery('Bayside Dental implant placement');

    const keep = await patient();
    const { who: merged, opportunityId } = await patientWithPlan('below');
    const previewId = await preview(keep, merged);
    const bookingFirst = await parked(
      { table: 'bookings', match: { contact_id: merged.id } },
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged.id, start: freshStart(), opportunityId }),
      call(OWNER, 'contacts.merge.apply', { previewId }),
    );
    expect({ waited: bookingFirst.waited, booked: code(bookingFirst.first), merged: code(bookingFirst.second) }, `${said(bookingFirst.first)} / ${said(bookingFirst.second)}`).toEqual({ waited: true, booked: 'ok', merged: 'ok' });
    await mergeLeftItRight('the booking first', bookingFirst.first, keep, merged, opportunityId);

    const keep2 = await patient();
    const { who: merged2, opportunityId: plan2 } = await patientWithPlan('above');
    const preview2 = await preview(keep2, merged2);
    const mergeFirst = await parked(
      { table: 'opportunities', match: { id: plan2 } },
      call(OWNER, 'contacts.merge.apply', { previewId: preview2 }),
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged2.id, start: freshStart(), opportunityId: plan2 }),
    );
    expect({ waited: mergeFirst.waited, merged: code(mergeFirst.first), booked: code(mergeFirst.second) }, `${said(mergeFirst.first)} / ${said(mergeFirst.second)}`).toEqual({ waited: true, merged: 'ok', booked: 'not_found' });
    await mergeLeftItRight('the merge first', mergeFirst.second, keep2, merged2, plan2);
  }, LONG);

  for (const settings of ['default owners', 'owners in step'] as const) {
    const under = <T>(fn: () => Promise<T>) => (settings === 'owners in step' ? inStep(fn) : fn());
    for (const order of ['below', 'above'] as const) {
      it(`regression: driven (${settings}, the Opportunity's id ${order} the merged Contact's): a merge queued ahead of a booking on the Opportunity: both answered, no deadlock broken`, async () => {
        await under(async () => {
          const cal = await surgery(`Bayside Dental bridge fitting ${settings} ${order}`);
          const keep = await patient();
          const { who: merged, opportunityId } = await patientWithPlan(order);
          const previewId = await preview(keep, merged);
          const met = await queuedOn(
            opportunityId,
            call(OWNER, 'contacts.merge.apply', { previewId }),
            call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: merged.id, start: freshStart(), opportunityId }),
          );
          tally.natural[`merge queued ahead of a booking of the merged Contact, ${settings}, ${order}`] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), booking: code(met.second) });
          await mergeLeftItRight('queued', met.second, keep, merged, opportunityId);
          expect({ queued: met.queued, merge: code(met.first), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', deadlocks: 0 });
        });
      }, LONG);

      it(`regression: driven (${settings}, the Opportunity's id ${order} the kept Contact's): a merge queued ahead of a booking of the kept Contact on its Opportunity: both ok, the booking linked, no deadlock broken`, async () => {
        await under(async () => {
          const cal = await surgery(`Bayside Dental veneer fitting ${settings} ${order}`);
          const { who: keep, opportunityId } = await patientWithPlan(order);
          const merged = await patient();
          const previewId = await preview(keep, merged);
          const met = await queuedOn(
            settings === 'owners in step' ? opportunityId : keep.id,
            call(OWNER, 'contacts.merge.apply', { previewId }),
            call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: keep.id, start: freshStart(), opportunityId }),
          );
          tally.natural[`merge queued ahead of a booking of the kept Contact, ${settings}, ${order}`] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), booking: code(met.second) });
          await mergeLeftItRight('queued', met.second, keep, merged, opportunityId, ['ok']);
          expect({ queued: met.queued, merge: code(met.first), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', deadlocks: 0 });
        });
      }, LONG);

      it(`driven (${settings}, the Opportunity's id ${order} the Contact's, a typed person): a merge queued ahead of a booking by the merged Contact's email: both answered, no deadlock broken`, async () => {
        await under(async () => {
          const cal = await surgery(`Bayside Dental onlay fitting ${settings} ${order}`);
          const keep = await patient();
          const { who: merged, opportunityId } = await patientWithPlan(order);
          const previewId = await preview(keep, merged);
          const met = await queuedOn(
            opportunityId,
            call(OWNER, 'contacts.merge.apply', { previewId }),
            call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, person: { firstName: merged.firstName, lastName: merged.lastName, email: merged.email }, start: freshStart(), opportunityId }),
          );
          tally.natural[`merge queued ahead of a typed person's booking, ${settings}, ${order}`] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), booking: said(met.second).slice(0, 200) });
          await mergeLeftItRight('queued', met.second, keep, merged, opportunityId, ['ok', 'not_found', 'invalid_input']);
          expect({ queued: met.queued, merge: code(met.first), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', deadlocks: 0 });
        });
      }, LONG);
    }
  }
});

describe('a booking with an Opportunity as the Opportunity is deleted or moved to another Contact', () => {
  it("another Contact's Opportunity is refused at opportunityId with the error calendars.bookings.update gives, before the time is checked, and nothing is written", async () => {
    const cal = await surgery('Bayside Dental consultation');
    const who = await patient();
    const other = await patient();
    const theirs = await plan(other);
    const start = freshStart();
    const made = ok<BookingOut>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start }), 'booking the patient');
    const viaUpdate = await rest(h, ADMIN).call('calendars.bookings.update', { id: made.id, opportunityId: theirs });
    const taken = await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start, opportunityId: theirs });
    const free = await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), opportunityId: theirs });
    const shape = (o: Outcome) => (o.ok ? 'ok' : { code: o.error.code, message: o.error.message, fields: (o.error.fields ?? []).map((f) => f.path) });
    expect({ taken: shape(taken), free: shape(free) }).toEqual({ taken: shape(viaUpdate), free: shape(viaUpdate) });
    expect(shape(viaUpdate)).toMatchObject({ code: 'invalid_input', fields: ['opportunityId'] });
    expect({ bookings: (await bookingsOf([who.id])).map((b) => b.id), linked: await linkedOpportunities(made.id) }).toEqual({ bookings: [made.id], linked: [] });
  }, LONG);

  it('fired at once against the delete: the booking is made linked to it, or refused as not found with nothing written', async () => {
    const cal = await surgery('Bayside Dental scale and polish');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { who, opportunityId } = await patientWithPlan(round % 2 === 0 ? 'below' : 'above');
      const [a, b] = offsets(round);
      const [deleted, booked] = await burst('delete against a booking with an Opportunity', [
        call(OWNER, 'opportunities.delete', { id: opportunityId }, a),
        call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), opportunityId }, b),
      ]);
      expect(code(deleted as Outcome), said(deleted as Outcome)).toBe('ok');
      expect(['ok', 'not_found'], said(booked as Outcome)).toContain(code(booked as Outcome));
      seen.push(code(booked as Outcome));
      const made = booking(booked as Outcome);
      if (made) expect({ round, linked: await linkedOpportunities(made.id), on: (await bookingRow(made.id))?.contact_id }).toEqual({ round, linked: [opportunityId], on: who.id });
      else expect({ round, bookings: await bookingsOf([who.id]) }).toEqual({ round, bookings: [] });
      expect((await opportunityRow(opportunityId)).trashed).toBe(true);
    }
    tally.natural['delete against a booking with an Opportunity'] = JSON.stringify(seen);
  }, LONG);

  it('driven both ways against the delete: a delete waits for a booking that locked the Opportunity; a booking that meets a delete under way waits, then is refused as not found', async () => {
    const cal = await surgery('Bayside Dental extraction');
    const { who, opportunityId } = await patientWithPlan('above');
    const bookingFirst = await parked(
      { table: 'bookings', match: { contact_id: who.id } },
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), opportunityId }),
      call(OWNER, 'opportunities.delete', { id: opportunityId }),
    );
    expect({ waited: bookingFirst.waited, booked: code(bookingFirst.first), deleted: code(bookingFirst.second) }, `${said(bookingFirst.first)} / ${said(bookingFirst.second)}`).toEqual({ waited: true, booked: 'ok', deleted: 'ok' });
    const made = booking(bookingFirst.first);
    tally.natural['a booking linked to a plan then deleted keeps the link'] = JSON.stringify(made ? await linkedOpportunities(made.id) : null);

    const { who: who2, opportunityId: plan2 } = await patientWithPlan('below');
    const deleteFirst = await parked(
      { table: 'records', match: { id: plan2 } },
      call(OWNER, 'opportunities.delete', { id: plan2 }),
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who2.id, start: freshStart(), opportunityId: plan2 }),
    );
    expect({ waited: deleteFirst.waited, deleted: code(deleteFirst.first), booked: code(deleteFirst.second) }, `${said(deleteFirst.first)} / ${said(deleteFirst.second)}`).toEqual({ waited: true, deleted: 'ok', booked: 'not_found' });
    expect(await bookingsOf([who2.id])).toEqual([]);
  }, LONG);

  it("fired at once against a move to another Contact: the booking is linked to it while it was the patient's, or refused at opportunityId as another Contact's, nothing written", async () => {
    const cal = await surgery('Bayside Dental orthodontic fitting');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { who, opportunityId } = await patientWithPlan(round % 2 === 0 ? 'below' : 'above');
      const spouse = await patient();
      const [a, b] = offsets(round);
      const [moved, booked] = await burst('move against a booking with an Opportunity', [
        call(OWNER, 'opportunities.update', { id: opportunityId, contactId: spouse.id }, a),
        call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), opportunityId }, b),
      ]);
      expect(code(moved as Outcome), said(moved as Outcome)).toBe('ok');
      const outcome = booked as Outcome;
      const refusedAtPlan = !outcome.ok && outcome.error.code === 'invalid_input' && (outcome.error.fields ?? []).some((f) => f.path === 'opportunityId');
      expect({ round, okOrRefusedAtPlan: outcome.ok || refusedAtPlan }, said(outcome)).toEqual({ round, okOrRefusedAtPlan: true });
      seen.push(outcome.ok ? 'ok' : 'another Contact');
      const made = booking(outcome);
      if (made) expect({ round, linked: await linkedOpportunities(made.id) }).toEqual({ round, linked: [opportunityId] });
      else expect({ round, bookings: await bookingsOf([who.id]) }).toEqual({ round, bookings: [] });
    }
    tally.natural['move against a booking with an Opportunity'] = JSON.stringify(seen);
  }, LONG);

  it("driven: a booking that meets a move of its Opportunity under way waits, then is refused as another Contact's", async () => {
    const cal = await surgery('Bayside Dental retainer check');
    const { who, opportunityId } = await patientWithPlan('above');
    const spouse = await patient();
    const moveFirst = await parked(
      { table: 'opportunities', match: { id: opportunityId } },
      call(OWNER, 'opportunities.update', { id: opportunityId, contactId: spouse.id }),
      call(ADMIN, 'calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), opportunityId }),
    );
    const refusedAtPlan = !moveFirst.second.ok && moveFirst.second.error.code === 'invalid_input' && (moveFirst.second.error.fields ?? []).some((f) => f.path === 'opportunityId');
    expect({ waited: moveFirst.waited, moved: code(moveFirst.first), refusedAtPlan }, said(moveFirst.second)).toEqual({ waited: true, moved: 'ok', refusedAtPlan: true });
    expect(await bookingsOf([who.id])).toEqual([]);
  }, LONG);
});

describe('calendars.bookings.update linking an Opportunity', () => {
  async function bookedWithPlan(cal: CalendarOut, order: 'below' | 'above'): Promise<{ who: Patient; bookingId: string; opportunityId: string }> {
    const who = await patient();
    let opportunityId = order === 'below' ? await plan(who) : '';
    const bookingId = ok<BookingOut>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart() }), 'booking the patient').id;
    if (order === 'above') opportunityId = await plan(who);
    expect(order === 'below' ? opportunityId < bookingId : opportunityId > bookingId).toBe(true);
    return { who, bookingId, opportunityId };
  }

  for (const order of ['below', 'above'] as const) {
    it(`fired at once against a merge of the booking's Contact (the Opportunity's id ${order} the booking's): both apply; the booking ends on the kept Contact, linked to the plan`, async () => {
      const cal = await surgery(`Bayside Dental hygiene review ${order}`);
      const seen: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const keep = await patient();
        const { who: merged, bookingId, opportunityId } = await bookedWithPlan(cal, order);
        const previewId = await preview(keep, merged);
        const [a, b] = offsets(round);
        const [applied, linked] = await burst(`merge against an update linking an Opportunity (${order})`, [
          call(OWNER, 'contacts.merge.apply', { previewId }, a),
          call(ADMIN, 'calendars.bookings.update', { id: bookingId, opportunityId }, b),
        ]);
        expect(code(applied as Outcome), said(applied as Outcome)).toBe('ok');
        expect(code(linked as Outcome), said(linked as Outcome)).toBe('ok');
        seen.push(code(linked as Outcome));
        expect({ round, on: (await bookingRow(bookingId))?.contact_id, linked: await linkedOpportunities(bookingId), plan: await opportunityRow(opportunityId) }).toEqual({
          round,
          on: keep.id,
          linked: [opportunityId],
          plan: { contact: keep.id, trashed: false },
        });
      }
      tally.natural[`merge against an update linking (${order})`] = JSON.stringify(seen);
    }, LONG);
  }

  for (const settings of ['default owners', 'owners in step'] as const) {
    const under = <T>(fn: () => Promise<T>) => (settings === 'owners in step' ? inStep(fn) : fn());
    for (const order of ['below', 'above'] as const) {
      for (const held of ['booking', 'Opportunity'] as const) {
        it(`regression: driven against a merge (${settings}, the Opportunity's id ${order} the booking's, the ${held}'s row held): an update queued ahead of the merge: both ok, no deadlock broken`, async () => {
          await under(async () => {
            const cal = await surgery(`Bayside Dental periodontal review ${settings} ${order} ${held}`);
            const keep = await patient();
            const { who: merged, bookingId, opportunityId } = await bookedWithPlan(cal, order);
            const previewId = await preview(keep, merged);
            const met = await queuedOn(held === 'booking' ? bookingId : opportunityId, call(ADMIN, 'calendars.bookings.update', { id: bookingId, opportunityId }), call(OWNER, 'contacts.merge.apply', { previewId }));
            tally.natural[`update queued ahead of a merge, ${settings}, ${order}, ${held} held`] = JSON.stringify({ queued: met.queued, deadlocks: met.deadlocks, update: code(met.first), merge: code(met.second) });
            const after = { update: code(met.first), merge: code(met.second), on: (await bookingRow(bookingId))?.contact_id, linked: await linkedOpportunities(bookingId), plan: await opportunityRow(opportunityId) };
            expect(after, `${said(met.first)} / ${said(met.second)}`).toEqual({ update: 'ok', merge: 'ok', on: keep.id, linked: [opportunityId], plan: { contact: keep.id, trashed: false } });
            expect({ queued: met.queued, deadlocks: met.deadlocks }).toEqual({ queued: true, deadlocks: 0 });
          });
        }, LONG);
      }
    }
  }

  it("fired at once against the plan's delete: the update links it or is refused as not found, with the booking unchanged", async () => {
    const cal = await surgery('Bayside Dental sealant visit');
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { bookingId, opportunityId } = await bookedWithPlan(cal, round % 2 === 0 ? 'below' : 'above');
      const before = await bookingRow(bookingId);
      const [a, b] = offsets(round);
      const [deleted, linked] = await burst('delete against an update linking it', [
        call(OWNER, 'opportunities.delete', { id: opportunityId }, a),
        call(ADMIN, 'calendars.bookings.update', { id: bookingId, opportunityId }, b),
      ]);
      expect(code(deleted as Outcome), said(deleted as Outcome)).toBe('ok');
      expect(['ok', 'not_found'], said(linked as Outcome)).toContain(code(linked as Outcome));
      seen.push(code(linked as Outcome));
      if ((linked as Outcome).ok) expect({ round, linked: await linkedOpportunities(bookingId) }).toEqual({ round, linked: [opportunityId] });
      else expect({ round, linked: await linkedOpportunities(bookingId), row: await bookingRow(bookingId) }).toEqual({ round, linked: [], row: before });
    }
    tally.natural['delete against an update linking it'] = JSON.stringify(seen);
  }, LONG);

  it('fired at once with a second update of the same booking: a title and a link both land, and two links at once leave exactly one', async () => {
    const cal = await surgery('Bayside Dental crown preparation');
    for (let round = 0; round < ROUNDS; round++) {
      const { who, bookingId, opportunityId } = await bookedWithPlan(cal, round % 2 === 0 ? 'below' : 'above');
      const title = `Crown preparation, upper left molar (${who.firstName})`;
      const [a, b] = offsets(round);
      await burst('a title against a link', [
        call(ADMIN, 'calendars.bookings.update', { id: bookingId, opportunityId }, a),
        call(OWNER, 'calendars.bookings.update', { id: bookingId, title, status: 'confirmed' }, b),
      ]);
      const row = await bookingRow(bookingId);
      expect({ round, title: row?.title, status: row?.status, linked: await linkedOpportunities(bookingId) }).toEqual({ round, title, status: 'confirmed', linked: [opportunityId] });

      const other = ok<{ id: string; stages: { id: string }[] }>(
        await rest(h, OWNER).call('pipelines.create', { name: `Bayside Dental cosmetic ${TAG} ${round}`, stages: [{ name: 'Consultation' }] }),
        'a second pipeline',
      );
      const second = ok<{ id: string }>(
        await rest(h, OWNER).call('opportunities.create', { name: `Whitening for ${who.firstName} ${who.lastName}`, pipelineId: other.id, stageId: other.stages[0]?.id, contactId: who.id }),
        'a second plan',
      ).id;
      ok(await rest(h, ADMIN).call('calendars.bookings.update', { id: bookingId, opportunityId: null }), 'unlinking');
      const outs = await burst('two links at once', [
        call(ADMIN, 'calendars.bookings.update', { id: bookingId, opportunityId }, a),
        call(OWNER, 'calendars.bookings.update', { id: bookingId, opportunityId: second }, b),
      ]);
      expect(outs.map(code)).toEqual(['ok', 'ok']);
      const links = await linkedOpportunities(bookingId);
      const read = ok<{ opportunityId: string | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: bookingId }), 'reading the booking');
      expect({ round, links: links.length, oneOfThem: links.every((l) => l === opportunityId || l === second), read: read.opportunityId === links[0] }).toEqual({ round, links: 1, oneOfThem: true, read: true });
    }
  }, LONG);
});

describe('the business a booking is with, on its details and change-or-cancel pages', () => {
  let browser: HarnessBrowser | null = null;
  let pages: { business: string; brand: string; details: string; manage: string } | null = null;
  afterAll(async () => {
    await browser?.close();
  });

  it("details-get and manage-get name the Sub-account's name, not the Brand's", async () => {
    const cal = await surgery('Bayside Dental new patient visit');
    const who = await patient();
    const made = ok<BookingOut>(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart() }), 'booking the patient');
    const names = (
      await h.pools.admin.query<{ business: string; brand: string }>(
        'SELECT s.name AS business, b.name AS brand FROM bookings bk JOIN sub_accounts s ON s.id = bk.sub_account_id JOIN brands b ON b.account_id = s.account_id AND b.id = s.brand_id WHERE bk.id = $1',
        [made.id],
      )
    ).rows[0];
    if (!names) throw new Error('no names read');
    expect(names.business !== names.brand && names.business.trim() !== '').toBe(true);
    const details = ok<{ link: string }>(await rest(h, ADMIN).call('calendars.bookings.details-link', { id: made.id }), 'making the details link').link;
    const [, , , id, token] = new URL(details, 'https://example.invalid').pathname.split('/');
    const read = ok<{ selfService: { token: string } | null }>(await rest(h, ADMIN).call('calendars.bookings.get', { id: made.id }), 'reading the booking');
    const manageToken = read.selfService?.token ?? '';
    const viaDetails = ok<{ business: string; calendar: string }>(await as(VISITOR).call('calendars.bookings.details-get', { id, token }), 'the details page reads the booking');
    const viaManage = ok<{ business: string }>(await as(VISITOR).call('calendars.bookings.manage-get', { id: made.id, token: manageToken }), 'the change-or-cancel page reads the booking');
    expect({ details: viaDetails.business, manage: viaManage.business, calendar: viaDetails.calendar }).toEqual({ details: names.business, manage: names.business, calendar: 'Bayside Dental new patient visit' });
    pages = { ...names, details: new URL(details, 'https://example.invalid').pathname, manage: `/book/manage/${made.id}/${manageToken}` };
  }, LONG);

  it("each page's tab reads the business, and keeps it", async () => {
    if (!pages) throw new Error('the data case did not run');
    browser = await h.browser();
    const host = h.world.brands.find((b) => b.name === BRAND)?.host ?? '';
    const tabs: Record<string, string> = {};
    for (const [name, path] of [
      ['details', pages.details],
      ['manage', pages.manage],
    ] as const) {
      const tab = await browser.page({ host });
      await tab.goto(new URL(path, `https://${host}`).href);
      const until = Date.now() + 30_000;
      while ((await tab.title()) !== pages.business && Date.now() < until) await pause(100);
      await pause(1500);
      tabs[name] = await tab.title();
    }
    expect({ tabs, brand: pages.brand }).toEqual({ tabs: { details: pages.business, manage: pages.business }, brand: pages.brand });
  }, LONG);
});

describe("a visitor on a one-time link made for a Contact, naming that Contact's email as a guest", () => {
  async function linkBooking(cal: CalendarOut, who: Patient, guests: { name: string; email: string }[], start = freshStart()): Promise<Outcome> {
    const linkToken = await linkTo(cal.id, who);
    return as(VISITOR).call('calendars.bookings.create', { calendarId: cal.id, linkToken, start, person: { firstName: who.firstName }, guests });
  }
  const leaks = (outcome: Outcome, who: Patient) => JSON.stringify(outcome).toLowerCase().includes(who.email.toLowerCase());
  const storedGuests = async (outcome: Outcome) => {
    const made = booking(outcome);
    return made ? ((await bookingRow(made.id))?.guests ?? []).map((g) => g.email) : null;
  };
  const told = (outcome: Outcome) => {
    if (!outcome.ok) return { code: outcome.error.code, message: outcome.error.message, fields: (outcome.error.fields ?? []).map((f) => `${f.path}: ${f.message}`) };
    const b = outcome.data as Partial<BookingOut> & { checkout?: unknown; visit?: unknown[] };
    return { code: 'ok', status: b.status, seats: b.seats, guests: b.guests?.length, lines: b.lines?.length, total: b.total ?? null, reminders: b.reminders?.length, checkout: b.checkout ?? null, visit: b.visit?.length ?? 0 };
  };

  it("the Contact's email in any letter case is kept as sent, as any other guest; spaces around it are refused; a booking that does not name it never shows it", async () => {
    const cal = await surgery('Bayside Dental family check-up');
    const who = await patient();
    const partner = `marcus.bell.${TAG}.partner@baysidedental.example`;
    const variants = [who.email, who.email.toUpperCase(), who.email.toLowerCase(), `${who.firstName.toUpperCase()}${who.email.slice(who.firstName.length)}`];
    const results: Record<string, unknown> = {};
    for (const [i, email] of variants.entries()) {
      const out = await linkBooking(cal, who, [{ name: `${who.firstName} ${who.lastName}`, email }]);
      results[`variant ${i}`] = { code: code(out), stored: await storedGuests(out), answered: booking(out)?.guests?.length ?? null };
    }
    const mixed = await linkBooking(cal, who, [
      { name: 'Marcus Bell', email: partner },
      { name: `${who.firstName} ${who.lastName}`, email: who.email.toUpperCase() },
    ]);
    results['with a partner'] = { code: code(mixed), stored: await storedGuests(mixed), answered: booking(mixed)?.guests?.length ?? null };
    const alone = await linkBooking(cal, who, [{ name: 'Marcus Bell', email: partner }]);
    results['the partner alone'] = { code: code(alone), stored: await storedGuests(alone), leaks: leaks(alone, who) };
    const spaced = await linkBooking(cal, who, [{ name: who.firstName, email: `  ${who.email}  ` }]);
    results['spaced'] = { code: code(spaced), leaks: leaks(spaced, who) };
    tally.natural['link guest variants'] = JSON.stringify(results);
    const kept = { code: 'ok', stored: [who.email.toLowerCase()], answered: 1 };
    expect(results).toEqual({
      'variant 0': kept,
      'variant 1': kept,
      'variant 2': kept,
      'variant 3': kept,
      'with a partner': { code: 'ok', stored: [partner, who.email.toLowerCase()], answered: 2 },
      'the partner alone': { code: 'ok', stored: [partner], leaks: false },
      spaced: { code: 'invalid_input', leaks: false },
    });
  }, LONG);

  it("in a class, two visitors on links for the same Contact, one naming the Contact's email as a guest and one another address, are told the same and take the same seats", async () => {
    const cal = await workshop(`Bayside Dental brushing class ${TAG}`, 4);
    const who = await patient();
    const day = freshDay(1);
    const atRight = instant(day, '10:00', 'UTC');
    const atWrong = instant(day, '11:00', 'UTC');
    const right = await linkBooking(cal, who, [{ name: 'Guess', email: who.email.toUpperCase() }], atRight);
    const wrong = await linkBooking(cal, who, [{ name: 'Guess', email: `${who.firstName}.${TAG}.wrong@baysidedental.example` }], atWrong);
    const slots = ok<{ slots: { start: string; seatsLeft: number | null }[] }>(await rest(h, ADMIN).call('calendars.slots.list', { calendarId: cal.id, from: day, to: day, timeZone: 'UTC' }), 'listing the class').slots;
    const left = (at: string) => slots.find((x) => x.start === at)?.seatsLeft ?? 0;
    const rows = async (o: Outcome) => {
      const made = booking(o);
      const row = made ? await bookingRow(made.id) : null;
      return { seats: row?.seats ?? null, guests: row?.guests.length ?? null };
    };
    const seen = { right: { told: told(right), stored: await rows(right), seatsLeft: left(atRight) }, wrong: { told: told(wrong), stored: await rows(wrong), seatsLeft: left(atWrong) } };
    tally.natural['class: right and wrong guess'] = JSON.stringify(seen);
    expect(seen.right).toEqual(seen.wrong);
    expect(seen.right).toMatchObject({ told: { code: 'ok', seats: 2, guests: 1 }, stored: { seats: 2, guests: 1 }, seatsLeft: 2 });
  }, LONG);

  it("regression: a link holder cannot tell from the answer which of several guests' addresses is the link's Contact's email", async () => {
    const cal = await surgery('Bayside Dental recall visit');
    const who = await patient();
    const guesses = [`${who.firstName}.${who.lastName}.${TAG}.home@baysidedental.example`, who.email.toLowerCase(), `${who.firstName}.${TAG}.work@baysidedental.example`];
    const out = await linkBooking(cal, who, guesses.map((email, i) => ({ name: `Guess ${i + 1}`, email })));
    const shown = (booking(out)?.guests ?? []).map((g) => g.email.toLowerCase());
    tally.natural['oracle by the answer'] = JSON.stringify({ sent: guesses.length, shown: shown.length });
    expect({ code: code(out), shown }, said(out)).toEqual({ code: 'ok', shown: guesses.map((g) => g.toLowerCase()) });
  }, LONG);

  it("regression: in a class with one seat left, a wrong guess and the right one get the same answer, and the link still books without guests", async () => {
    const cal = await workshop(`Bayside Dental mouthguard fitting ${TAG}`, 2);
    const start = instant(freshDay(2), '10:00', 'UTC');
    const first = await patient();
    ok(await rest(h, ADMIN).call('calendars.bookings.create', { calendarId: cal.id, contactId: first.id, start }), 'a first patient takes a seat');
    const who = await patient();
    const linkToken = await linkTo(cal.id, who);
    const guess = (guests: { name: string; email: string }[]) => as(VISITOR).call('calendars.bookings.create', { calendarId: cal.id, linkToken, start, person: { firstName: who.firstName }, guests });
    const wrong1 = await guess([{ name: 'Guess', email: `${who.firstName}.${TAG}.one@baysidedental.example` }]);
    const wrong2 = await guess([{ name: 'Guess', email: `${who.firstName}.${TAG}.two@baysidedental.example` }]);
    const right = await guess([{ name: 'Guess', email: who.email }]);
    const alone = await guess([]);
    tally.natural['oracle by seats'] = JSON.stringify({ wrong1: told(wrong1), right: told(right), alone: code(alone) });
    expect({ wrong1: told(wrong1), wrong2: told(wrong2), alone: code(alone) }).toEqual({ wrong1: told(right), wrong2: told(right), alone: 'ok' });
    expect(right.ok).toBe(false);
  }, LONG);
});

describe('staff naming a contactId, under their Role', () => {
  async function asRole<T>(spec: { rights: Record<string, readonly string[]>; hiddenFields?: readonly string[]; onlyAssigned?: boolean }, fn: () => Promise<T>): Promise<T> {
    const owner = await h.tenant(OWNER, null);
    const roleId = (await h.roles.create(owner, { name: `Front desk ${TAG} ${newId().slice(-4)}`, ...spec })).id;
    if (!roleId) throw new Error('the Role has no id');
    await h.roles.assign(owner, userId(h, 'Sam'), { roleId });
    try {
      return await fn();
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), userId(h, 'Sam'), { builtIn: 'user' });
    }
  }
  const RIGHTS = { contacts: ['view', 'create', 'edit'], calendars: ['view', 'create', 'edit'] } as const;

  it("a Role that sees only Records assigned is refused a Contact it cannot see, as before, with a guest naming the Contact's email, and nothing is booked", async () => {
    const cal = await surgery('Bayside Dental emergency slot');
    const who = await patient();
    const out = await asRole({ rights: RIGHTS, onlyAssigned: true }, () =>
      rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), guests: [{ name: 'Guess', email: who.email }] }),
    );
    expect({ code: code(out), bookings: await bookingsOf([who.id]) }, said(out)).toEqual({ code: 'not_found', bookings: [] });
  }, LONG);

  it("a Role hiding the email keeps a guest naming the Contact's email by contactId, as before: the email is not read for it", async () => {
    const cal = await surgery('Bayside Dental hygiene appointment');
    const who = await patient();
    const out = await asRole({ rights: RIGHTS, hiddenFields: ['email'] }, () =>
      rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, contactId: who.id, start: freshStart(), guests: [{ name: 'Guess', email: who.email }] }),
    );
    const made = booking(out);
    expect({ code: code(out), stored: made ? (await bookingRow(made.id))?.guests.length : null }, said(out)).toEqual({ code: 'ok', stored: 1 });
  }, LONG);

  for (const [what, spec] of [
    ['hiding the email', { rights: RIGHTS, hiddenFields: ['email'] }],
    ['seeing only Records assigned', { rights: RIGHTS, onlyAssigned: true }],
  ] as const) {
    it(`regression: staff on a Role ${what}, booking through a one-time link, cannot tell a guess at the Contact's email from a wrong one`, async () => {
      const cal = await surgery(`Bayside Dental whitening top-up ${what}`);
      const who = await patient();
      const outs = await asRole(spec, async () => {
        const book = async (email: string) => rest(h, 'Sam').call('calendars.bookings.create', { calendarId: cal.id, linkToken: await linkTo(cal.id, who), start: freshStart(), guests: [{ name: 'Guess', email }] });
        return { wrong: await book(`${who.firstName}.${TAG}.wrong@baysidedental.example`), right: await book(who.email) };
      });
      const seen = (o: Outcome) => ({ code: code(o), guests: booking(o)?.guests?.length ?? null });
      tally.natural[`staff ${what} by a link`] = JSON.stringify({ wrong: seen(outs.wrong), right: seen(outs.right) });
      expect(seen(outs.right), `${said(outs.wrong)} / ${said(outs.right)}`).toEqual(seen(outs.wrong));
      expect(seen(outs.right)).toEqual({ code: 'ok', guests: 1 });
    }, LONG);
  }
});

describe('a guest whose address is the booked Contact\'s own email, when the booking is made, moved and cancelled', () => {
  let mail: Harness;
  beforeAll(async () => {
    mail = await boot({ template: await acceptanceTemplate(), engine: true });
    await fund(mail);
  }, 10 * 60_000);
  afterAll(async () => {
    await mail?.close();
  });

  const settle = async () => {
    for (let i = 0; i < 2; i++) {
      await mail.engine?.settle();
      await mail.dispatch?.settle();
      await pause(500);
    }
  };
  const recipients = (m: EmailMessage) => [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])].map((a) => a.toLowerCase());
  const mailsTo = (mark: number, to: string) => mail.fakes.email.sent.slice(mark).filter((m) => recipients(m).includes(to.toLowerCase())).map((m) => m.subject);

  it("the Contact is told once at each step, as the Contact, never with a guest's mail; another guest is told at each step", async () => {
    const name = 'Bayside Dental cleaning and polish';
    const room = ok<{ id: string }>(await rest(mail, ADMIN).call('calendars.resources.create', { name: `${name} room`, timeZone: LONDON, hours: allDay(LONDON) }), 'a treatment room').id;
    const cal = ok<CalendarOut>(
      await rest(mail, ADMIN).call('calendars.create', { name, timeZone: LONDON, durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, resources: { pick: 'all', resourceIds: [room] } }),
      'the Calendar',
    );
    const rosa = `rosa.delgado.${TAG}.mail@baysidedental.example`;
    const marcus = `marcus.bell.${TAG}.mail@baysidedental.example`;
    const contactId = ok<{ id: string }>(await rest(mail, OWNER).call('contacts.create', { firstName: 'Rosa', lastName: 'Delgado', email: rosa }), 'adding Rosa').id;
    const linkToken = ok<{ token: string }>(await rest(mail, ADMIN).call('calendars.links.create', { calendarId: cal.id, contactId }), 'a one-time link for Rosa').token;
    const day = freshDay(3);
    const visitor = mail.anonymous(BRAND, 'Acme').driver('rest');

    const mark = mail.fakes.email.sent.length;
    const made = ok<BookingOut>(
      await visitor.call('calendars.bookings.create', {
        calendarId: cal.id,
        linkToken,
        start: instant(day, '10:00', LONDON),
        person: { firstName: 'Rosa' },
        guests: [{ name: 'Rosa Delgado', email: rosa.toUpperCase() }, { name: 'Marcus Bell', email: marcus }],
      }),
      'Rosa books with herself and Marcus as guests',
    );
    const token = ok<{ selfService: { token: string } | null }>(await rest(mail, ADMIN).call('calendars.bookings.get', { id: made.id }), 'reading the booking').selfService?.token ?? '';
    await settle();
    const atMade = { rosa: mailsTo(mark, rosa), marcus: mailsTo(mark, marcus) };

    const moveMark = mail.fakes.email.sent.length;
    ok(await visitor.call('calendars.bookings.reschedule', { id: made.id, token, start: instant(day, '11:00', LONDON) }), 'Rosa moves it with her link');
    await settle();
    const atMoved = { rosa: mailsTo(moveMark, rosa), marcus: mailsTo(moveMark, marcus) };

    const cancelMark = mail.fakes.email.sent.length;
    ok(await rest(mail, ADMIN).call('calendars.bookings.cancel', { id: made.id }), 'the front desk cancels it');
    await settle();
    const atCancelled = { rosa: mailsTo(cancelMark, rosa), marcus: mailsTo(cancelMark, marcus) };

    const steps = { atMade, atMoved, atCancelled };
    tally.natural['guest who is the Contact, mails'] = JSON.stringify(steps);
    expect(Object.fromEntries(Object.entries(steps).map(([step, to]) => [step, { rosa: to.rosa.length, marcus: to.marcus.length }])), JSON.stringify(steps)).toEqual({
      atMade: { rosa: 1, marcus: 1 },
      atMoved: { rosa: 1, marcus: 1 },
      atCancelled: { rosa: 1, marcus: 1 },
    });
  }, LONG);
});
