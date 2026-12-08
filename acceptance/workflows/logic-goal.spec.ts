// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER as CAL_USER, WEEKDAYS, book, calendar, freshDay, hours, instant, oneUser, release, workHours } from '../_support/calendars.ts';
import { SENDER_TOOLS, sender } from '../_support/email.ts';
import { KIM, R, RUN_TOOLS, ada, addTag, bob, done, draft, email, enrol, key, live, manual, rest, settle, logOf, wait } from '../_support/workflows.ts';
import { refusedPublish, tagsOf, viewOnlyAdds } from './helpers-logic.ts';
import { ident } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'workflows.logic.goal.ac1': [...RUN_TOOLS, ...SENDER_TOOLS, 'contacts.create', 'records.tags.add'],
  'workflows.logic.goal.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.goal.ac3': ['workflows.create', 'workflows.get', 'workflows.publish', 'tags.create', 'tags.delete'],
  'workflows.logic.goal.ac4': [...RUN_TOOLS, 'contacts.create'],
  'workflows.logic.goal.ac5': [...RUN_TOOLS, 'contacts.create', 'contacts.get', 'calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'calendars.bookings.cancel'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.goal.ac1': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const a = await ada(h, expect);
    const mail = key('email');
    const goal = key('goal');
    const wf = await live(
      h,
      expect,
      'Welcome series',
      manual([wait(20), email('Day 3', 'Still thinking it over?', from.address, mail), { id: goal, kind: 'goal', condition: { tag: 'customer' }, whenUnmet: 'continue', next: null }]),
    );
    const started = await enrol(h, expect, wf.id, a.id);
    await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Ada waiting before the day-3 email');
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, KIM), R.TagsAdd, { recordId: a.id, tags: ['customer'] }, "Kim adds 'customer' to Ada");
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada reaching the goal');
    expect.ok(logOf(e, goal), 'Ada jumps to the goal');
    expect.equal(logOf(e, mail), undefined, 'the day-3 email step never runs');
    expect.equal(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length, 0, 'the day-3 email never goes');
  },

  'workflows.logic.goal.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Welcome series', { id: key('goal'), kind: 'goal', condition: { tag: 'customer' }, whenUnmet: 'continue' });
  },

  'workflows.logic.goal.ac3': async ({ h, expect }) => {
    const name = `goal-${key('t')}`.toLowerCase();
    const tag = await done(expect, rest(h, 'Acme Admin'), R.TagCreate, { name }, `adding the tag ${name}`);
    const goal = key('goal');
    const wf = await draft(h, expect, 'Welcome series', manual([wait(5), { id: goal, kind: 'goal', condition: { tag: name }, whenUnmet: 'continue', next: null }]));
    await done(expect, rest(h, 'Acme Admin'), R.TagDelete, { id: tag.id }, 'deleting the goal tag');
    await refusedPublish(h, expect, wf, goal, 'a goal on a deleted tag');
  },

  'workflows.logic.goal.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const goal = key('goal');
    const wf = await live(h, expect, 'Welcome series', manual([{ id: goal, kind: 'goal', condition: { tag: 'customer' }, whenUnmet: 'end', next: null }]));
    const started = await enrol(h, expect, wf.id, b.id);
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Bob reaching the goal');
    expect.equal(e.status, 'ended', "Bob's Enrollment ends");
    expect.equal(e.endReason, 'goal not met', "with the reason 'goal not met'");
  },

  'workflows.logic.goal.ac5': async ({ h, expect }) => {
    try {
      await workHours(h, expect, CAL_USER, hours('Europe/London', WEEKDAYS, [['09:00', '17:00']]));
      const consultation = await calendar(h, expect, 'Consultation', { assignment: oneUser(h, CAL_USER) });
      const a = await ada(h, expect);
      const goal = key('goal');
      const wf = await live(h, expect, 'Book a call', manual([wait(10), addTag('nudged'), { id: goal, kind: 'goal', condition: { event: 'booking' }, whenUnmet: 'wait', next: null }]));
      const started = await enrol(h, expect, wf.id, a.id);
      await book(h, expect, { calendarId: consultation.id, contactId: a.id, start: instant(freshDay(2), '11:00', 'Europe/London') }, 'Ada books');
      const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada reaching the goal');
      expect.ok(logOf(e, goal), 'she jumps straight to the goal');
      expect.ok(!(await tagsOf(h, expect, a.id)).includes('nudged'), 'the steps before the goal are skipped');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
