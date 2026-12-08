// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  KIM, NO_VIEW, USER, W, ada, call, done, draft, enrollmentsOf, forbidden, key, live, manual, many, poll, publish, refused, rest, save, settle, wait, withRole,
  type Step,
} from '../_support/workflows.ts';
import { SENDER_TOOLS, sender, today } from './helpers-run.ts';

const RUN = ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.list', 'workflows.enrollments.get', 'contacts.create'] as const;

async function sorter(h: Harness, expect: Expect): Promise<{ id: string; waitId: string; smsId: string }> {
  const from = await sender(h, expect);
  const [waitId, smsId] = [key('wait'), key('sms')];
  const steps: Step[] = [
    {
      id: key('if'),
      kind: 'if-else',
      branches: [
        { id: 'waits', condition: { field: 'tags', op: 'is', value: 'stats-wait' }, next: waitId },
        { id: 'texts', condition: { field: 'tags', op: 'is', value: 'stats-skip' }, next: smsId },
        { id: 'none', next: null },
      ],
    },
    { id: waitId, kind: 'wait', for: { amount: 30, unit: 'minutes' }, next: null },
    { id: smsId, kind: 'send', channel: 'sms', body: 'A quick hello', channelAccountId: from, next: null },
  ];
  const wf = await live(h, expect, 'Welcome series', manual(steps));
  return { id: wf.id, waitId, smsId };
}

async function enrolAll(h: Harness, expect: Expect, workflowId: string, ids: readonly string[]): Promise<void> {
  const result = await done(expect, rest(h, USER), W.Enrol, { workflowId, recordIds: [...ids] }, `enrolling ${ids.length} Contacts`);
  expect.equal(result.enrolled.length, ids.length, 'all are enrolled');
  for (const e of result.enrollments) await settle(h, expect, e.id);
}

export const uses: BindingFile['uses'] = {
  'workflows.stats.ac1': [...RUN, ...SENDER_TOOLS],
  'workflows.stats.ac2': [...RUN],
  'workflows.stats.ac3': [...RUN, 'workflows.update'],
  'workflows.stats.ac4': [...RUN, 'workflows.update'],
  'workflows.stats.ac5': [...RUN, ...SENDER_TOOLS],
  'workflows.stats.ac6': ['workflows.create', 'workflows.publish', 'workflows.test.start', 'workflows.test.get', 'workflows.enrollments.list', 'contacts.create'],
};

export default {
  'workflows.stats.ac1': async ({ h, expect }) => {
    const wf = await sorter(h, expect);
    const finished = await many(h, expect, 60);
    const waiting = await many(h, expect, 30, () => ({}), 'Acme', ['stats-wait']);
    const skipped = await many(h, expect, 10, () => ({}), 'Acme', ['stats-skip']);
    await enrolAll(h, expect, wf.id, [...finished, ...waiting, ...skipped]);
    const stats = await done(expect, rest(h, USER), W.StatsGet, { workflowId: wf.id, from: today() }, "this week's stats");
    expect.equal(stats.totals.enrolled, 100, 'the workflow shows 100 enrolled');
    expect.equal(stats.totals.active, 30, '30 are waiting');
    const at = (id: string) => stats.steps.find((s) => s.stepId === id);
    expect.equal(at(wf.waitId)?.waiting, 30, 'the wait step shows 30 waiting');
    expect.equal(at(wf.smsId)?.skipped, 10, 'the SMS step shows 10 skipped');
    expect.equal(stats.totals.finished + stats.totals.active + stats.totals.ended, 100, 'every Enrollment is counted once');
  },
  'workflows.stats.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    await withRole(h, KIM, NO_VIEW, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.StatsGet, { workflowId: wf.id }), `opening its stats over ${d.surface}`);
    });
  },
  'workflows.stats.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([wait(10, 'minutes', 'a')]));
    await publish(h, expect, made.id);
    await save(h, expect, made.id, manual([wait(20, 'minutes', 'b')]));
    await publish(h, expect, made.id);
    const message = refused(expect, await call(rest(h, USER), W.StatsGet, { workflowId: made.id, version: 7 }), 'invalid_input', 'the stats of version 7', 'version');
    expect.ok(message.includes('7'), `the error says there is no version 7, got ${message}`);
  },
  'workflows.stats.ac4': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([wait(30, 'minutes', 'a')]));
    await publish(h, expect, made.id);
    await enrolAll(h, expect, made.id, await many(h, expect, 40));
    await save(h, expect, made.id, manual([wait(40, 'minutes', 'b')]));
    await publish(h, expect, made.id);
    await enrolAll(h, expect, made.id, await many(h, expect, 60));
    const v1 = await done(expect, rest(h, USER), W.StatsGet, { workflowId: made.id, version: 1 }, 'version 1');
    const v2 = await done(expect, rest(h, USER), W.StatsGet, { workflowId: made.id, version: 2 }, 'version 2');
    expect.equal(v1.totals.enrolled, 40, 'version 1 shows its 40');
    expect.equal(v2.totals.enrolled, 60, 'version 2 shows its 60');
    expect.ok(!v1.steps.some((s) => s.stepId === 'b') && !v2.steps.some((s) => s.stepId === 'a'), "each version shows only its own steps' counts");
  },
  'workflows.stats.ac5': async ({ h, expect }) => {
    const wf = await sorter(h, expect);
    const skipped = await many(h, expect, 10, () => ({}), 'Acme', ['stats-skip']);
    await enrolAll(h, expect, wf.id, skipped);
    const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId: wf.id, stepId: wf.smsId, outcome: 'skipped', limit: 200 }, 'opening the skipped count');
    expect.equal(new Set(list.enrollments.map((e) => e.record?.id ?? null)), new Set(skipped), 'the 10 Enrollments show');
    for (const e of list.enrollments) expect.ok((e.step?.reason ?? '').length > 0, `each with its skip reason, got ${JSON.stringify(e.step)}`);
  },
  'workflows.stats.ac6': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(1, 'seconds')]));
    const a = await ada(h, expect);
    for (let i = 0; i < 5; i++) {
      const test = await done(expect, rest(h, KIM), W.TestStart, { workflowId: wf.id, recordId: a.id, live: true, skipWaits: true }, `test run ${i + 1}`);
      await poll(async () => ((await done(expect, rest(h, KIM), W.TestGet, { id: test.id }, 'reading the test')).status === 'finished' ? true : null), 'the test to finish');
    }
    const stats = await done(expect, rest(h, USER), W.StatsGet, { workflowId: wf.id, from: today() }, "today's stats");
    expect.equal(stats.totals.enrolled, 0, 'the tests are not counted');
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 0, 'nor listed as live Enrollments');
  },
} satisfies Bindings;
