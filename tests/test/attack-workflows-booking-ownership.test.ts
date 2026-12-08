// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROLE_ACTIONS } from '@mados/tools';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, allDay, book, calendar, freshDay, instant, resource, roomCalendar, unique, visitor } from './attack-calendars.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { key, live, manual, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const MINUTE = 60_000;
const admin = () => rest(h, ADMIN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const internals = (since: number) => h.unexpectedErrors.slice(since).map((e) => `${e.tool}: ${String(e.error)}`);

const NOT_THEIRS = /not the enrolled Contact's/;

interface Person {
  id: string;
  email: string;
}

async function person(firstName: string, lastName: string, d: Driver = rest(h)): Promise<Person> {
  const email = `${firstName}.${lastName}.${key('o')}@example.com`.toLowerCase();
  return { id: ok<{ id: string }>(await d.call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id, email };
}

async function kept(id: string): Promise<{ status: string; contactId: string; start: string }> {
  const { rows } = await h.pools.admin.query<{ status: string; contact_id: string; start_at: Date }>('SELECT status, contact_id, start_at FROM bookings WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw new Error(`no booking ${id}`);
  return { status: row.status, contactId: row.contact_id, start: row.start_at.toISOString() };
}

const statusStep = (status: string, extra: Record<string, unknown> = {}): Step => ({ id: key('appt'), kind: 'appointment-status', appointment: 'trigger', status, ...extra });

interface Entry {
  stepId: string | null;
  outcome: string;
  reason: string | null;
}

interface Run {
  id: string;
  recordId: string | null;
  status: string;
  log: Entry[];
  raw: string;
}

async function runsOf(workflowId: string, n: number, waiting = false): Promise<Run[]> {
  let rows: { id: string; record_id: string | null; status: string }[] = [];
  for (let i = 0; i < 60; i++) {
    await h.engine?.settle();
    rows = (await h.pools.admin.query<{ id: string; record_id: string | null; status: string }>('SELECT id, record_id, status FROM workflow_enrollments WHERE workflow_id = $1 AND NOT test ORDER BY started_at, id', [workflowId])).rows;
    if (rows.length >= n && (waiting || rows.every((r) => r.status !== 'active'))) break;
    await sleep(250);
  }
  return Promise.all(
    rows.map(async (row) => {
      const read = ok<{ status: string; log: Entry[] }>(await rest(h).call('workflows.enrollments.get', { id: row.id }), 'reading the Enrollment');
      return { id: row.id, recordId: row.record_id, status: read.status, log: read.log, raw: JSON.stringify(read) };
    }),
  );
}

const stepOf = (run: Run | undefined, step: Step) => run?.log.filter((x) => x.stepId === step.id).at(-1);

function started(trigger: Record<string, unknown>, steps: Step[], settings: Record<string, unknown> = {}): Record<string, unknown> {
  return { format: 1, triggers: [{ id: key('t'), filter: null, start: steps[0]?.id ?? null, ...trigger }], steps: steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null })), settings };
}

interface Hook {
  id: string;
  url: string;
}

async function fromHook(steps: Step[], keep: string[] = ['bookingId'], d: Driver = rest(h)): Promise<Hook> {
  const definition = started({ kind: 'inbound-webhook', options: { mapping: { email: 'email' }, keep, mayAddContacts: false, requireSignature: false } }, steps);
  const made = ok<{ id: string }>(await d.call('workflows.create', { name: unique('Bayside Dental reminder call'), type: 'marketing', from: definition }), 'making the workflow');
  ok(await d.call('workflows.publish', { id: made.id }), 'publishing it');
  const wf = ok<{ inboundWebhooks: { url: string | null }[] }>(await rest(h).call('workflows.get', { id: made.id }), 'reading it');
  const url = wf.inboundWebhooks[0]?.url;
  if (!url) throw new Error('no inbound webhook address');
  return { id: made.id, url };
}

async function post(hook: Hook, payload: Record<string, unknown>): Promise<void> {
  const sent = await h.fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  expect(sent.status, 'guard: the webhook takes the request').toBeLessThan(300);
}

async function twoBooked(calendarName: string) {
  const { cal } = await roomCalendar(h, { name: unique(calendarName), timeZone: 'UTC' }, 'UTC');
  const rosa = await person('Rosa', 'Delgado');
  const marcus = await person('Marcus', 'Bell');
  const day = freshDay(1);
  const hers = await book(admin(), { calendarId: cal.id, contactId: rosa.id, start: `${day}T09:00:00.000Z` }, "Rosa's appointment");
  const his = await book(admin(), { calendarId: cal.id, contactId: marcus.id, start: `${day}T10:00:00.000Z` }, "Marcus's appointment");
  return { cal, day, rosa, marcus, hers, his };
}

