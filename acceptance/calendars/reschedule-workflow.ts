// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Bindings, StepContext } from '../../tests/src/acceptance/types.ts';
import { ADMIN, K, addDays, allDay, book, calendar, cast, done, forbidden, freshDay, instant, oneUser, refused, release, rest, visitor, withRole, workHours } from '../_support/calendars.ts';
import { W, chain, draft, get, lacking, live, note, outputOf, settle, trigger } from '../_support/workflows.ts';

const KIND = 'appointment.rescheduled';
const ZONE = 'Europe/London';
const BOOK = ['calendars.create', 'calendars.schedules.set', 'contacts.create', 'calendars.bookings.create', 'calendars.bookings.cancel', 'workflows.enrollments.list'] as const;

export const rescheduleTools = {
  'calendars.trigger.rescheduled.ac1': [...BOOK, 'workflows.enrollments.get'],
  'calendars.trigger.rescheduled.ac2': [...BOOK, 'workflows.enrollments.get'],
  'calendars.trigger.rescheduled.ac3': BOOK,
  'calendars.trigger.rescheduled.ac4': ['calendars.create', 'workflows.get'],
  'calendars.trigger.rescheduled.ac5': ['calendars.create', 'workflows.get', 'workflows.update', 'workflows.list'],
};

function definition(calendarId: string) {
  return chain([trigger(KIND, { calendarId })], [note('{{trigger.previousStart}}|{{trigger.start}}', 'moveTimes')], { reentry: true });
}

async function appointment({ h, expect }: StepContext) {
  await workHours(h, expect, 'Sam', allDay(ZONE));
  const cal = await calendar(h, expect, 'Intro call', { timeZone: ZONE, assignment: oneUser(h, 'Sam') });
  const wf = await live(h, expect, 'When an intro call moves', definition(cal.id), { who: ADMIN });
  const ada = await cast(h, expect, 'Ada Lovelace');
  const day = freshDay(1);
  const at = (daysLater: number) => instant(addDays(day, daysLater), '10:00', ZONE);
  const booking = await book(h, expect, { calendarId: cal.id, contactId: ada.id, start: at(0) }, 'Sam books Ada');
  return { wf, cal, ada, booking, at };
}

async function runs({ h, expect }: StepContext, workflowId: string) {
  await h.engine?.settle();
  return (await done(expect, rest(h, ADMIN), W.EnrollmentList, { workflowId, limit: 20 }, 'reading all Enrollments in this workflow')).enrollments;
}

async function moved(ctx: StepContext, a: Awaited<ReturnType<typeof appointment>>, from: number, to: number) {
  const { h, expect } = ctx;
  const entries = await runs(ctx, a.wf.id);
  expect.equal(entries.map((e) => e.record?.id), Array.from({ length: to }, () => a.ada.id), 'each move enrolled Ada exactly once');
  const latest = entries[0];
  if (!latest) throw new Error('The move made no Enrollment');
  const finished = await settle(h, expect, latest.id, (e) => e.status === 'finished', 'the moved appointment note to finish', ADMIN);
  const body = outputOf(expect, finished, 'moveTimes', 'the note with the appointment times')['body'];
  const times = String(body).split('|').map((s) => Date.parse(s));
  expect.equal(times, [Date.parse(a.at(from)), Date.parse(a.at(to))], 'the note gives the previous and new times, in that order');
  return finished.id;
}

