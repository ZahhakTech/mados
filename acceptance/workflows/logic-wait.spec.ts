// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, R, RUN_TOOLS, USER, ada, addTag, bob, branchOf, clock, done, key, live, manual, passTo, rest, settle, enrol, stepLog, wait, enrollment, type Step,
} from '../_support/workflows.ts';
import { TEXTED_TOOLS, texted } from '../_support/messaging.ts';
import { DAY, PARIS, localText, nextLocal, weekdayOf } from './helpers-clock.ts';
import { refusedSave, tagsOf, viewOnlyAdds } from './helpers-logic.ts';

const RENEWAL_TOOLS = ['custom-fields.list', 'custom-fields.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.logic.wait.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.wait.ac3': ['workflows.create', 'workflows.get'],
  'workflows.logic.wait.ac6': [...RUN_TOOLS, ...RENEWAL_TOOLS, 'contacts.create', 'contacts.update', 'contacts.get'],
  'workflows.logic.wait.ac7': [...RUN_TOOLS, 'contacts.create', 'contacts.get', 'records.tags.add'],
  'workflows.logic.wait.ac1': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.logic.wait.ac4': [...RUN_TOOLS, ...TEXTED_TOOLS, 'contacts.get'],
  'workflows.logic.wait.ac5': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.logic.wait.ac8': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
};

export const pending: BindingFile['pending'] = {
};

async function renewalField(h: Harness, expect: Expect) {
  const list = await done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'contact' }, 'listing custom fields');
  return list.fields.find((f) => f.key === 'renewal') ?? done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name: 'Renewal', type: 'date' }, "adding the date field 'Renewal'");
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

