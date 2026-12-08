// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { USER as CAL_USER, WEEKDAYS, book, calendar, freshDay, hours, instant, oneUser, release, workHours } from '../_support/calendars.ts';
import {
  RUN_TOOLS, USER, VIEW_ONLY, W, KIM, ada, addTag, approvalOf, call, done, enrol, live, many, poll, rest, settle, stepLog, userId, wait, withRole,
  type Step,
} from '../_support/workflows.ts';

const TEST = 'abtest';

function abTest(autoEnd = false, hold = 3): Step[] {
  return [
    {
      id: TEST,
      kind: 'ab-test',
      goal: { event: 'booking', withinDays: 7 },
      autoEnd,
      branches: [{ id: 'a', name: 'A', percent: 50, next: 'holdA' }, { id: 'b', name: 'B', percent: 50, next: 'holdB' }],
    },
    { ...wait(hold, 'seconds', 'holdA'), next: 'tagA' } as Step,
    { ...addTag('path-a', 'tagA'), next: null } as Step,
    { ...wait(hold, 'seconds', 'holdB'), next: 'tagB' } as Step,
    { ...addTag('path-b', 'tagB'), next: null } as Step,
  ];
}

async function through(h: Harness, expect: Expect, workflowId: string, ids: readonly string[]): Promise<Map<string, string>> {
  await done(expect, rest(h, USER), W.Enrol, { workflowId, recordIds: [...ids] }, `enrolling ${ids.length} Contacts`);
  return poll(async () => {
    const paths = new Map<string, string>();
    let cursor: string | undefined;
    for (;;) {
      const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId, stepId: TEST, limit: 200, ...(cursor ? { cursor } : {}) }, 'listing Enrollments at the test');
      for (const e of list.enrollments) if (e.step?.branch) paths.set(e.record?.id ?? '', e.step.branch);
      if (!list.cursor) break;
      cursor = list.cursor;
    }
    return ids.every((id) => paths.has(id)) ? paths : null;
  }, 'every Contact to pass the test step', 120_000);
}

async function bookAll(h: Harness, expect: Expect, contactIds: readonly string[]): Promise<void> {
  await workHours(h, expect, CAL_USER, hours('Europe/London', WEEKDAYS, [['09:00', '17:00']]));
  const consultation = await calendar(h, expect, 'Consultation', { assignment: oneUser(h, CAL_USER) });
  let day = freshDay(0);
  let slot = 0;
  for (const contactId of contactIds) {
    if (slot === 16) {
      day = freshDay(0);
      slot = 0;
    }
    const minutes = 9 * 60 + slot * 30;
    const time = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    await book(h, expect, { calendarId: consultation.id, contactId, start: instant(day, time, 'Europe/London') }, 'a Contact on path B books');
    slot++;
  }
}

