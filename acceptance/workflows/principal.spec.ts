// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { attentionLacks } from '../_support/money.ts';
import {
  ADMIN, AWAY_TOOLS, C, HIDES_BUDGET, KIM, OWNER, R, USER, W, ada, addTag, away, bob, call, cast, done, draft, enrol, field, forbidden, getContact, key, lacking, live, loggedByWorkflow,
  manual, notEnrolled, publish, rest, role, run, settle, skipped, sms, stepLog, trigger, withRole, chain, type Step,
} from '../_support/workflows.ts';
import { SENDER_TOOLS, sender, tagsOf, withPublisherRole } from './helpers-run.ts';

const RUN = ['workflows.create', 'workflows.enrollments.get', 'contacts.create', 'contacts.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.principal.ac1': [...RUN],
  'workflows.principal.ac2': [...RUN, 'needs-attention.list'],
  'workflows.principal.ac3': [...RUN, 'workflows.problems.list', 'needs-attention.list'],
  'workflows.principal.ac4': [...RUN, ...AWAY_TOOLS],
  'workflows.principal.ac5': [...RUN, 'workflows.enrollments.list', 'records.tags.add'],
  'workflows.principal.ac6': [...RUN, 'custom-fields.list', 'custom-fields.create'],
  'workflows.principal.ac7': ['workflows.create', 'workflows.get', ...SENDER_TOOLS],
  'workflows.principal.ac8': [...RUN],
};