export const rescheduleBindings = {
  'calendars.trigger.rescheduled.ac1': async (ctx) => {
    const { h, expect } = ctx;
    try {
      const catalogue = await done(expect, rest(h, ADMIN), W.TriggersList, { kinds: [KIND] }, 'finding the appointment rescheduled trigger');
      expect.equal(catalogue.triggers.map((t) => t.kind), [KIND], 'the trigger is available to the Admin');
      const a = await appointment(ctx);
      await done(expect, rest(h, 'Sam'), K.BookingReschedule, { id: a.booking.id, start: a.at(1) }, 'Sam moves Ada to tomorrow');
      await moved(ctx, a, 0, 1);
    } finally {
      await release(h);
    }
  },

  'calendars.trigger.rescheduled.ac2': async (ctx) => {
    const { h, expect } = ctx;
    try {
      const a = await appointment(ctx);
      await done(expect, rest(h, 'Sam'), K.BookingReschedule, { id: a.booking.id, start: a.at(1) }, 'Sam first moves Ada to tomorrow');
      const first = await moved(ctx, a, 0, 1);
      const link = a.booking.selfService;
      if (!link) throw new Error('Ada did not receive a change link');
      await done(expect, visitor(h), K.BookingReschedule, { id: a.booking.id, token: link.token, start: a.at(2) }, 'Ada moves the booking through her change link');
      const second = await moved(ctx, a, 1, 2);
      expect.ok(second !== first, 'the second move started a new Enrollment');
    } finally {
      await release(h);
    }
  },

  'calendars.trigger.rescheduled.ac3': async (ctx) => {
    const { h, expect } = ctx;
    try {
      const a = await appointment(ctx);
      await done(expect, rest(h, 'Sam'), K.BookingCancel, { id: a.booking.id }, 'Sam cancels the appointment');
      await book(h, expect, { calendarId: a.cal.id, contactId: a.ada.id, start: a.at(1) }, 'Sam books Ada again');
      expect.equal(await runs(ctx, a.wf.id), [], 'cancelling and making a new booking enrolls nobody');
    } finally {
      await release(h);
    }
  },

  'calendars.trigger.rescheduled.ac4': async ({ h, expect }) => {
    const cal = await calendar(h, expect, 'Intro call', { assignment: oneUser(h, 'Sam') });
    const wf = await draft(h, expect, 'Intro call changes', definition(cal.id), { who: ADMIN });
    await withRole(h, 'Sam', lacking('workflows', ['publish']), async () => {
      forbidden(expect, await rest(h, 'Sam').call('workflows.publish', { id: wf.id }), 'editing rights alone cannot publish the move trigger');
    });
    expect.equal((await get(h, expect, wf.id, ADMIN)).liveVersion, null, 'no version was published');
    await withRole(h, 'Sam', lacking('workflows', ['edit']), async () => {
      await done(expect, rest(h, 'Sam'), W.WorkflowPublish, { id: wf.id }, 'Sam publishes the prepared draft with an explicit publish grant');
    });
    expect.equal((await get(h, expect, wf.id, ADMIN)).liveVersion, 1, 'the approved draft is now live');
  },

  'calendars.trigger.rescheduled.ac5': async ({ h, expect }) => {
    const birch = await calendar(h, expect, 'Birch appointment', { assignment: oneUser(h, 'Lee') }, { subAccount: 'Birch' });
    const wf = await draft(h, expect, 'Intro call changes', undefined, { who: ADMIN });
    const outside = definition(birch.id);
    const admin = rest(h, ADMIN);
    for (const edit of [{ definition: outside }, { patch: { steps: outside.steps, triggers: outside.triggers } }]) {
      const denied = await admin.call('workflows.update', { id: wf.id, ...edit });
      const problem = refused(expect, denied, 'invalid_input', 'saving the move trigger with a Calendar outside Acme');
      expect.ok(/calendar/i.test(problem), 'the error identifies the Calendar setting');
      const after = await get(h, expect, wf.id, ADMIN);
      expect.equal([after.revision, after.draft], [wf.revision, wf.draft], 'the saved draft is unchanged');
    }
    const name = 'Calendar outside the business';
    const denied = await admin.call('workflows.create', { name, type: 'marketing', from: outside });
    const problem = refused(expect, denied, 'invalid_input', 'creating the same workflow in a single call');
    expect.ok(/calendar/i.test(problem), 'creation identifies the Calendar setting too');
    const listed = await done(expect, admin, W.WorkflowList, { q: name }, 'looking for the rejected workflow');
    expect.equal(listed.workflows.length, 0, 'the rejected workflow was never created');
  },
} satisfies Bindings;