export default {
  'workflows.logic.wait.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Welcome series', wait(1, 'days'));
  },

  'workflows.logic.wait.ac3': async ({ h, expect }) => {
    await refusedSave(h, expect, 'Welcome series', manual([wait(-2, 'days', 'w1')]), 'definition.steps.0', "saving a wait of minus 2 days names the wait's duration");
  },

  'workflows.logic.wait.ac6': async ({ h, expect }) => {
    const renewal = await renewalField(h, expect);
    const a = await ada(h, expect, { fields: { [renewal.key]: day(60) } });
    const waitId = key('wait');
    const wf = await live(h, expect, 'Renewal reminder', manual([{ id: waitId, kind: 'wait', until: { field: { name: renewal.key, offsetDays: -7 } } }, addTag('renewal-due')]));
    const started = await enrol(h, expect, wf.id, a.id);
    const first = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Ada waiting for her renewal');
    expect.equal(first.waitingOn?.until?.slice(0, 10), day(53), "the wait ends 7 days before Ada's 'Renewal'");
    await done(expect, rest(h, USER), C.ContactUpdate, { id: a.id, fields: { [renewal.key]: day(90) } }, "moving Ada's 'Renewal' a month later");
    const moved = await settle(h, expect, started.id, (e) => e.waitingOn?.until?.slice(0, 10) === day(83), 'the wait moving with the date');
    expect.equal(moved.status, 'active', 'Ada still waits');
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('renewal-due'), 'nothing after the wait has run');
  },

  'workflows.logic.wait.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const waitId = key('wait');
    const wf = await live(h, expect, 'Old date', manual([{ id: waitId, kind: 'wait', until: { at: '2026-03-01T09:00:00Z' } }, addTag('moved-on')]));
    const started = await enrol(h, expect, wf.id, a.id);
    const e = await settle(h, expect, started.id, (x) => x.status === 'finished', 'Ada moving on at once', USER, 20_000);
    const entry = stepLog(expect, e, waitId, 'the wait');
    expect.ok((entry.reason ?? '').toLowerCase().includes('passed'), `her log says the date had passed, got ${entry.reason}`);
    expect.ok((await tagsOf(h, expect, a.id)).includes('moved-on'), 'the step after the wait ran');
  },
  'workflows.logic.wait.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const waitId = key('wait');
    const tagId = key('tag');
    const wf = await live(h, expect, 'Welcome series', manual([wait(3, 'days', waitId), addTag('nurtured', tagId)]));
    await passTo(h, nextLocal(h, 'mon', '10:00', 'UTC'));
    const monday = clock(h);
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Ada at the wait');
    const span = Date.parse(waiting.waitingOn?.until ?? '') - Date.parse(waiting.startedAt);
    expect.ok(Math.abs(span - 3 * DAY) < 60_000, `the wait lasts three days, got ${waiting.startedAt} to ${waiting.waitingOn?.until}`);
    const due = monday + 3 * DAY;
    expect.equal(weekdayOf(due, 'UTC'), 'thu', 'three days after Monday is Thursday');
    await passTo(h, due - 60_000);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('nurtured'), 'no tag a minute before');
    await passTo(h, due + 1_000);
    const e = await settle(h, expect, started.id, (x) => x.status === 'finished', 'Ada moving on after the wait');
    expect.ok((await tagsOf(h, expect, a.id)).includes('nurtured'), "Ada gets 'nurtured' on Thursday");
    expect.equal(stepLog(expect, e, tagId, 'the tag step').outcome, 'done', 'the tag step ran after the wait');
  },

  'workflows.logic.wait.ac4': async ({ h, expect }) => {
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    const waitId = key('wait');
    const step: Step = {
      id: waitId,
      kind: 'wait',
      event: { kind: 'reply', within: { amount: 3, unit: 'days' } },
      branches: [
        { id: 'replied', name: 'Replied', next: null },
        { id: 'no-reply', next: null },
      ],
    };
    const wf = await live(h, expect, 'Reply chaser', manual([step]));
    const from = clock(h);
    const [ea, eb] = [await enrol(h, expect, wf.id, a.id), await enrol(h, expect, wf.id, b.id)];
    for (const e of [ea, eb]) {
      const rested = await settle(h, expect, e.id, undefined, 'the Enrollment reaching the wait');
      expect.equal([rested.status, rested.currentStepId], ['active', waitId], `waiting for a reply, got ${JSON.stringify({ status: rested.status, waitingOn: rested.waitingOn, log: rested.log.at(-1) })}`);
    }
    await passTo(h, from + DAY + 3 * 3_600_000);
    await texted(h, expect, a, 'Yes, interested');
    const replied = await settle(h, expect, ea.id, (x) => x.status !== 'active', 'Ada moving on after her reply');
    expect.equal(branchOf(expect, replied, waitId, "Ada's wait"), 'replied', "Ada takes the 'replied' branch on day 2");
    expect.equal((await enrollment(h, expect, eb.id)).status, 'active', 'Bob still waits on day 2');
    await passTo(h, from + 3 * DAY - 60_000);
    expect.equal((await enrollment(h, expect, eb.id)).status, 'active', 'Bob still waits just before day 3');
    await passTo(h, from + 3 * DAY + 1_000);
    const silent = await settle(h, expect, eb.id, (x) => x.status !== 'active', 'Bob moving on on day 3');
    expect.equal(branchOf(expect, silent, waitId, "Bob's wait"), 'no-reply', "Bob takes the 'no reply' branch on day 3");
  },

  'workflows.logic.wait.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect, { timeZone: PARIS });
    const waitId = key('wait');
    const wf = await live(h, expect, 'Monday follow-up', manual([{ id: waitId, kind: 'wait', until: { weekday: 'mon', time: '09:00' } }, addTag('monday')]));
    await passTo(h, nextLocal(h, 'fri', '15:00', PARIS));
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, undefined, 'Ada reaching the wait on Friday');
    expect.equal(waiting.waitingOn?.kind, 'wait', `Ada waits, got ${JSON.stringify({ status: waiting.status, waitingOn: waiting.waitingOn, log: waiting.log.at(-1) })}`);
    const monday = nextLocal(h, 'mon', '09:00', PARIS);
    expect.equal(localText(waiting.waitingOn?.until ?? '', PARIS), localText(monday, PARIS), 'the wait ends on Monday at 9:00 Paris time');
    await passTo(h, monday - 60_000);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('monday'), 'she is still waiting at 8:59');
    await passTo(h, monday + 1_000);
    await settle(h, expect, started.id, (x) => x.status === 'finished', 'Ada moving on');
    expect.ok((await tagsOf(h, expect, a.id)).includes('monday'), 'she moves on at 9:00 Paris time on Monday');
  },

  'workflows.logic.wait.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const waitId = key('wait');
    const wf = await live(h, expect, 'Long wait', manual([wait(400, 'days', waitId), addTag('much-later')]));
    const from = clock(h);
    const started = await enrol(h, expect, wf.id, a.id);
    const waiting = await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'Ada at the wait');
    const span = Date.parse(waiting.waitingOn?.until ?? '') - Date.parse(waiting.startedAt);
    expect.ok(Math.abs(span - 400 * DAY) < 60_000, `the wait lasts 400 days, got ${waiting.startedAt} to ${waiting.waitingOn?.until}`);
    const due = from + 400 * DAY;
    for (const fraction of [0.25, 0.5, 0.75]) {
      await passTo(h, from + Math.floor(400 * fraction) * DAY);
      await h.engine?.deploy();
      expect.equal((await settle(h, expect, started.id, (e) => e.waitingOn?.kind === 'wait', 'still waiting after a restart')).status, 'active', 'she still waits after a restart');
    }
    await passTo(h, due - 60_000);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('much-later'), 'not a minute early');
    await passTo(h, due + 1_000);
    await settle(h, expect, started.id, (x) => x.status === 'finished', 'Ada moving on');
    expect.ok((await tagsOf(h, expect, a.id)).includes('much-later'), 'she moves on 400 days later');
  },
} satisfies Bindings;