describe('Update appointment status: a booking id from the trigger', () => {
  it("regression: an inbound webhook's kept bookingId sets the status of the sender's own appointment only; another Contact's, an id of nothing and a value that is no id are each skipped", async () => {
    const errors = h.unexpectedErrors.length;
    const { rosa, hers, his, marcus } = await twoBooked('Bayside Dental check-up');
    const step = statusStep('confirmed');
    const hook = await fromHook([step]);
    await post(hook, { email: rosa.email, bookingId: hers.id });
    const own = (await runsOf(hook.id, 1))[0];
    expect({ who: own?.recordId, outcome: stepOf(own, step)?.outcome, hers: (await kept(hers.id)).status }, `Rosa's run: ${own?.raw}`).toEqual({ who: rosa.id, outcome: 'done', hers: 'confirmed' });
    const forged: [string, unknown, RegExp][] = [
      ["Marcus's appointment", his.id, NOT_THEIRS],
      ["Marcus's appointment in capitals", his.id.toUpperCase(), NOT_THEIRS],
      ['an id of nothing', randomUUID(), NOT_THEIRS],
      ['words', 'the next one please', NOT_THEIRS],
      ['an object', { id: his.id }, /did not start from an appointment/],
      ['a list', [his.id], /did not start from an appointment/],
    ];
    for (const [n, [what, bookingId, reason]] of forged.entries()) {
      const lena = await person('Lena', 'Okafor');
      await post(hook, { email: lena.email, bookingId });
      const run = (await runsOf(hook.id, n + 2)).find((r) => r.recordId === lena.id);
      const logged = stepOf(run, step);
      expect({ what, enrolled: run !== undefined, outcome: logged?.outcome, his: await kept(his.id) }, `${what}: ${run?.raw}`).toEqual({ what, enrolled: true, outcome: 'skipped', his: { status: 'booked', contactId: marcus.id, start: his.start } });
      expect(logged?.reason ?? '', `${what}: the reason`).toMatch(reason);
      expect(run?.raw ?? '', `${what}: nothing of Marcus in Lena's run`).not.toMatch(new RegExp(`Marcus|Bell|${marcus.email}|${marcus.id}`, 'i'));
    }
    expect(internals(errors)).toEqual([]);
  }, 300_000);

  it("regression: an App's event naming another Contact's appointment in its facts changes nothing, while one naming the Contact's own sets its status", async () => {
    const { rosa, hers, his } = await twoBooked('Bayside Dental hygiene visit');
    const app = await attackCheck<Driver>('shown-once.ts', 'an installed App', { h, expect: acceptanceExpect });
    const trigger = { key: key('visit-ended-'), name: 'Visit ended', facts: ['bookingId'] };
    const registered = ok<{ appId: string }>(await app.call('apps.workflow-steps.register', { triggers: [trigger], actions: [] }), 'the App registering its trigger');
    const step = statusStep('showed');
    const wf = await live(h, started({ kind: 'app.event', options: { appId: registered.appId, key: trigger.key } }, [step]));
    const report = (recordId: string, bookingId: string) => app.call('apps.workflow-steps.register', { triggers: [trigger], actions: [], event: { key: trigger.key, recordId, facts: { bookingId } } });
    ok(await report(rosa.id, hers.id), "the App reporting Rosa's visit");
    const own = (await runsOf(wf.id, 1))[0];
    expect({ outcome: stepOf(own, step)?.outcome, hers: (await kept(hers.id)).status }, `Rosa's run: ${own?.raw}`).toEqual({ outcome: 'done', hers: 'showed' });
    const lena = await person('Lena', 'Okafor');
    ok(await report(lena.id, his.id), "the App reporting Lena's visit with Marcus's appointment");
    const run = (await runsOf(wf.id, 2)).find((r) => r.recordId === lena.id);
    expect({ enrolled: run !== undefined, outcome: stepOf(run, step)?.outcome, his: (await kept(his.id)).status }, `Lena's run: ${run?.raw}`).toEqual({ enrolled: true, outcome: 'skipped', his: 'booked' });
    expect(stepOf(run, step)?.reason ?? '').toMatch(NOT_THEIRS);
  }, 240_000);

  it("regression: a form's answer keyed bookingId is no appointment the run started from: the step is skipped and the appointment named keeps its status", async (ctx) => {
    if (!h.registry.get('sites.forms.create') || !h.registry.get('sites.forms.submit')) ctx.skip('not built yet: sites.forms');
    const { rosa, his } = await twoBooked('Bayside Dental recall');
    const form = ok<{ id: string }>(
      await admin().call('sites.forms.create', {
        name: unique('Bayside Dental follow-up'),
        fields: [
          { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
          { key: 'bookingId', label: 'Appointment reference', type: 'text' },
        ],
      }),
      'the form',
    );
    ok(await admin().call('sites.forms.update', { id: form.id, publish: true }), 'publishing the form');
    const step = statusStep('cancelled');
    const wf = await live(h, started({ kind: 'form.submitted', options: { formId: form.id } }, [step]));
    ok(await visitor(h).call('sites.forms.submit', { formId: form.id, answers: { email: rosa.email, bookingId: his.id } }), "a visitor sending the form with Rosa's email and Marcus's appointment");
    const run = (await runsOf(wf.id, 1))[0];
    expect({ who: run?.recordId, outcome: stepOf(run, step)?.outcome, his: (await kept(his.id)).status }, `the run: ${run?.raw}`).toEqual({ who: rosa.id, outcome: 'skipped', his: 'booked' });
    expect(stepOf(run, step)?.reason ?? '', "a form's answers are not the trigger's own bookingId").toMatch(/did not start from an appointment/);
    expect(run?.raw ?? '', 'guard: the answer is among what the run started with').toContain(his.id);
  }, 240_000);

  it("regression: an appointment of another Sub-account, or of another Account, named by an inbound webhook keeps its status, through the status step and through a tool step that cancels by id", async () => {
    const elsewhere: { where: string; id: string }[] = [];
    for (const [who, sub, name] of [[OWNER, 'Birch', 'Birch Family Dentistry'], ['Owner of Juniper', 'Juniper', 'Juniper Orthodontics']] as const) {
      const d = rest(h, who, sub);
      const room = await resource(h, 'UTC', allDay('UTC'), d);
      const cal = await calendar(h, { name: unique(name), timeZone: 'UTC', resources: { pick: 'all', resourceIds: [room] } }, d);
      const hana = await person('Hana', 'Mori', d);
      elsewhere.push({ where: sub, id: (await book(d, { calendarId: cal.id, contactId: hana.id, start: `${freshDay(1)}T12:00:00.000Z` }, `Hana's appointment in ${sub}`)).id });
    }
    const status = statusStep('cancelled');
    const tool: Step = { id: key('tool'), kind: 'tool', tool: 'calendars.bookings.cancel', input: { id: '{{trigger.bookingId}}' } };
    for (const step of [status, tool]) {
      const hook = await fromHook([step]);
      const { rosa, hers } = await twoBooked('Bayside Dental sealant');
      await post(hook, { email: rosa.email, bookingId: hers.id });
      const own = (await runsOf(hook.id, 1)).find((r) => r.recordId === rosa.id);
      expect({ step: step.kind, outcome: stepOf(own, step)?.outcome, hers: (await kept(hers.id)).status }, `guard: Rosa's own: ${own?.raw}`).toEqual({ step: step.kind, outcome: 'done', hers: 'cancelled' });
      for (const [n, theirs] of elsewhere.entries()) {
        const lena = await person('Lena', 'Okafor');
        await post(hook, { email: lena.email, bookingId: theirs.id });
        const run = (await runsOf(hook.id, n + 2)).find((r) => r.recordId === lena.id);
        expect({ step: step.kind, where: theirs.where, run: run?.status, outcome: stepOf(run, step)?.outcome, theirs: (await kept(theirs.id)).status }, `the run: ${run?.raw}`).toEqual({
          step: step.kind,
          where: theirs.where,
          run: 'finished',
          outcome: 'skipped',
          theirs: 'booked',
        });
      }
    }
  }, 300_000);

  it("regression: the step takes no booking from its own fields: a merge field or an id as its appointment is refused when saved, and an id beside \"next\" or \"trigger\" is not read", async () => {
    const { rosa, hers, his, marcus } = await twoBooked('Bayside Dental consult');
    for (const appointment of ['{{trigger.bookingId}}', '{{contact.booking_reference}}', '{{custom_values.booking}}', his.id]) {
      const out = await rest(h).call('workflows.create', { name: unique('Bayside Dental confirm by id'), type: 'marketing', from: manual([statusStep('confirmed', { appointment })]) });
      expect({ appointment, code: code(out) }).toEqual({ appointment, code: 'invalid_input' });
    }
    const beside = { bookingId: his.id, id: his.id, contactId: marcus.id, input: { id: his.id } };
    const named = statusStep('confirmed', beside);
    const wf = await live(h, manual([named]));
    ok(await rest(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [rosa.id] }), 'enrolling Rosa');
    expect(stepOf((await runsOf(wf.id, 1))[0], named)?.outcome).toBe('skipped');
    const next = statusStep('confirmed', { ...beside, appointment: 'next' });
    const wf2 = await live(h, manual([next]));
    ok(await rest(h).call('workflows.enrol', { workflowId: wf2.id, recordIds: [rosa.id] }), 'enrolling Rosa');
    expect({ outcome: stepOf((await runsOf(wf2.id, 1))[0], next)?.outcome, hers: (await kept(hers.id)).status, his: (await kept(his.id)).status }).toEqual({ outcome: 'done', hers: 'confirmed', his: 'booked' });
  }, 240_000);
});

