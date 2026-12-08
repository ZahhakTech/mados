// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  KIM, R, USER, W, addTag, ada, call, done, enrol, entries, forbidden, key, lacking, live, manual, mentions, many, refused, rest, run, settle, sms, userId, wait,
  withRole, type Step,
} from '../_support/workflows.ts';
import { SENDER_TOOLS, sender, tagsOf, texted, textsTo } from './helpers-run.ts';

const RUN = ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.enrollment.remove.ac1': [...RUN, 'contacts.get'],
  'workflows.enrollment.remove.ac2': [...RUN],
  'workflows.enrollment.remove.ac3': [...RUN],
  'workflows.enrollment.remove.ac4': [...RUN, 'activity-log.undo'],
  'workflows.enrollment.remove.ac5': [...RUN],
  'workflows.enrollment.remove.ac6': [...RUN, 'contacts.get', ...SENDER_TOOLS],
};

export default {
  'workflows.enrollment.remove.ac1': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(4), addTag('after-removal')]));
    const a = await ada(h, expect);
    const e = await enrol(h, expect, wf.id, a.id);
    const out = await done(expect, rest(h, USER), W.EnrollmentRemove, { ids: [e.id] }, 'Sam removes Ada');
    expect.equal(out.results.map((r) => r.ok), [true], 'the removal succeeds');
    const ended = await settle(h, expect, e.id, (x) => x.status === 'ended', 'her Enrollment to end');
    expect.equal(ended.endReason, 'removed by hand', "it ends with the reason 'removed by hand'");
    expect.equal(ended.endedBy, { kind: 'user', id: userId(h, USER) }, "and the User's name");
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('after-removal'), 'no further step runs');
  },
  'workflows.enrollment.remove.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const a = await ada(h, expect);
    const e = await enrol(h, expect, wf.id, a.id);
    await withRole(h, KIM, lacking('workflows', ['edit']), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.EnrollmentRemove, { ids: [e.id] }), `removing Ada over ${d.surface}`);
    });
    const after = await settle(h, expect, e.id);
    expect.equal(after.status, 'active', 'her Enrollment carries on');
  },
  'workflows.enrollment.remove.ac3': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([addTag('welcomed')]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status === 'finished');
    await done(expect, rest(h, USER), W.EnrollmentRemove, { ids: [e.id] }, 'removing a finished Enrollment');
    expect.equal((await settle(h, expect, e.id)).status, 'finished', 'nothing changes');
  },
  'workflows.enrollment.remove.ac4': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const a = await ada(h, expect);
    const e = await enrol(h, expect, wf.id, a.id);
    await done(expect, rest(h, USER), W.EnrollmentRemove, { ids: [e.id] }, 'removing Ada');
    await settle(h, expect, e.id, (x) => x.status === 'ended', 'her Enrollment to end');
    const removal = (await entries(h, [e.id, a.id])).filter((entry) => entry.action === W.EnrollmentRemove.name).at(-1);
    expect.ok(removal, 'the removal is in the Activity log');
    const message = refused(expect, await call(rest(h, USER), R.ActivityUndo, { entryId: removal?.id ?? '' }), 'invalid_input', 'undoing the removal', 'entryId');
    mentions(expect, message, ['enrol'], 'the error says an ended Enrollment cannot be resumed, and offers to enrol Ada again');
    expect.equal((await settle(h, expect, e.id)).status, 'ended', 'the Enrollment stays ended');
  },
  'workflows.enrollment.remove.ac5': async ({ h, expect }) => {
    const waiting = key('w');
    const steps: Step[] = [
      {
        id: key('if'),
        kind: 'if-else',
        branches: [
          { id: 'quick', condition: { field: 'tags', op: 'is', value: 'quick-finish' }, next: null },
          { id: 'none', next: waiting },
        ],
      },
      { id: waiting, kind: 'wait', for: { amount: 30, unit: 'minutes' }, next: null },
    ];
    const wf = await live(h, expect, 'Welcome series', manual(steps));
    const slow = await many(h, expect, 197);
    const quick = await many(h, expect, 3, () => ({}), 'Acme', ['quick-finish']);
    const result = await done(expect, rest(h, USER), W.Enrol, { workflowId: wf.id, recordIds: [...slow, ...quick] }, 'enrolling 200 Contacts');
    expect.equal(result.enrolled.length, 200, 'all 200 are enrolled');
    const byRecord = new Map(result.enrollments.map((e) => [e.record?.id ?? '', e.id]));
    for (const id of quick) await settle(h, expect, byRecord.get(id) ?? '', (x) => x.status === 'finished', 'a quick Enrollment to finish');
    const ids = [...byRecord.values()];
    const finished = quick.map((id) => byRecord.get(id) ?? '');
    const before = (await entries(h, finished)).length;
    const out = await done(expect, rest(h, USER), W.EnrollmentRemove, { ids }, 'removing all 200 together');
    expect.equal(out.results.filter((r) => r.ok).length, 200, 'every removal succeeds: 197 end and the 3 finished ones are kept');
    for (const id of slow) expect.equal((await settle(h, expect, byRecord.get(id) ?? '', (x) => x.status === 'ended', 'an active Enrollment to end')).status, 'ended', '197 end');
    for (const id of finished) expect.equal((await settle(h, expect, id)).status, 'finished', 'the 3 finished ones stay finished');
    expect.equal((await entries(h, finished)).length, before, 'and get no new Activity log entry');
  },
  'workflows.enrollment.remove.ac6': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const wf = await live(h, expect, 'Welcome series', manual([sms('Your welcome pack', from), wait(4), addTag('after-sms')]));
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const e = await enrol(h, expect, wf.id, a.id);
    await texted(h, a.phone ?? '', mark);
    await done(expect, rest(h, USER), W.EnrollmentRemove, { ids: [e.id] }, 'removing Ada once her SMS is with the provider');
    await settle(h, expect, e.id, (x) => x.status === 'ended', 'her Enrollment to end');
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect.equal(textsTo(h, a.phone ?? '', mark).length, 1, 'the SMS is not sent a second time (nor recalled)');
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('after-sms'), 'no later step runs');
  },
} satisfies Bindings;
