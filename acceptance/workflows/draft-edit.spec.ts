// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  SMS_TOOLS, USER, VIEW_ONLY, W, ada, call, done, draft, enrol, forbidden, get, lastEntry, manual, publish, rest, settle, smsFrom, unchanged, userId,
  versionOf, withRole, type Step, type Workflow,
} from './helpers-build.ts';
import { asWritten } from '../_support/messaging.ts';

export const uses: BindingFile['uses'] = {
  'workflows.draft.edit.ac1': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.versions.get', ...SMS_TOOLS],
  'workflows.draft.edit.ac2': ['workflows.create', 'workflows.get', 'workflows.publish', ...SMS_TOOLS],
  'workflows.draft.edit.ac3': ['workflows.create', 'workflows.publish', ...SMS_TOOLS],
  'workflows.draft.edit.ac4': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.versions.get', ...SMS_TOOLS],
  'workflows.draft.edit.ac5': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'conversations.send', ...SMS_TOOLS],
  'workflows.draft.edit.ac6': ['workflows.create', 'workflows.get', 'workflows.publish', ...SMS_TOOLS],
};

export const pending: BindingFile['pending'] = {};

async function atVersion2(h: Harness, expect: Expect, text = 'Welcome to Acme'): Promise<{ workflow: Workflow; step: Step }> {
  const step = await smsFrom(h, expect, 'Hello from Acme');
  const made = await draft(h, expect, 'Welcome series', manual([step]));
  await publish(h, expect, made.id);
  const second = { ...step, body: text } as Step;
  await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, patch: { steps: [second] } }, 'changing the SMS for version 2');
  const { workflow } = await publish(h, expect, made.id);
  expect.equal(workflow.liveVersion, 2, 'version 2 is live');
  return { workflow, step: second };
}

const bodyOf = (steps: readonly unknown[], id: string): unknown => (steps.find((s) => (s as { id: string }).id === id) as { body?: string } | undefined)?.body;

export default {
  'workflows.draft.edit.ac1': async ({ h, expect }) => {
    const { workflow, step } = await atVersion2(h, expect);
    const changed = await done(expect, rest(h, USER), W.WorkflowUpdate, { id: workflow.id, patch: { steps: [{ ...step, body: 'A new welcome' } as Step] } }, 'changing the SMS text');
    expect.equal(bodyOf(changed.draft.steps, step.id), 'A new welcome', 'the draft shows the new text');
    expect.ok(changed.hasDraftChanges, 'the workflow is marked as having unpublished changes');
    expect.equal(changed.liveVersion, 2, 'version 2 stays live');
    expect.equal(bodyOf((await versionOf(h, expect, workflow.id, 2)).definition.steps, step.id), 'Welcome to Acme', 'version 2 is unchanged');
  },
  'workflows.draft.edit.ac2': async ({ h, expect }) => {
    const { workflow, step } = await atVersion2(h, expect);
    const before = await get(h, expect, workflow.id);
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.WorkflowUpdate, { id: workflow.id, patch: { steps: [{ ...step, body: 'Changed' } as Step] } }), `changing a step over ${d.surface}`);
      }
    });
    await unchanged(h, expect, before, 'nothing changes');
  },
  'workflows.draft.edit.ac3': async ({ h, expect }) => {
    const { workflow } = await atVersion2(h, expect);
    await done(expect, rest(h, USER), W.DraftDiscard, { id: workflow.id }, 'discarding a draft with no changes');
  },
  'workflows.draft.edit.ac4': async ({ h, expect }) => {
    const { workflow, step } = await atVersion2(h, expect);
    const sam = rest(h, USER);
    await done(expect, sam, W.WorkflowUpdate, { id: workflow.id, patch: { steps: [{ ...step, body: 'Change one' } as Step] } }, 'the first change');
    await done(expect, sam, W.WorkflowUpdate, { id: workflow.id, name: 'Welcome series (new)' }, 'the second change');
    const discarded = await done(expect, sam, W.DraftDiscard, { id: workflow.id }, 'discarding the draft');
    const live = await versionOf(h, expect, workflow.id, 2);
    expect.equal(discarded.draft.steps, live.definition.steps, 'the editor shows version 2 again');
    expect.ok(!discarded.hasDraftChanges, 'both changes are gone');
    const last = await lastEntry(h, workflow.id);
    expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'user', id: userId(h, USER) }, 'the discard is logged');
    expect.ok(/discard/.test(last.action), `the entry is the discard, got ${last.action}`);
  },
  'workflows.draft.edit.ac5': async ({ h, expect }) => {
    const { workflow, step } = await atVersion2(h, expect, 'Version two text');
    await done(expect, rest(h, USER), W.WorkflowUpdate, { id: workflow.id, patch: { steps: [{ ...step, body: 'Unpublished text' } as Step] } }, 'a new SMS text in the draft');
    const a = await ada(h, expect);
    const mark = h.fakes.sms.sent.length;
    const e = await settle(h, expect, (await enrol(h, expect, workflow.id, a.id)).id, (x) => x.status !== 'active', 'Ada passes the SMS step');
    expect.equal(e.version, 2, 'Ada is enrolled on version 2');
    const texts = h.fakes.sms.sent.slice(mark).filter((m) => m.to === a.phone).map((m) => asWritten(m.body, { first: true }));
    expect.equal(texts, ['Version two text'], "Ada gets version 2's text");
  },
  'workflows.draft.edit.ac6': async ({ h, expect }) => {
    const { workflow, step } = await atVersion2(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const changed = await done(expect, assistant, W.WorkflowUpdate, { id: workflow.id, patch: { steps: [{ ...step, body: 'Assistant text' } as Step] } }, 'the assistant changes a step');
    expect.equal(bodyOf(changed.draft.steps, step.id), 'Assistant text', 'the change saves to the draft without approval');
    expect.equal((await get(h, expect, workflow.id)).liveVersion, 2, 'version 2 stays live');
  },
} satisfies Bindings;