describe('Book appointment and waits: steered at another Contact', () => {
  it("regression: a Book appointment step whose time, Contact, booking and Calendar come from the request books only the sender, on the step's Calendar, and leaves the appointment already at that time as it was", async () => {
    const { cal, rosa, marcus, hers, his } = await twoBooked('Bayside Dental filling');
    const other = await roomCalendar(h, { name: unique('Bayside Dental surgery'), timeZone: 'UTC' }, 'UTC');
    const step: Step = { id: key('book'), kind: 'book-appointment', calendarId: cal.id, when: 'given', start: '{{trigger.start}}', contactId: '{{trigger.contactId}}', bookingId: '{{trigger.bookingId}}' };
    const hook = await fromHook([step], ['start', 'contactId', 'bookingId', 'calendarId', 'id']);
    const lena = await person('Lena', 'Okafor');
    const after = new Date(Date.parse(his.start) + 30 * MINUTE).toISOString();
    for (const [n, start] of [his.start, after].entries()) {
      await post(hook, { email: n === 0 ? lena.email : rosa.email, start, contactId: marcus.id, bookingId: his.id, id: his.id, calendarId: other.cal.id });
      await runsOf(hook.id, n + 1);
    }
    const { rows } = await h.pools.admin.query<{ id: string; contact_id: string; calendar_id: string; start_at: Date; status: string }>(
      "SELECT id, contact_id, calendar_id, start_at, status FROM bookings WHERE contact_id = ANY ($1::uuid[]) AND status <> 'cancelled' ORDER BY start_at",
      [[lena.id, rosa.id, marcus.id]],
    );
    const seen = rows.filter((r) => r.id !== his.id && r.id !== hers.id).map((r) => ({ who: r.contact_id, calendar: r.calendar_id, start: r.start_at.toISOString() }));
    expect({ his: await kept(his.id), made: seen }, JSON.stringify(rows)).toEqual({ his: { status: 'booked', contactId: marcus.id, start: his.start }, made: [{ who: rosa.id, calendar: cal.id, start: after }] });
  }, 240_000);

  it("regression: a wait tied to the appointment of a run that named another Contact's does not follow that appointment when it moves or is cancelled", async () => {
    const { marcus, his, day } = await twoBooked('Bayside Dental crown fitting');
    const wait: Step = { id: key('wait'), kind: 'wait', until: { appointment: { offsetMinutes: -60 } } };
    const after: Step = { id: key('note'), kind: 'note', body: 'See you in an hour.' };
    const hook = await fromHook([wait, after], ['bookingId', 'start']);
    const lena = await person('Lena', 'Okafor');
    await post(hook, { email: lena.email, bookingId: his.id, start: his.start });
    await post(hook, { email: marcus.email, bookingId: his.id, start: his.start });
    const both = async (told: (run: Run) => boolean) => {
      let runs: Run[] = [];
      for (let i = 0; i < 40; i++) {
        runs = await runsOf(hook.id, 2, true);
        const own = runs.find((r) => r.recordId === marcus.id);
        if (own && told(own)) break;
        await sleep(250);
      }
      return { lenas: runs.find((r) => r.recordId === lena.id), own: runs.find((r) => r.recordId === marcus.id) };
    };
    const waiting = await both(() => true);
    expect({ lenas: waiting.lenas?.status, own: waiting.own?.status }, `guard: both runs wait: ${waiting.lenas?.raw}`).toEqual({ lenas: 'active', own: 'active' });
    const movedTo = `${day}T15:00:00.000Z`;
    const knows = (run: Run | undefined) => (run?.raw ?? '').includes(movedTo) || (run?.raw ?? '').includes(`${day}T14:00`);
    ok(await admin().call('calendars.bookings.reschedule', { id: his.id, start: movedTo }), "moving Marcus's appointment");
    const moved = await both(knows);
    expect({ own: knows(moved.own), lenas: knows(moved.lenas), lenasRun: moved.lenas?.status }, `after the move: Marcus's ${moved.own?.raw}\nLena's ${moved.lenas?.raw}`).toEqual({ own: true, lenas: false, lenasRun: 'active' });
    ok(await admin().call('calendars.bookings.cancel', { id: his.id }), "cancelling Marcus's appointment");
    const cancelled = await both((run) => run.status !== 'active');
    expect({ own: cancelled.own?.status === 'active', lenasRun: cancelled.lenas?.status, lenasTold: /cancelled/i.test(cancelled.lenas?.raw ?? '') }, `after the cancel: Marcus's ${cancelled.own?.raw}\nLena's ${cancelled.lenas?.raw}`).toEqual({
      own: false,
      lenasRun: 'active',
      lenasTold: false,
    });
  }, 240_000);
});

