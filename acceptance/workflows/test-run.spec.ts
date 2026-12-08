// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  C, KIM, USER, VIEW_ONLY, W, ada, addTag, call, cast, done, draft, entries, forbidden, key, manual, mentions, poll, refused, rest, sms, userId, wait, withRole,
} from '../_support/workflows.ts';
import type { In, Out } from '../contracts/shared.ts';
import { SENDER_TOOLS, sender, tagsOf, texted, textsTo } from './helpers-run.ts';

type TestRun = Out<typeof W.TestGet>;

async function test(h: Harness, expect: Expect, input: In<typeof W.TestStart>, d: Driver = rest(h, USER)): Promise<TestRun> {
  const started = await done(expect, d, W.TestStart, input, 'starting the test');
  return poll(async () => {
    const got = await done(expect, d, W.TestGet, { id: started.id }, 'reading the test');
    return got.status === 'finished' ? got : null;
  }, 'the test to finish');
}

async function quote(h: Harness, expect: Expect): Promise<{ id: string; tag: string; text: string }> {
  const from = await sender(h, expect);
  const [tag, text] = [key('tag'), key('sms')];
  const wf = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted', tag), sms('Your quote is ready', from, text)]));
  return { id: wf.id, tag, text };
}

const BASE = ['workflows.create', 'contacts.create', 'contacts.get', ...SENDER_TOOLS];

export const uses: BindingFile['uses'] = {
  'workflows.test.run.ac1': [...BASE],
  'workflows.test.run.ac2': [...BASE],
  'workflows.test.run.ac3': [...BASE, 'contacts.delete'],
  'workflows.test.run.ac4': [...BASE, 'workflows.stats.get'],
  'workflows.test.run.ac5': [...BASE],
  'workflows.test.run.ac6': [...BASE, 'contacts.dnd.set'],
  'workflows.test.run.ac7': [...BASE],
};

export default {
  'workflows.test.run.ac1': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const run = await test(h, expect, { workflowId: wf.id, recordId: a.id });
    expect.equal(run.real, false, 'the test is dry by default');
    const tagged = run.steps.find((s) => s.stepId === wf.tag);
    expect.ok(tagged && JSON.stringify(tagged.changes).includes('quoted'), `the tag step shows the tag it would add, got ${JSON.stringify(tagged)}`);
    const texting = run.steps.find((s) => s.stepId === wf.text);
    expect.ok(texting?.sends.some((s) => s.to === a.phone && s.body.includes('quote')), `the SMS step shows the SMS it would send to Ada, got ${JSON.stringify(texting)}`);
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('quoted'), 'Ada is unchanged');
    expect.equal(textsTo(h, a.phone ?? '', mark).length, 0, 'fake-sms received nothing');
  },
  'workflows.test.run.ac2': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const a = await ada(h, expect);
    await withRole(h, KIM, VIEW_ONLY, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.TestStart, { workflowId: wf.id, recordId: a.id }), `testing over ${d.surface}`);
    });
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('quoted'), 'nothing changes');
  },
  'workflows.test.run.ac3': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const cy = await cast(h, expect, 'Cy');
    await done(expect, rest(h, USER), C.ContactDelete, { id: cy.id }, 'Cy goes to the trash');
    const message = refused(expect, await call(rest(h, USER), W.TestStart, { workflowId: wf.id, recordId: cy.id }), 'invalid_input', 'testing on Cy', 'recordId');
    mentions(expect, message, ['trash'], 'the error says Cy is in the trash');
  },
  'workflows.test.run.ac4': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const run = await test(h, expect, { workflowId: wf.id, recordId: a.id, real: true });
    expect.equal(run.real, true, 'the test ran for real');
    expect.ok((await tagsOf(h, expect, a.id)).includes('quoted'), 'Ada gets the tag');
    expect.equal((await texted(h, a.phone ?? '', mark)).length, 1, 'and one SMS');
    const change = (await entries(h, a.id)).find((e) => e.action === 'records.tags.add');
    expect.ok(change, 'the tag is in the Activity log');
    expect.equal({ kind: change?.principalKind, id: change?.principalId }, { kind: 'user', id: userId(h, USER) }, 'the change is marked as a test by the User');
    const stats = await done(expect, rest(h, USER), W.StatsGet, { workflowId: wf.id }, "the workflow's stats");
    expect.equal(stats.totals.enrolled, 0, 'the stats are unchanged');
  },
  'workflows.test.run.ac5': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const run = await test(h, expect, { workflowId: wf.id, recordId: a.id }, h.assistant(USER, { subAccount: 'Acme' }).driver('mcp'));
    expect.equal(run.real, false, 'the assistant tests without approval, dry');
    expect.ok(!(await tagsOf(h, expect, a.id)).includes('quoted'), 'it changes nothing');
    expect.equal(textsTo(h, a.phone ?? '', mark).length, 0, 'and sends nothing');
  },
  'workflows.test.run.ac6': async ({ h, expect }) => {
    const wf = await quote(h, expect);
    const a = await ada(h, expect);
    await done(expect, rest(h, USER), C.DndSet, { id: a.id, channels: ['sms'], on: true }, 'Ada has DND on for SMS');
    const mark = h.fakes.sms.sent.length;
    const run = await test(h, expect, { workflowId: wf.id, recordId: a.id, real: true });
    const texting = run.steps.find((s) => s.stepId === wf.text);
    expect.equal(texting?.outcome, 'skipped', 'the SMS step is skipped');
    mentions(expect, texting?.reason ?? '', ['DND'], 'with the DND reason, as in a live Enrollment');
    expect.equal(textsTo(h, a.phone ?? '', mark).length, 0, 'nothing is sent');
  },
  'workflows.test.run.ac7': async ({ h, expect }) => {
    const [pause, after] = [key('wait'), key('tag')];
    const wf = await draft(h, expect, 'Quote follow-up', manual([wait(2, 'days', pause), addTag('after-wait', after)]));
    const a = await ada(h, expect);
    const run = await test(h, expect, { workflowId: wf.id, recordId: a.id, skipWaits: true });
    expect.ok(run.steps.some((s) => s.stepId === pause), 'the test passes the wait at once');
    expect.ok(run.steps.some((s) => s.stepId === after), 'and shows the steps after it');
  },
} satisfies Bindings;