const BOOK = ['calendars.create', 'calendars.schedules.set', 'calendars.bookings.create', 'calendars.bookings.cancel'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.logic.ab-test.ac1': [...RUN_TOOLS, ...BOOK, 'contacts.create', 'contacts.import.start', 'contacts.import.get'],
  'workflows.logic.ab-test.ac2': [...RUN_TOOLS, 'contacts.create'],
  'workflows.logic.ab-test.ac3': [...RUN_TOOLS],
  'workflows.logic.ab-test.ac4': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.logic.ab-test.ac5': [...RUN_TOOLS, ...BOOK, 'contacts.create', 'workflows.versions.list'],
  'workflows.logic.ab-test.ac6': [...RUN_TOOLS, 'contacts.create', 'approvals.get', 'workflows.versions.list'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.ab-test.ac1': async ({ h, expect }) => {
    try {
      const ids = await many(h, expect, 200);
      const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(), settings: {} });
      const paths = await through(h, expect, wf.id, ids);
      const onB = ids.filter((id) => paths.get(id) === 'b').slice(0, 10);
      await bookAll(h, expect, onB);
      const stats = await poll(async () => {
        const s = await done(expect, rest(h, USER), W.StatsGet, { workflowId: wf.id }, 'reading the stats');
        const test = s.tests.find((t) => t.stepId === TEST);
        const b = test?.paths.find((p) => p.branch === 'b');
        return test && b && Math.round(b.goalRate * b.count) >= 10 ? test : null;
      }, 'the 10 bookings to count toward path B', 60_000).catch(async () => {
        const s = await done(expect, rest(h, USER), W.StatsGet, { workflowId: wf.id }, 'reading the stats');
        const test = s.tests.find((t) => t.stepId === TEST);
        if (!test) throw new Error('the stats show no test');
        return test;
      });
      const a = stats.paths.find((p) => p.branch === 'a');
      const b = stats.paths.find((p) => p.branch === 'b');
      expect.equal((a?.count ?? 0) + (b?.count ?? 0), 200, 'each path shows its count, 200 in all');
      expect.ok(b !== undefined && Math.abs(b.goalRate - 10 / b.count) < 0.001, `path B's booking rate is 10 of its count, got ${JSON.stringify(b)}`);
      expect.equal(a?.goalRate, 0, "path A's booking rate is 0");
      expect.ok(stats.paths.every((p) => p.confidence >= 0 && p.confidence <= 1), 'each path says how sure the result is');
    } finally {
      await release(h);
    }
  },

  'workflows.logic.ab-test.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(), settings: {} });
    await through(h, expect, wf.id, [(await ada(h, expect)).id]);
    await withRole(h, KIM, VIEW_ONLY, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
        expect.refused(await call(d, W.AbTestEnd, { workflowId: wf.id, stepId: TEST, winner: 'b' }), 'forbidden', `ending the test over ${d.surface}`);
      }
    });
    const versions = await done(expect, rest(h, USER), W.VersionList, { workflowId: wf.id }, 'listing versions');
    expect.equal(versions.live, 1, 'nothing changes');
  },

  'workflows.logic.ab-test.ac3': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(), settings: {} });
    const outcome = await call(rest(h, USER), W.AbTestEnd, { workflowId: wf.id, stepId: TEST, winner: 'b' });
    expect.refused(outcome, 'invalid_input', 'ending a test nobody reached');
    expect.ok(!outcome.ok && /result/i.test(`${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`), 'the error says there are no results yet');
    expect.equal((await done(expect, rest(h, USER), W.VersionList, { workflowId: wf.id }, 'listing versions')).live, 1, 'nothing changes');
  },

  'workflows.logic.ab-test.ac4': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(false, 15), settings: {} });
    const ids: string[] = [];
    let paths = new Map<string, string>();
    for (let round = 0; round < 6 && !ids.some((id) => paths.get(id) === 'a'); round++) {
      const more = await many(h, expect, 8);
      ids.push(...more);
      paths = await through(h, expect, wf.id, more);
    }
    const onA = ids.filter((id) => paths.get(id) === 'a');
    expect.ok(onA.length > 0, 'some Enrollments are on path A');
    const ended = await done(expect, rest(h, USER), W.AbTestEnd, { workflowId: wf.id, stepId: TEST, winner: 'b' }, "ending the test with 'B' as the winner");
    expect.equal(ended.version.number, 2, 'a new version is published');
    expect.equal(ended.version.kind, 'ab-test-end', 'made by ending the test');
    const late = await ada(h, expect);
    const started = await enrol(h, expect, wf.id, late.id);
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'a new Enrollment finishing');
    expect.equal(stepLog(expect, e, TEST, 'the test step').branch, 'b', 'the new version sends everyone to B');
    await poll(async () => {
      const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId: wf.id, version: 1, limit: 200 }, 'listing version 1 Enrollments');
      return list.enrollments.filter((x) => onA.includes(x.record?.id ?? '')).every((x) => x.status === 'finished') ? true : null;
    }, 'the Enrollments on A to finish', 60_000);
    const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId: wf.id, stepId: 'tagA', limit: 200 }, 'listing Enrollments that tagged path A');
    for (const id of onA) expect.ok(list.enrollments.some((x) => x.record?.id === id), 'Enrollments already on A carry on there');
  },

  'workflows.logic.ab-test.ac5': async ({ h, expect }) => {
    try {
      const ids = await many(h, expect, 60);
      const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(true), settings: {} });
      const paths = await through(h, expect, wf.id, ids);
      await bookAll(h, expect, ids.filter((id) => paths.get(id) === 'b'));
      const version = await poll(async () => {
        const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: wf.id }, 'listing versions');
        return list.versions.find((v) => v.kind === 'ab-test-end') ?? null;
      }, 'the test to end by itself', 120_000);
      const sam = userId(h, USER);
      expect.ok(version.publishedBy.id === sam || version.onBehalfOf === sam, `the history names the original publisher, Sam, got ${JSON.stringify(version)}`);
      expect.equal((await done(expect, rest(h, USER), W.VersionList, { workflowId: wf.id }, 'listing versions')).live, version.number, 'the new version is live');
    } finally {
      await release(h);
    }
  },

  'workflows.logic.ab-test.ac6': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Offer test', { triggers: [], steps: abTest(), settings: {} });
    await through(h, expect, wf.id, [(await ada(h, expect)).id]);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    approvalOf(expect, await call(assistant, W.AbTestEnd, { workflowId: wf.id, stepId: TEST, winner: 'b' }), 'the assistant ending the test');
    expect.equal((await done(expect, rest(h, USER), W.VersionList, { workflowId: wf.id }, 'listing versions')).live, 1, 'the test runs until a person approves');
  },
} satisfies Bindings;