describe('Update appointment status: the appointment changes hands before the step', () => {
  const waitTen = (): Step => ({ id: key('wait'), kind: 'wait', for: { amount: 10, unit: 'minutes' } });

  it("regression: whose appointment it is is read when the step runs: Rosa's own appointment, another Contact's by then, is skipped", async () => {
    const { rosa, marcus, hers } = await twoBooked('Bayside Dental x-ray');
    const step = statusStep('confirmed');
    const hook = await fromHook([waitTen(), step]);
    await post(hook, { email: rosa.email, bookingId: hers.id });
    expect((await runsOf(hook.id, 1, true))[0]?.status, 'guard: the run waits before the step').toBe('active');
    await h.pools.admin.query('UPDATE bookings SET contact_id = $2 WHERE id = $1', [hers.id, marcus.id]);
    await h.clock.advance(11 * MINUTE);
    const run = (await runsOf(hook.id, 1))[0];
    expect({ outcome: stepOf(run, step)?.outcome, booking: (await kept(hers.id)).status }, `the run: ${run?.raw}`).toEqual({ outcome: 'skipped', booking: 'booked' });
    expect(stepOf(run, step)?.reason ?? '').toMatch(NOT_THEIRS);
  }, 240_000);

  it("regression: an appointment named by Rosa's run while it was Marcus's counts as hers once Marcus is merged into her: the step then sets its status", async () => {
    const { rosa, marcus, his } = await twoBooked('Bayside Dental retainer check');
    const step = statusStep('confirmed');
    const hook = await fromHook([waitTen(), step]);
    await post(hook, { email: rosa.email, bookingId: his.id });
    expect((await runsOf(hook.id, 1, true))[0]?.status, 'guard: the run waits before the step').toBe('active');
    const preview = ok<{ id: string }>(await rest(h).call('contacts.merge.preview', { keepId: rosa.id, mergeId: marcus.id }), 'previewing the merge');
    ok(await rest(h).call('contacts.merge.apply', { previewId: preview.id }), 'merging Marcus into Rosa');
    expect((await kept(his.id)).contactId, 'guard: the merge moved the appointment to Rosa').toBe(rosa.id);
    await h.clock.advance(11 * MINUTE);
    const run = (await runsOf(hook.id, 1))[0];
    expect({ who: run?.recordId, outcome: stepOf(run, step)?.outcome, booking: (await kept(his.id)).status }, `the run: ${run?.raw}`).toEqual({ who: rosa.id, outcome: 'done', booking: 'confirmed' });
  }, 240_000);

  it("regression: a run waiting on its Contact's own appointment goes on for the kept Contact when its Contact is merged away, and sets the status of the appointment that moved with it", async () => {
    const { rosa, marcus, hers, his } = await twoBooked('Bayside Dental implant review');
    const step = statusStep('confirmed');
    const hook = await fromHook([waitTen(), step]);
    await post(hook, { email: rosa.email, bookingId: hers.id });
    expect((await runsOf(hook.id, 1, true))[0]?.status, 'guard: the run waits before the step').toBe('active');
    const preview = ok<{ id: string }>(await rest(h).call('contacts.merge.preview', { keepId: marcus.id, mergeId: rosa.id }), 'previewing the merge');
    ok(await rest(h).call('contacts.merge.apply', { previewId: preview.id }), 'merging Rosa into Marcus');
    await h.clock.advance(11 * MINUTE);
    const run = (await runsOf(hook.id, 1))[0];
    expect({ who: run?.recordId, outcome: stepOf(run, step)?.outcome, moved: await kept(hers.id), his: (await kept(his.id)).status }, `the run: ${run?.raw}`).toEqual({
      who: marcus.id,
      outcome: 'done',
      moved: { status: 'confirmed', contactId: marcus.id, start: hers.start },
      his: 'booked',
    });
  }, 240_000);
});

