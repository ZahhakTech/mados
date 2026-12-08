// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER as CAL_USER, book, calendar, freshDay, hours, instant, oneUser, release, workHours, WEEKDAYS } from '../_support/calendars.ts';
import {
  ADMIN, HIDES_BUDGET, KIM, R, RUN_TOOLS, USER, W, ada, bob, branchOf, cast, chain, done, draft, enrol, enrolled, key, live, manual, rest, run, settle, stepLog, trigger, wait,
  withRole, type Step,
} from '../_support/workflows.ts';
import { numberFields, refusedPublish } from './helpers-logic.ts';

function budgetCheck(id = key('if')): Step {
  return { id, kind: 'if-else', branches: [{ id: 'high', name: 'high', condition: { field: 'budget', op: 'more_than', value: 1000 }, next: null }, { id: 'none', name: 'none', next: null }] };
}

const FIELDS = ['custom-fields.list', 'custom-fields.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.logic.if-else.ac1': [...RUN_TOOLS, ...FIELDS, 'contacts.create'],
  'workflows.logic.if-else.ac2': [...RUN_TOOLS, ...FIELDS, 'contacts.create'],
  'workflows.logic.if-else.ac3': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.logic.if-else.ac4': [...RUN_TOOLS, 'contacts.create', 'records.tags.add'],
  'workflows.logic.if-else.ac5': [...RUN_TOOLS, ...FIELDS, 'contacts.create'],
  'workflows.logic.if-else.ac6': [...RUN_TOOLS, 'contacts.create', 'calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'calendars.bookings.cancel'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.if-else.ac1': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    const b = await bob(h, expect, { fields: { budget: 500 } });
    const step = budgetCheck();
    const wf = await live(h, expect, 'Budget check', manual([step]));
    expect.equal(branchOf(expect, await run(h, expect, wf.id, a.id), step.id, 'Ada'), 'high', 'Ada takes high');
    expect.equal(branchOf(expect, await run(h, expect, wf.id, b.id), step.id, 'Bob'), 'none', 'Bob takes none');
  },

  'workflows.logic.if-else.ac2': async ({ h, expect }) => {
    await numberFields(h, expect);
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    const step = budgetCheck();
    await withRole(h, USER, HIDES_BUDGET, async () => {
      const wf = await live(h, expect, 'Budget check', manual([step]));
      const started = await enrol(h, expect, wf.id, a.id, { who: ADMIN });
      const e = await settle(h, expect, started.id, undefined, 'Ada at the branch', ADMIN);
      expect.equal(e.waitingOn?.kind, 'problem', 'the step stops on a problem');
      expect.equal(e.currentStepId, step.id, 'Ada waits at the if/else step');
      expect.ok(/permission|right|hidden|role/i.test(e.waitingOn?.reason ?? ''), `the reason is the permission, got ${e.waitingOn?.reason}`);
      expect.ok(!e.log.some((entry) => entry.stepId === step.id && entry.branch !== null), 'Ada takes no branch');
    });
  },

  'workflows.logic.if-else.ac3': async ({ h, expect }) => {
    const id = key('if');
    const wf = await draft(h, expect, 'City check', manual([{ id, kind: 'if-else', branches: [{ id: 'five', condition: { field: 'city', op: 'is', value: 5 }, next: null }, { id: 'none', next: null }] }]));
    await refusedPublish(h, expect, wf, id, 'comparing City with the number 5');
  },

  'workflows.logic.if-else.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const id = key('if');
    const wf = await live(
      h,
      expect,
      'VIP check',
      manual([wait(3), { id, kind: 'if-else', branches: [{ id: 'vip', name: 'vip', condition: { field: 'tags', op: 'is', value: 'vip' }, next: null }, { id: 'none', next: null }] }]),
    );
    const started = await enrol(h, expect, wf.id, a.id);
    await done(expect, rest(h, KIM), R.TagsAdd, { recordId: a.id, tags: ['vip'] }, "Kim adds 'vip' to Ada during the wait");
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada reaching the branch');
    expect.equal(branchOf(expect, e, id, 'Ada'), 'vip', 'the condition reads Ada as she is at that moment');
  },

  'workflows.logic.if-else.ac5': async ({ h, expect }) => {
    await numberFields(h, expect);
    const c = await cast(h, expect, 'Cy');
    const step = budgetCheck();
    const wf = await live(h, expect, 'Budget check', manual([step]));
    expect.equal(branchOf(expect, await run(h, expect, wf.id, c.id), step.id, 'Cy'), 'none', 'Cy, with no Budget, takes none');
  },

  'workflows.logic.if-else.ac6': async ({ h, expect }) => {
    try {
      await workHours(h, expect, CAL_USER, hours('Europe/London', WEEKDAYS, [['09:00', '17:00']]));
      const consultation = await calendar(h, expect, 'Consultation', { assignment: oneUser(h, CAL_USER) });
      const id = key('if');
      const wf = await live(
        h,
        expect,
        'Booking branch',
        chain(
          [trigger(W.TRIGGERS.appointmentBooked, { calendarId: consultation.id })],
          [{ id, kind: 'if-else', branches: [{ id: 'consult', name: 'consult', condition: { field: 'trigger.calendarId', op: 'is', value: consultation.id }, next: null }, { id: 'none', next: null }] }],
        ),
      );
      const a = await ada(h, expect);
      const date = freshDay(1);
      await book(h, expect, { calendarId: consultation.id, contactId: a.id, start: instant(date, '10:00', 'Europe/London') }, 'Ada books a consultation');
      const e = await settle(h, expect, (await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her booking')).id, (x) => x.status !== 'active');
      expect.equal(stepLog(expect, e, id, 'the branch').branch, 'consult', 'Ada takes consult');
    } finally {
      await release(h);
    }
  },
} satisfies Bindings;
