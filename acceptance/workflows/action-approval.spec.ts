// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ACME_OWNER,
  ADMIN,
  AWAY_TOOLS,
  CAST_TOOLS,
  DRAFT_TOOLS,
  clock,
  passTo,
  RUN_TOOLS,
  VIEW_ONLY,
  W,
  ada,
  away,
  branchOf,
  call,
  done,
  draft,
  forbidden,
  key,
  live,
  loggedBy,
  manual,
  rest,
  run,
  settle,
  skipped,
  unchanged,
  userId,
  withRole,
  type Enrollment,
  type Step,
} from '../_support/workflows.ts';
import { ends, noteWith, runAs } from './helpers-actions-b.ts';
import { chain, trigger } from '../_support/workflows.ts';
import { poll } from '../_support/steps.ts';
import { M, draft as draftPost, page, postOf } from '../marketing/helpers.ts';

const BASE = [...RUN_TOOLS, ...CAST_TOOLS] as const;

export const uses: BindingFile['uses'] = {
  'workflows.action.approval.ac1': [...BASE],
  'workflows.action.approval.ac2': [...DRAFT_TOOLS],
  'workflows.action.approval.ac3': [...BASE, ...AWAY_TOOLS, 'needs-attention.list'],
  'workflows.action.approval.ac5': [...BASE, 'records.timeline.list'],
  'workflows.action.approval.ac6': [...BASE],
  'workflows.action.approval.ac4': [...BASE],
  'workflows.action.approval.ac7': [...BASE, 'social-accounts.connect', 'social.posts.create', 'social.posts.get', 'campaigns.approval.request', 'campaigns.approval.decide'],
};

const ask = (approverIds: string[], next: Record<string, string> = {}): Step => ({
  id: key('approval'),
  kind: 'approval',
  approverIds,
  subject: 'Approve a 20% discount for {{record.firstName}}',
  waitHours: 48,
  branches: ends(['approved', 'rejected', 'no-answer'], next),
});

const atApproval = (e: Enrollment) => e.status !== 'active' || e.waitingOn?.kind === 'approval';

async function waiting(h: Harness, expect: Expect, steps: Step[]) {
  const wf = await live(h, expect, 'Discount check', manual(steps));
  const a = await ada(h, expect);
  const e = await run(h, expect, wf.id, a.id, {}, atApproval);
  expect.equal(e.waitingOn?.kind, 'approval', 'Ada waits at the approval step');
  expect.ok(e.waitingOn?.requestId, 'the step filed a request');
  return { wf, a, e, requestId: e.waitingOn?.requestId ?? '' };
}

