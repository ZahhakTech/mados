// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, KIM, NO_VIEW, USER, W, addTag, ada, bob, call, cast, done, enrol, field, forbidden, key, live, manual, note, rest, run, settle, sms, stepLog, userId,
  wait, withRole,
} from '../_support/workflows.ts';
import { SENDER_TOOLS, sender } from './helpers-run.ts';
import { ident } from '../_support/steps.ts';

const RUN = ['workflows.create', 'workflows.publish', 'workflows.enrol', 'contacts.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.history.ac1': [...RUN, ...SENDER_TOOLS],
  'workflows.history.ac2': [...RUN],
  'workflows.history.ac3': [...RUN],
  'workflows.history.ac4': [...RUN, 'custom-fields.list', 'custom-fields.create'],
  'workflows.history.ac5': [...RUN, 'contacts.erase', ...SENDER_TOOLS],
  'workflows.history.ac6': [...RUN],
  'workflows.history.ac7': [...RUN],
};

export default {
  'workflows.history.ac1': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const [tag, pause, text] = [key('tag'), key('wait'), key('sms')];
    const wf = await live(h, expect, 'Welcome series', manual([addTag('nurtured', tag), wait(3, 'seconds', pause), sms('Hello from Acme', from, text)]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status === 'finished');
    const tagged = stepLog(expect, e, tag, 'the tag step');
    expect.equal(tagged.outcome, 'done', 'the tag step ran');
    expect.ok(JSON.stringify(tagged.output ?? tagged.input).includes('nurtured'), 'its entry shows the tag added');
    const waited = stepLog(expect, e, pause, 'the wait');
    expect.equal(waited.outcome, 'done', 'the wait shows when it ended');
    const sent = stepLog(expect, e, text, 'the SMS step');
    expect.equal(sent.outcome, 'done', 'the SMS step ran');
    expect.ok(sent.messageId !== null, 'its entry names the SMS sent');
    const times = [tagged.at, waited.at, sent.at].map((t) => Date.parse(t));
    expect.ok(times.every((t, i) => i === 0 || t >= (times[i - 1] ?? 0)), 'each step has its time, in order');
    const logs = await done(expect, rest(h, USER), W.LogsList, { workflowId: wf.id, enrollmentId: e.id }, 'the step log');
    expect.ok([tag, pause, text].every((id) => logs.entries.some((entry) => entry.stepId === id)), 'the workflow step log lists each step too');
  },
  'workflows.history.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const a = await ada(h, expect);
    const e = await enrol(h, expect, wf.id, a.id);
    await withRole(h, KIM, NO_VIEW, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.EnrollmentGet, { id: e.id }), `opening the Enrollment over ${d.surface}`);
    });
  },
  'workflows.history.ac3': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const outcome = await call(rest(h, USER), W.EnrollmentList, { workflowId: wf.id, from: '2026-11-05T00:00:00Z', to: '2026-11-01T00:00:00Z' });
    expect.refused(outcome, 'invalid_input', 'a start date after the end date');
    if (!outcome.ok) expect.ok((outcome.error.fields ?? []).some((f) => f.path === 'from' || f.path === 'to'), `the error names the date filter, got ${JSON.stringify(outcome.error)}`);
  },
  'workflows.history.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const step = key('note');
    const wf = await live(h, expect, 'Welcome series', manual([note('Budget is {{record.fields.budget}}', step)]), { who: ADMIN });
    const a = await ada(h, expect, { ownerId: userId(h, KIM), fields: { budget: 7319 } });
    const b = await bob(h, expect);
    const ea = await run(h, expect, wf.id, a.id, { who: ADMIN }, (x) => x.status !== 'active');
    await run(h, expect, wf.id, b.id, { who: ADMIN }, (x) => x.status !== 'active');
    await withRole(h, KIM, 'assigned', async () => {
      const d = rest(h, KIM);
      const list = await done(expect, d, W.EnrollmentList, { workflowId: wf.id, limit: 200 }, "Kim lists the workflow's Enrollments");
      const records = list.enrollments.map((e) => e.record?.id ?? null);
      expect.ok(records.includes(a.id), "Ada's Enrollment shows");
      expect.ok(!records.includes(b.id), "Bob's does not");
      const seen = await done(expect, d, W.EnrollmentGet, { id: ea.id }, "Kim opens Ada's Enrollment");
      expect.ok(!JSON.stringify(seen.log).includes('7319'), 'Budget values in its log are masked');
    });
  },
  'workflows.history.ac5': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const a = await ada(h, expect);
    const ids: string[] = [];
    for (const name of ['Welcome series', 'Nurture']) {
      const wf = await live(h, expect, name, manual([sms('Hi {{record.firstName}}, write to {{record.email}}', from)]), { who: ADMIN });
      ids.push((await run(h, expect, wf.id, a.id, { who: ADMIN }, (x) => x.status !== 'active')).id);
    }
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    for (const id of ids) {
      const e = await settle(h, expect, id, (x) => !JSON.stringify(x.log).includes(ident(h, 'ada@example.com')), "Ada's personal data to leave the log", ADMIN);
      const text = JSON.stringify(e.log);
      expect.ok(e.log.length > 0 && e.log.every((entry) => entry.at), 'the log keeps its steps and times');
      for (const value of ['Ada', 'Lovelace', ident(h, '+12025550143'), '2025550143', ident(h, 'ada@example.com')]) expect.ok(!text.includes(value), `the log holds no ${value}`);
    }
  },
  'workflows.history.ac6': async ({ h, expect }) => {
    const z = await cast(h, expect, 'Zygmunt');
    const wf = await live(h, expect, 'Birch onboarding', manual([wait(10, 'minutes')]), { who: 'Birch Admin', subAccount: 'Birch' });
    const e = await enrol(h, expect, wf.id, z.id, { who: 'Birch Admin', subAccount: 'Birch' });
    expect.refused(await call(rest(h, USER), W.EnrollmentGet, { id: e.id }), 'not_found', "Sam opens a Birch Enrollment by its id");
  },
  'workflows.history.ac7': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([addTag('welcomed'), wait(10, 'minutes')]));
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const seen = await done(expect, assistant, W.EnrollmentGet, { id: e.id }, "the assistant reads Ada's step log");
    const person = await done(expect, rest(h, USER), W.EnrollmentGet, { id: e.id }, 'Sam reads it');
    const said = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        const kept = value.map(said).filter((v) => v !== undefined);
        return kept.length === 0 ? undefined : kept;
      }
      if (value !== null && typeof value === 'object') {
        const kept = Object.entries(value).flatMap(([k, v]) => {
          const s = said(v);
          return s === undefined ? [] : [[k, s] as const];
        });
        return kept.length === 0 ? undefined : Object.fromEntries(kept);
      }
      return value === null ? undefined : value;
    };
    const asList = (log: unknown) => (Array.isArray(log) ? log.map((entry) => said(entry) ?? {}) : log);
    expect.equal(asList(seen.log), asList(person.log), 'the assistant gets the same log a person sees, with no approval');
  },
} satisfies Bindings;
