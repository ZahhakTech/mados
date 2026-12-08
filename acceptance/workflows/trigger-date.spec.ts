// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { T as TK, task } from '../_support/crm.ts';
import { ADMIN, C, KIM, R, USER, W, ada, bob, cast, chain, done, enrollmentsOf, key, live, notified, passTo, rest, trigger, addTag, userId, type Step } from '../_support/workflows.ts';
import { DAY, HOUR, PARIS, nextLocal } from './helpers-clock.ts';
import { instant } from '../_support/calendars.ts';
import { LISTEN_TOOLS, refusedTrigger, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;

function nextDate(h: Harness, monthDay: string, time: string, timeZone: string, leap?: boolean): number {
  const now = nextLocal(h, null, '00:00', timeZone) - DAY;
  for (let year = new Date(now).getUTCFullYear(); ; year++) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    if (leap !== undefined && isLeap !== leap) continue;
    const at = Date.parse(instant(`${year}-${monthDay}`, time, timeZone));
    if (at > now + DAY) return at;
  }
}

async function count(h: Harness, expect: Expect, workflowId: string, recordId: string): Promise<number> {
  return (await enrollmentsOf(h, expect, workflowId, recordId)).length;
}

function birthday(h: Harness, expect: Expect) {
  return live(h, expect, 'Birthday', chain([trigger(T.dateField, { field: 'dateOfBirth', offsetDays: 0, at: '09:00', yearly: true })], [addTag(`birthday ${key('m')}`)]));
}

const TOOLS = [...LISTEN_TOOLS, 'workflows.update', 'contacts.create', 'contacts.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.trigger.date.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.date.ac3': ['workflows.create', 'workflows.get'],
  'workflows.trigger.date.ac1': TOOLS,
  'workflows.trigger.date.ac4': [...TOOLS, 'custom-fields.list', 'custom-fields.create', 'contacts.update'],
  'workflows.trigger.date.ac5': TOOLS,
  'workflows.trigger.date.ac6': TOOLS,
  'workflows.trigger.date.ac7': [...TOOLS, 'tasks.create', 'tasks.get', 'notifications.list'],
};