describe('Update appointment status: a Contact in the trash, and a guest', () => {
  it("regression: the appointment of a Contact in the trash, named by another Contact's run, keeps its status and none of that Contact reaches the run", async () => {
    const { marcus, his } = await twoBooked('Bayside Dental extraction');
    ok(await rest(h).call('contacts.delete', { id: marcus.id }), 'putting Marcus in the trash');
    const before = await kept(his.id);
    const step = statusStep('no-show');
    const hook = await fromHook([step]);
    const lena = await person('Lena', 'Okafor');
    await post(hook, { email: lena.email, bookingId: his.id });
    const run = (await runsOf(hook.id, 1))[0];
    expect({ who: run?.recordId, outcome: stepOf(run, step)?.outcome, his: await kept(his.id) }, `the run: ${run?.raw}`).toEqual({ who: lena.id, outcome: 'skipped', his: before });
    expect(run?.raw ?? '').not.toMatch(new RegExp(`Marcus|Bell|${marcus.email}|${marcus.id}`, 'i'));
  }, 240_000);

  it("regression: a guest on another Contact's appointment is not its Contact: neither the appointment the trigger names nor \"next\" sets its status for the guest", async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental family visit'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const marcus = await person('Marcus', 'Bell');
    const his = await book(admin(), { calendarId: cal.id, contactId: marcus.id, start: `${freshDay(1)}T10:00:00.000Z`, guests: [{ name: 'Rosa Delgado', email: rosa.email }] }, "Marcus's appointment with Rosa as his guest");
    const step = statusStep('cancelled');
    const hook = await fromHook([step]);
    await post(hook, { email: rosa.email, bookingId: his.id });
    const run = (await runsOf(hook.id, 1))[0];
    expect({ who: run?.recordId, outcome: stepOf(run, step)?.outcome, his: (await kept(his.id)).status }, `the run: ${run?.raw}`).toEqual({ who: rosa.id, outcome: 'skipped', his: 'booked' });
    expect(stepOf(run, step)?.reason ?? '').toMatch(NOT_THEIRS);
    const next = statusStep('cancelled', { appointment: 'next' });
    const wf = await live(h, manual([next]));
    ok(await rest(h).call('workflows.enrol', { workflowId: wf.id, recordIds: [rosa.id] }), 'enrolling Rosa');
    const byNext = (await runsOf(wf.id, 1))[0];
    expect({ outcome: stepOf(byNext, next)?.outcome, his: (await kept(his.id)).status }, `the run: ${byNext?.raw}`).toEqual({ outcome: 'skipped', his: 'booked' });
  }, 240_000);
});