export default {
  'workflows.principal.ac1': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const a = await ada(h, expect);
    await run(h, expect, wf.id, a.id, {}, (x) => x.status === 'finished');
    expect.ok((await tagsOf(h, expect, a.id)).includes('nurtured'), "Ada gets the tag 'nurtured'");
    await loggedByWorkflow(h, expect, a.id, wf.id, USER, 'the tag');
  },
  'workflows.principal.ac2': async ({ h, expect }) => {
    await withPublisherRole(h, USER, role(), async (change) => {
      const step = key('tag');
      const wf = await live(h, expect, 'Welcome series', manual([addTag('nurtured', step)]));
      await change(lacking('contacts', ['edit']));
      const a = await ada(h, expect);
      const e = await run(h, expect, wf.id, a.id);
      skipped(expect, e, step, [], 'the tag step is skipped with the permission reason');
      expect.ok(!(await tagsOf(h, expect, a.id)).includes('nurtured'), 'no tag is added');
    });
  },
  'workflows.principal.ac3': async ({ h, expect }) => {
    await withPublisherRole(h, USER, role(), async (change) => {
      const step = key('tag');
      const name = `Welcome series ${key('n')}`;
      const wf = await live(h, expect, name, manual([addTag('nurtured', step)]));
      await change(lacking('contacts', ['edit']));
      const a = await ada(h, expect);
      const e = await run(h, expect, wf.id, a.id);
      skipped(expect, e, step, [], 'the tag step is skipped with the permission reason');
      await publish(h, expect, wf.id, { who: ADMIN });
      const b = await bob(h, expect);
      await run(h, expect, wf.id, b.id);
      expect.ok((await tagsOf(h, expect, b.id)).includes('nurtured'), "Bob, enrolled after the Admin republished, gets the tag under the Admin's Role");
      const left = await done(expect, rest(h, ADMIN), W.ProblemList, { workflowId: wf.id }, 'the workflow problems');
      expect.equal(left.problems.length, 0, 'the problem is gone');
      await attentionLacks(expect, h, ADMIN, [name], 'the item leaves Needs attention', 'Acme');
    });
  },
  'workflows.principal.ac4': async ({ h, expect }) => {
    const steps: Step[] = [addTag('welcomed'), { id: key('note'), kind: 'note', body: 'Welcomed by the workflow' }];
    const wf = await live(h, expect, 'Welcome series', manual(steps));
    const b = await bob(h, expect);
    await away(h, USER, async () => {
      const started = await enrol(h, expect, wf.id, b.id, { who: ADMIN });
      const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Bob to go through', ADMIN);
      expect.equal(e.status, 'finished', 'Bob goes through every step');
      expect.ok(e.log.filter((l) => l.stepId !== null).every((l) => l.outcome === 'done'), 'each step runs under the User Role\'s rights');
    });
    expect.ok((await tagsOf(h, expect, b.id)).includes('welcomed'), 'Bob got the tag');
  },
  'workflows.principal.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await withRole(h, KIM, 'assigned', async () => {
      const wf = await live(h, expect, 'VIP welcome', chain([trigger(W.TRIGGERS.tagAdded, { tag: 'vip' })], [addTag('welcomed')]), { who: KIM });
      await done(expect, rest(h, USER), R.TagsAdd, { recordId: b.id, tags: ['vip'] }, "Sam adds 'vip' to Bob");
      await notEnrolled(h, expect, wf.id, b.id, 'Bob, whom Kim does not own');
    });
  },
  'workflows.principal.ac6': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await field(h, expect, 'Annual budget');
    const step = key('copy');
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    const before = (await getContact(expect, rest(h, OWNER), a.id)).fields['annual-budget'] ?? null;
    const wf = await withPublisherRole(h, USER, HIDES_BUDGET, async () =>
      live(h, expect, 'Copy budget', manual([{ id: step, kind: 'update', changes: [{ field: 'annual-budget', op: 'copy', from: 'budget' }] }])),
    );
    const e = await run(h, expect, wf.id, a.id, { who: ADMIN });
    const entry = e.log.find((l) => l.stepId === step);
    const why = `${entry?.reason ?? ''} ${e.waitingOn?.reason ?? ''}`.toLowerCase();
    expect.ok(entry?.outcome !== 'done', 'the step does not run');
    expect.ok(/permission|right|hidden|allow/.test(why), `it stops with the permission reason, got ${why}`);
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).fields['annual-budget'] ?? null, before, 'Annual budget is unchanged');
  },
  'workflows.principal.ac7': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const step = key('sms');
    await withRole(h, KIM, lacking('conversations', ['send']), async () => {
      const made = await draft(h, expect, 'Welcome series', manual([sms('Hello', from, step)]), { who: KIM });
      const outcome = await call(rest(h, KIM), W.WorkflowPublish, { id: made.id });
      forbidden(expect, outcome, 'publishing an SMS step without send in Conversations');
      if (!outcome.ok) {
        expect.ok((outcome.error.fields ?? []).some((f) => f.path === `steps.${step}`), `the error names the SMS step, got ${JSON.stringify(outcome.error)}`);
        expect.ok(/send/i.test(JSON.stringify(outcome.error)), 'and the send right the Role lacks');
      }
      const after = await done(expect, rest(h, KIM), W.WorkflowGet, { id: made.id }, 'reading the draft');
      expect.equal(after.liveVersion, null, 'no version is made');
    });
  },
  'workflows.principal.ac8': async ({ h, expect }) => {
    const z = await cast(h, expect, 'Zygmunt');
    const step = key('tool');
    const wf = await live(h, expect, 'Welcome series', manual([{ id: step, kind: 'tool', tool: 'records.tags.add', input: { recordId: z.id, tags: ['acme-only'] } }]), { who: OWNER });
    const a = await ada(h, expect);
    const e = await run(h, expect, wf.id, a.id, { who: OWNER });
    const entry = stepLog(expect, e, step, 'the tag step');
    const why = `${entry.reason ?? ''} ${e.waitingOn?.reason ?? ''}`.toLowerCase();
    expect.ok(entry.outcome !== 'done', 'the step fails');
    expect.ok(why.includes('not found'), `as for a Contact that does not exist, got ${why}`);
    const zAfter = await done(expect, rest(h, 'Birch Admin', 'Birch'), C.ContactGet, { id: z.id }, 'reading Zygmunt in Birch');
    expect.ok(!zAfter.tags.some((t) => t.name === 'acme-only'), 'Zygmunt in Birch is unchanged');
  },
} satisfies Bindings;
