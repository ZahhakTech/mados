// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  USER, VIEW_ONLY, W, ada, addTag, bob, call, done, draft, enrol, enrollment, forbidden, get, key, lastEntry, loggedByAssistant, manual, mentions, publish, refused, rest,
  settle, tagNames, undoLast, unchanged, userId, wait, withRole, type Workflow,
} from './helpers-build.ts';

const RUN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.get', 'records.tags.add'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.pause.ac1': [...RUN],
  'workflows.pause.ac2': ['workflows.create', 'workflows.publish', 'workflows.get'],
  'workflows.pause.ac3': ['workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.list', 'contacts.create'],
  'workflows.pause.ac4': ['workflows.create'],
  'workflows.pause.ac5': [...RUN],
  'workflows.pause.ac6': [...RUN],
  'workflows.pause.ac7': ['workflows.create', 'workflows.publish'],
  'workflows.pause.ac8': [...RUN, 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function adaWaiting(h: Harness, expect: Expect, seconds: number): Promise<{ workflow: Workflow; adaId: string; enrollmentId: string }> {
  const made = await draft(h, expect, 'Welcome series', manual([wait(seconds), addTag('nurtured', key('tag'))]));
  const { workflow } = await publish(h, expect, made.id);
  const a = await ada(h, expect);
  const e = await enrol(h, expect, workflow.id, a.id);
  await settle(h, expect, e.id, (x) => x.waitingOn?.kind === 'wait', 'Ada waits at the wait');
  return { workflow, adaId: a.id, enrollmentId: e.id };
}

export default {
  'workflows.pause.ac1': async ({ h, expect }) => {
    const { workflow, adaId, enrollmentId } = await adaWaiting(h, expect, 4);
    const paused = await done(expect, rest(h, USER), W.Pause, { id: workflow.id }, 'pausing it');
    expect.equal(paused.status, 'paused', 'it shows as paused');
    await sleep(8_000);
    const held = await enrollment(h, expect, enrollmentId);
    expect.equal(held.status, 'active', 'Ada is still in the workflow');
    expect.equal(await tagNames(h, expect, adaId), [], "Ada's next step does not run while it stays paused");
    const last = await lastEntry(h, workflow.id);
    expect.equal({ kind: last.principalKind, id: last.principalId }, { kind: 'user', id: userId(h, USER) }, 'the pause is logged');
  },
  'workflows.pause.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const { workflow } = await publish(h, expect, made.id);
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Pause, { id: workflow.id }), `pausing over ${d.surface}`);
    });
    expect.equal((await get(h, expect, workflow.id)).status, 'published', 'nothing changes');
  },
  'workflows.pause.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const { workflow } = await publish(h, expect, made.id);
    await done(expect, rest(h, USER), W.Pause, { id: workflow.id }, 'pausing it');
    const b = await bob(h, expect);
    const message = refused(expect, await call(rest(h, USER), W.Enrol, { workflowId: workflow.id, recordIds: [b.id] }), 'invalid_input', 'enrolling Bob by hand', 'workflowId');
    mentions(expect, message, ['paused'], 'the error says the workflow is paused');
    const list = await done(expect, rest(h, USER), W.EnrollmentList, { workflowId: workflow.id, recordId: b.id }, 'his Enrollments');
    expect.equal(list.enrollments.length, 0, 'Bob is not enrolled');
  },
  'workflows.pause.ac4': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    const message = refused(expect, await call(rest(h, USER), W.Pause, { id: made.id }), 'invalid_input', 'pausing a draft that was never published', 'id');
    mentions(expect, message, ['published'], 'the error says only a published workflow can be paused');
    await unchanged(h, expect, made, 'nothing changes');
  },
  'workflows.pause.ac5': async ({ h, expect }) => {
    const { workflow, adaId, enrollmentId } = await adaWaiting(h, expect, 3);
    await done(expect, rest(h, USER), W.Pause, { id: workflow.id }, 'pausing it');
    await sleep(6_000);
    expect.equal(await tagNames(h, expect, adaId), [], 'nothing runs while paused, though the wait has ended');
    const resumed = await done(expect, rest(h, USER), W.Resume, { id: workflow.id }, 'resuming it');
    expect.equal(resumed.status, 'published', 'it runs again');
    await settle(h, expect, enrollmentId, (e) => e.status === 'finished', "Ada's next step runs at once", USER, 15_000);
    expect.equal(await tagNames(h, expect, adaId), ['nurtured'], 'the step ran');
    const b = await bob(h, expect);
    await enrol(h, expect, workflow.id, b.id);
  },
  'workflows.pause.ac6': async ({ h, expect }) => {
    const { workflow, adaId, enrollmentId } = await adaWaiting(h, expect, 5);
    const out = await done(expect, rest(h, USER), W.Unpublish, { id: workflow.id }, 'unpublishing it');
    expect.equal(out.status, 'unpublished', 'it is unpublished');
    const b = await bob(h, expect);
    expect.refused(await call(rest(h, USER), W.Enrol, { workflowId: workflow.id, recordIds: [b.id] }), 'invalid_input', 'new Enrollments stop');
    const done_ = await settle(h, expect, enrollmentId, (e) => e.status === 'finished', 'Ada finishes', USER, 30_000);
    expect.equal(done_.version, 1, 'Ada finishes on her version');
    expect.equal(await tagNames(h, expect, adaId), ['nurtured'], 'her remaining steps ran');
  },
  'workflows.pause.ac7': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const { workflow } = await publish(h, expect, made.id);
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const paused = await done(expect, assistant.driver('mcp'), W.Pause, { id: workflow.id }, 'the assistant pauses it');
    expect.equal(paused.status, 'paused', 'it is paused without approval');
    await loggedByAssistant(h, expect, workflow.id, assistant.grant.id, USER, 'the pause');
  },
  'workflows.pause.ac8': async ({ h, expect }) => {
    const { workflow, adaId, enrollmentId } = await adaWaiting(h, expect, 3);
    await done(expect, rest(h, USER), W.Pause, { id: workflow.id }, 'pausing it');
    await undoLast(h, expect, rest(h, USER), workflow.id, 'undoing the pause');
    expect.equal((await get(h, expect, workflow.id)).status, 'published', 'it is running again');
    await settle(h, expect, enrollmentId, (e) => e.status === 'finished', 'held Enrollments carry on', USER, 30_000);
    expect.equal(await tagNames(h, expect, adaId), ['nurtured'], 'Ada went on');
  },
} satisfies Bindings;