describe("Update appointment status: the publisher's Role loses Calendars", () => {
  it("regression: once the publisher's Role may not see Calendars the step is skipped for the Contact's own appointment and for another's alike, saying nothing of either", async () => {
    const { cal, day, rosa, marcus, hers, his } = await twoBooked('Bayside Dental orthodontics');
    const owen = await person('Owen', 'Hart');
    const owens = await book(admin(), { calendarId: cal.id, contactId: owen.id, start: `${day}T11:00:00.000Z` }, "Owen's appointment");
    const owner = await h.tenant(OWNER, null);
    const all = { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS, calendars: ROLE_ACTIONS };
    const made = await h.roles.create(owner, { name: unique('Front desk lead'), rights: all });
    if (made.id === null) throw new Error('the Role has no id');
    await h.roles.assign(owner, h.world.user('Kim').id, { roleId: made.id });
    try {
      const step = statusStep('confirmed');
      const hook = await fromHook([step], ['bookingId'], rest(h, 'Kim'));
      await post(hook, { email: owen.email, bookingId: owens.id });
      expect({ outcome: stepOf((await runsOf(hook.id, 1))[0], step)?.outcome, owens: (await kept(owens.id)).status }, 'guard: the workflow works while its publisher sees Calendars').toEqual({ outcome: 'done', owens: 'confirmed' });
      await h.roles.update(owner, made.id, { rights: { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS } });
      await post(hook, { email: rosa.email, bookingId: hers.id });
      const own = (await runsOf(hook.id, 2)).find((r) => r.recordId === rosa.id);
      const lena = await person('Lena', 'Okafor');
      await post(hook, { email: lena.email, bookingId: his.id });
      const forged = (await runsOf(hook.id, 3)).find((r) => r.recordId === lena.id);
      expect({ own: stepOf(own, step)?.outcome, forged: stepOf(forged, step)?.outcome, hers: (await kept(hers.id)).status, his: (await kept(his.id)).status }, `Rosa's run: ${own?.raw}\nLena's run: ${forged?.raw}`).toEqual({
        own: 'skipped',
        forged: 'skipped',
        hers: 'booked',
        his: 'booked',
      });
      const hisTime = new RegExp(`Marcus|Bell|${marcus.email}|${marcus.id}|${his.start.slice(0, 16)}`, 'i');
      expect(forged?.raw ?? '', "Lena's run").not.toMatch(hisTime);
      expect(own?.raw ?? '', "Rosa's run").not.toMatch(hisTime);
      expect(stepOf(own, step)?.reason, 'the same words for both, so the reason tells no one whose appointment an id is').toBe(stepOf(forged, step)?.reason);
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
  }, 300_000);
});

describe("Update appointment status: Needs attention once the publisher's Role loses Calendars", () => {
  it("regression: the step skipped because its publisher's Role lost Calendars raises the workflow's Needs attention item, by the appointment the trigger names as by \"next\"", async () => {
    const { rosa, marcus, hers, his } = await twoBooked('Bayside Dental periodontics');
    const owner = await h.tenant(OWNER, null);
    const all = { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS, calendars: ROLE_ACTIONS };
    const made = await h.roles.create(owner, { name: unique('Practice manager'), rights: all });
    if (made.id === null) throw new Error('the Role has no id');
    await h.roles.assign(owner, h.world.user('Kim').id, { roleId: made.id });
    try {
      const named = statusStep('confirmed');
      const next = statusStep('confirmed', { appointment: 'next' });
      const byTrigger = await fromHook([named], ['bookingId'], rest(h, 'Kim'));
      const byNext = await fromHook([next], ['bookingId'], rest(h, 'Kim'));
      await h.roles.update(owner, made.id, { rights: { contacts: ROLE_ACTIONS, notes: ROLE_ACTIONS, workflows: ROLE_ACTIONS } });
      await post(byTrigger, { email: rosa.email, bookingId: hers.id });
      await post(byNext, { email: marcus.email, bookingId: his.id });
      const a = (await runsOf(byTrigger.id, 1))[0];
      const b = (await runsOf(byNext.id, 1))[0];
      await h.engine?.settle();
      const { rows } = await h.pools.admin.query<{ workflow_id: string }>('SELECT workflow_id FROM workflow_attention WHERE workflow_id = ANY ($1::uuid[])', [[byTrigger.id, byNext.id]]);
      const raised = new Set(rows.map((r) => r.workflow_id));
      expect(
        { trigger: { outcome: stepOf(a, named)?.outcome, attention: raised.has(byTrigger.id) }, next: { outcome: stepOf(b, next)?.outcome, attention: raised.has(byNext.id) } },
        `trigger: ${stepOf(a, named)?.reason}\nnext: ${stepOf(b, next)?.reason}`,
      ).toEqual({ trigger: { outcome: 'skipped', attention: true }, next: { outcome: 'skipped', attention: true } });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Kim').id, { builtIn: 'user' });
    }
  }, 300_000);
});

describe('Book appointment: a given time read one way only', () => {
  interface Seen {
    booked: string[];
    outcome: string | undefined;
    warned: boolean;
  }

  async function given(calendarId: string, start: string): Promise<Seen & { reason: string }> {
    const anna = await person('Anna', 'Lindqvist');
    const step: Step = { id: key('book'), kind: 'book-appointment', calendarId, when: 'given', start };
    const made = ok<{ id: string }>(await rest(h).call('workflows.create', { name: unique('Bayside Dental booked by time'), type: 'marketing', from: manual([step]) }), 'making the workflow');
    const checked = ok<{ warnings: { stepId: string | null; message: string }[] }>(await rest(h).call('workflows.validate', { id: made.id }), 'checking the draft');
    ok(await rest(h).call('workflows.publish', { id: made.id }), 'publishing it');
    ok(await rest(h).call('workflows.enrol', { workflowId: made.id, recordIds: [anna.id] }), 'enrolling Anna');
    const run = (await runsOf(made.id, 1))[0];
    const { rows } = await h.pools.admin.query<{ start_at: Date }>("SELECT start_at FROM bookings WHERE contact_id = $1 AND status <> 'cancelled' ORDER BY start_at", [anna.id]);
    const logged = stepOf(run, step);
    return { booked: rows.map((r) => r.start_at.toISOString()), outcome: logged?.outcome === 'done' ? 'done' : 'not booked', warned: checked.warnings.some((w) => w.stepId === step.id), reason: logged?.reason ?? '' };
  }

  it("regression: a month-first date and time is booked on the Calendar's clock, month first (2/3/2027 is 3 February), with 12 AM as midnight and 12 PM as noon", async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental Brooklyn'), timeZone: zone }, zone);
    const at = (date: string, time: string) => [instant(date, time, zone)];
    const expected: Record<string, string[]> = {
      '2/3/2027 10:00': at('2027-02-03', '10:00'),
      '02/03/2027 2:30 PM': at('2027-02-03', '14:30'),
      '2/4/2027 12:00 AM': at('2027-02-04', '00:00'),
      '2/4/2027 12:30 pm': at('2027-02-04', '12:30'),
      '2027-02-05T15:00:00-05:00': ['2027-02-05T20:00:00.000Z'],
    };
    const seen: Record<string, string[]> = {};
    for (const start of Object.keys(expected)) seen[start] = (await given(cal.id, start)).booked;
    expect(seen).toEqual(expected);
  }, 300_000);

  it('regression: a time no clock shows (13 PM, 24:00, minute 60, 29 February 2027, a 13th month, an offset of 25 hours, a date alone) is not booked, and written month first or as an instant it is warned of before publishing', async () => {
    const errors = h.unexpectedErrors.length;
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental Queens'), timeZone: zone }, zone);
    const unreadable: Record<string, boolean> = {
      '13/2/2027 10:00': true,
      '2/29/2027 10:00': true,
      '2/5/2027 24:00': true,
      '2/5/2027 13:00 PM': true,
      '2/5/2027 0:30 AM': true,
      '2/5/2027 10:60': true,
      '2027-02-30T10:00:00Z': true,
      '2027-02-05T10:00:00+25:00': true,
      '2/5/2027': true,
      '2027-02-29 10:00': false,
      '2027-02-05 24:00': false,
      '2027-02-05 10:60': false,
    };
    const seen: Record<string, Seen> = {};
    for (const [start, warned] of Object.entries(unreadable)) {
      const { booked, outcome, warned: didWarn } = await given(cal.id, start);
      seen[start] = { booked, outcome, warned: warned ? didWarn : false };
    }
    expect(seen).toEqual(Object.fromEntries(Object.entries(unreadable).map(([start, warned]) => [start, { booked: [], outcome: 'not booked', warned }])));
    expect(internals(errors)).toEqual([]);
  }, 600_000);

  it('regression: a fixed time written year first that no clock shows (2027-02-29 10:00, 2027-02-05 24:00, 2027-02-05 10:60) is warned of before publishing', async () => {
    const zone = 'America/New_York';
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental Harlem'), timeZone: zone }, zone);
    const warned: Record<string, boolean> = {};
    for (const start of ['2027-02-29 10:00', '2027-02-05 24:00', '2027-02-05 10:60']) warned[start] = (await given(cal.id, start)).warned;
    expect(warned).toEqual({ '2027-02-29 10:00': true, '2027-02-05 24:00': true, '2027-02-05 10:60': true });
  }, 300_000);

  it('regression: a month-first time in the hour the clocks skip is refused, not shifted, in London and New York', async () => {
    for (const [zone, start] of [['Europe/London', '3/28/2027 1:30 AM'], ['America/New_York', '3/14/2027 2:30 AM'], ['Europe/London', '03/28/2027 01:30']] as const) {
      const { cal } = await roomCalendar(h, { name: unique('Bayside Dental early clinic'), timeZone: zone }, zone);
      const seen = await given(cal.id, start);
      expect({ zone, start, booked: seen.booked, outcome: seen.outcome }, seen.reason).toEqual({ zone, start, booked: [], outcome: 'not booked' });
      expect(seen.reason, 'it says the time does not exist then').toMatch(/does not exist|clocks change/i);
    }
  }, 300_000);
});