export default {
  'workflows.action.approval.ac7': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const step: Step = { id: key('approval'), kind: 'approval', about: 'post', approverIds: [userId(h, ACME_OWNER)], subject: 'Approve this post', waitHours: 48, branches: ends(['approved', 'rejected', 'no-answer']) };
    const wf = await live(h, expect, 'Post approval', chain([trigger(W.TRIGGERS.postDrafted)], [step]));
    const p = await draftPost(h, expect, { accountIds: [account.id], text: "For Acme's Owner to approve." });
    const started = await poll(
      async () => (await done(expect, rest(h, ADMIN), W.EnrollmentList, { workflowId: wf.id, limit: 20 }, 'listing the Enrollments')).enrollments.find((x) => !x.test) ?? null,
      'the draft post enrolled in the workflow',
      30_000,
    );
    const e = await settle(h, expect, started.id, atApproval, 'the run to reach the approval step', ADMIN);
    expect.equal(e.waitingOn?.kind, 'approval', 'the run waits at the approval step');
    const before = await postOf(h, expect, p.id);
    expect.equal(before.approval, 'requested', 'the post was sent for approval');
    await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve', contentVersion: before.contentVersion }, "Acme's Owner approving the post");
    expect.equal((await postOf(h, expect, p.id)).approval, 'approved', 'the post is approved');
    const after = await settle(h, expect, e.id, (x) => x.status !== 'active', 'the run to carry on after the decision', ADMIN);
    expect.equal(branchOf(expect, after, step.id, 'the approval step'), 'approved', "the workflow takes its 'approved' branch");
  },

  'workflows.action.approval.ac4': async ({ h, expect }) => {
    const step = ask([userId(h, ACME_OWNER)]);
    const from = clock(h);
    const { e } = await waiting(h, expect, [step]);
    await passTo(h, from + 48 * 3_600_000 - 60_000);
    expect.equal((await settle(h, expect, e.id, (x) => x.status !== 'active' || x.waitingOn?.kind === 'approval', 'Ada just before 2 days')).waitingOn?.kind, 'approval', 'she still waits just before 2 days');
    await passTo(h, from + 48 * 3_600_000 + 1_000);
    const after = await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment to carry on after 2 days');
    expect.equal(branchOf(expect, after, step.id, 'the approval step'), 'no-answer', "after 2 days Ada takes the 'no answer' branch");
  },

  'workflows.action.approval.ac1': async ({ h, expect }) => {
    const step = ask([userId(h, ACME_OWNER)]);
    const { e, requestId } = await waiting(h, expect, [step]);
    const decided = await done(expect, rest(h, ACME_OWNER), W.ApprovalStepDecide, { id: requestId, decision: 'approve' }, 'the Owner approves');
    expect.equal(decided.status, 'approved', 'the request is approved');
    const after = await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment to carry on');
    expect.equal(branchOf(expect, after, step.id, 'the approval step'), 'approved', "Ada takes the 'approved' branch");
    await loggedBy(h, expect, requestId, ACME_OWNER, 'the Activity log names the Owner as the approver');
  },

  'workflows.action.approval.ac2': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'Discount check', manual([]));
    await withRole(h, 'Sam', VIEW_ONLY, async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: wf.id, definition: manual([ask([userId(h, ACME_OWNER)])]) }), `adding an approval step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, wf, 'nothing changes');
  },

  'workflows.action.approval.ac3': async ({ h, expect }) => {
    const step = ask([userId(h, 'Sam')]);
    const wf = await live(h, expect, 'Discount check', manual([step]), { who: ADMIN });
    const a = await ada(h, expect);
    await away(h, 'Sam', async () => {
      skipped(expect, await runAs(h, expect, wf.id, a.id, ADMIN), step.id, ['approver'], "the step's only approver was removed");
    });
  },

  'workflows.action.approval.ac5': async ({ h, expect }) => {
    const noteId = key('note');
    const step = ask([userId(h, ACME_OWNER)], { rejected: noteId });
    const reply: Step = { id: noteId, kind: 'note', body: `Rejected: {{steps.${step.id}.comment}}` };
    const { e, a, requestId } = await waiting(h, expect, [step, reply]);
    await done(expect, rest(h, ACME_OWNER), W.ApprovalStepDecide, { id: requestId, decision: 'reject', comment: 'too generous' }, 'the Owner rejects it');
    const after = await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment to carry on');
    expect.equal(branchOf(expect, after, step.id, 'the approval step'), 'rejected', "Ada takes the 'rejected' branch");
    await noteWith(h, expect, a.id, 'too generous', 'the comment reaches a later step');
  },

  'workflows.action.approval.ac6': async ({ h, expect }) => {
    const { e, requestId } = await waiting(h, expect, [ask([userId(h, ACME_OWNER)])]);
    const assistant = h.assistant(ACME_OWNER, { subAccount: 'Acme' }).driver('mcp');
    forbidden(expect, await call(assistant, W.ApprovalStepDecide, { id: requestId, decision: 'approve' }), "the Owner's assistant approves");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const still = await done(expect, rest(h, 'Sam'), W.EnrollmentGet, { id: e.id }, 'reading the Enrollment');
    expect.equal([still.status, still.waitingOn?.kind], ['active', 'approval'], 'the request keeps waiting until a person decides');
  },
} satisfies Bindings;