export default {
  'workflows.trigger.date.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Birthday', trigger(T.dateField, { field: 'dateOfBirth', offsetDays: 0, at: '09:00', yearly: true }));
  },

  'workflows.trigger.date.ac3': async ({ h, expect }) => {
    const text = await refusedTrigger(h, expect, 'Renewal reminder', trigger(T.dateField, { field: 'city', offsetDays: -3, at: '09:00', yearly: false }), 'definition.triggers.0.options');
    expect.ok(/city/i.test(text) && /date/i.test(text), `the error says City is not a date field, got ${text}`);
  },
  'workflows.trigger.date.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect, { dateOfBirth: '1990-03-12', timeZone: PARIS });
    const wf = await birthday(h, expect);
    const at = nextDate(h, '03-12', '09:00', PARIS);
    await passTo(h, at - 60_000);
    expect.equal(await count(h, expect, wf.id, a.id), 0, 'Ada is not enrolled at 8:59 Paris time');
    await passTo(h, at + 1_000);
    expect.equal(await count(h, expect, wf.id, a.id), 1, 'Ada is enrolled at 9:00 Paris time');
    await passTo(h, at + 6 * HOUR);
    expect.equal(await count(h, expect, wf.id, a.id), 1, 'once');
  },

  'workflows.trigger.date.ac4': async ({ h, expect }) => {
    const fields = await done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'contact' }, 'listing custom fields');
    const renewal = fields.fields.find((f) => f.key === 'renewal') ?? (await done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name: 'Renewal', type: 'date' }, "adding the date field 'Renewal'"));
    const may20 = nextDate(h, '05-20', '09:00', 'UTC');
    const year = new Date(may20).getUTCFullYear();
    const a = await ada(h, expect, { fields: { [renewal.key]: `${year}-05-20` } });
    const wf = await live(h, expect, 'Renewal reminder', chain([trigger(T.dateField, { field: renewal.key, offsetDays: -3, at: '09:00', yearly: false })], [addTag(`renewal ${key('m')}`)], { timeZone: 'UTC' }));
    await passTo(h, may20 - 4 * DAY);
    await done(expect, rest(h, USER), C.ContactUpdate, { id: a.id, fields: { [renewal.key]: `${year}-05-30` } }, "moving Ada's 'Renewal' to 30 May");
    await passTo(h, may20 - 3 * DAY + HOUR);
    expect.equal(await count(h, expect, wf.id, a.id), 0, 'she is not enrolled on 17 May');
    const may27 = may20 + 10 * DAY - 3 * DAY;
    await passTo(h, may27 - 60_000);
    expect.equal(await count(h, expect, wf.id, a.id), 0, 'nor before 9:00 on 27 May');
    await passTo(h, may27 + 1_000);
    expect.equal(await count(h, expect, wf.id, a.id), 1, 'she is enrolled on 27 May');
  },

  'workflows.trigger.date.ac5': async ({ h, expect }) => {
    const leapDay = nextDate(h, '02-29', '00:00', 'UTC', true);
    if (leapDay < nextDate(h, '02-28', '09:00', 'UTC', false)) await passTo(h, leapDay + DAY);
    const b = await bob(h, expect, { dateOfBirth: '2000-02-29', timeZone: 'UTC' });
    const wf = await birthday(h, expect);
    const feb28 = nextDate(h, '02-28', '09:00', 'UTC', false);
    await passTo(h, feb28 - 60_000);
    expect.equal(await count(h, expect, wf.id, b.id), 0, 'Bob is not enrolled before 9:00 on 28 February');
    await passTo(h, feb28 + 1_000);
    expect.equal(await count(h, expect, wf.id, b.id), 1, 'Bob is enrolled on 28 February of a year with no 29 February');
  },

  'workflows.trigger.date.ac6': async ({ h, expect }) => {
    const c = await cast(h, expect, 'Cy');
    const a = await ada(h, expect, { dateOfBirth: '1990-03-12', timeZone: 'UTC' });
    const wf = await birthday(h, expect);
    const from = nextLocal(h, null, '00:00', 'UTC');
    await passTo(h, from + 366 * DAY);
    expect.equal(await count(h, expect, wf.id, c.id), 0, 'Cy is never enrolled');
    expect.equal(await count(h, expect, wf.id, a.id), 1, 'while Ada is, on her birthday');
  },

  'workflows.trigger.date.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const notifyId = key('notify');
    const steps: Step[] = [{ id: notifyId, kind: 'notify', to: [{ userId: userId(h, KIM) }], title: 'A Task is due soon' }];
    const wf = await live(h, expect, 'Task due soon', chain([trigger(T.taskDue, { offsetMinutes: -60 })], steps));
    const due = nextLocal(h, null, '15:00', 'UTC', 2 * HOUR);
    const t = await task(h, expect, 'Call Ada back', { recordIds: [a.id], assigneeIds: [userId(h, KIM)], dueAt: new Date(due).toISOString() }, KIM);
    await passTo(h, due - HOUR - 60_000);
    expect.equal(await count(h, expect, wf.id, t.id), 0, 'the Task is not enrolled more than an hour before');
    await passTo(h, due - HOUR + 1_000);
    expect.equal(await count(h, expect, wf.id, t.id), 1, 'the Task is enrolled within 1 hour of its due time');
    expect.ok((await notified(h, expect, KIM, t.id)) > 0, 'and a step notifies Kim');
    expect.equal((await done(expect, rest(h, KIM), TK.TaskGet, { id: t.id }, 'reading the Task')).id, t.id, 'the Task is the enrolled Record');
  },
} satisfies Bindings;