describe('appointment.rescheduled webhook: previousStart', () => {
  interface Delivered {
    event: string;
    data: Record<string, unknown>;
    body: string;
  }
  const deliveredTo = (name: string): Delivered[] => h.fakes.hooks.received(name).map((r) => ({ ...(JSON.parse(r.body) as { event: string; data: Record<string, unknown> }), body: r.body }));
  const EVENTS = ['appointment.booked', 'appointment.rescheduled', 'appointment.cancelled'];

  it('regression: each of two quick moves carries the time it moved from (the second, the time the first moved it to); a booking made and a cancel carry none', async () => {
    const { cal } = await roomCalendar(h, { name: unique('Bayside Dental hygiene'), timeZone: 'UTC' }, 'UTC');
    const rosa = await person('Rosa', 'Delgado');
    const day = freshDay(1);
    const at = (time: string) => `${day}T${time}:00.000Z`;
    const open = key('moves-open-');
    const sub = ok<{ id: string }>(await rest(h).call('webhooks.subscriptions.create', { events: EVENTS, url: h.fakes.hooks.url(open) }), 'the Owner subscribing');
    try {
      const booking = await book(admin(), { calendarId: cal.id, contactId: rosa.id, start: at('09:00') }, "Rosa's appointment");
      ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: at('10:00') }), 'the first move');
      ok(await admin().call('calendars.bookings.reschedule', { id: booking.id, start: at('11:00') }), 'the second move, at once');
      ok(await admin().call('calendars.bookings.cancel', { id: booking.id }), 'cancelling it');
      for (let i = 0; i < 60 && deliveredTo(open).length < 4; i++) {
        await h.engine?.settle();
        await sleep(250);
      }
      await h.engine?.settle();
      await sleep(800);
      await h.engine?.settle();
      const ms = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : null);
      const moves = (name: string) => deliveredTo(name).filter((d) => d.event === 'appointment.rescheduled');
      const others = (name: string) => deliveredTo(name).filter((d) => d.event !== 'appointment.rescheduled');
      const seen = moves(open)
        .map((d) => ({ to: ms(d.data['start']), from: ms(d.data['previousStart']) }))
        .sort((a, b) => (a.to ?? 0) - (b.to ?? 0));
      expect(seen, JSON.stringify(deliveredTo(open).map((d) => d.data))).toEqual([
        { to: Date.parse(at('10:00')), from: Date.parse(at('09:00')) },
        { to: Date.parse(at('11:00')), from: Date.parse(at('10:00')) },
      ]);
      expect(others(open).map((d) => ({ event: d.event, previousStart: 'previousStart' in d.data })).sort((a, b) => a.event.localeCompare(b.event))).toEqual([
        { event: 'appointment.booked', previousStart: false },
        { event: 'appointment.cancelled', previousStart: false },
      ]);
    } finally {
      await rest(h).call('webhooks.subscriptions.delete', { id: sub.id });
    }
  }, 300_000);
});
