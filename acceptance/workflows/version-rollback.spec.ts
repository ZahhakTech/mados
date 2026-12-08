// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  R, USER, VIEW_ONLY, W, ada, addTag, approvalOf, bob, call, done, draft, enrol, forbidden, get, key, manual, publish, rest, save, settle, tagNames,
  tagsOf, undoLast, unchanged, userId, versionOf, versions, wait, withRole,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.version.rollback.ac1': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'workflows.versions.list'],
  'workflows.version.rollback.ac2': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.rollback.ac3': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.rollback.ac4': [
    'workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'workflows.enrol', 'workflows.enrollments.get', 'contacts.create', 'contacts.get', 'records.tags.add',
  ],
  'workflows.version.rollback.ac5': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'approvals.get'],
  'workflows.version.rollback.ac6': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'workflows.versions.get', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.version.rollback.ac1': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const out = await done(expect, rest(h, USER), W.Rollback, { workflowId: workflow.id, number: 2 }, 'rolling back to version 2');
    expect.equal({ number: out.version.number, kind: out.version.kind, copiedFrom: out.version.copiedFrom }, { number: 4, kind: 'rollback', copiedFrom: 2 }, 'version 4 is a copy of version 2');
    expect.equal(out.version.publishedBy, { kind: 'user', id: userId(h, USER) }, 'the history names the User');
    expect.equal(out.workflow.liveVersion, 4, 'version 4 is live');
    expect.equal(tagsOf((await versionOf(h, expect, workflow.id, 4)).definition), ['v1', 'v2'], "it holds version 2's steps");
    const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: workflow.id }, 'the history');
    expect.equal(list.versions.find((v) => v.number === 4)?.kind, 'rollback', 'the history marks it as a rollback');
  },
  'workflows.version.rollback.ac2': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Rollback, { workflowId: workflow.id, number: 2 }), `rolling back over ${d.surface}`);
    });
    await unchanged(h, expect, workflow, 'nothing changes');
  },
  'workflows.version.rollback.ac3': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    await done(expect, rest(h, USER), W.Rollback, { workflowId: workflow.id, number: 3 }, 'rolling back to the live version');
    await unchanged(h, expect, workflow, 'nothing changes');
  },
  'workflows.version.rollback.ac4': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('one', 'v1')]));
    await publish(h, expect, made.id);
    await save(h, expect, made.id, manual([addTag('two', 'v1')]));
    await publish(h, expect, made.id);
    const after = key('after');
    await save(h, expect, made.id, manual([wait(8), addTag('three', after)]));
    await publish(h, expect, made.id);
    const a = await ada(h, expect);
    const adaRun = await enrol(h, expect, made.id, a.id);
    await settle(h, expect, adaRun.id, (e) => e.waitingOn?.kind === 'wait', 'Ada waits on version 3');
    await done(expect, rest(h, USER), W.Rollback, { workflowId: made.id, number: 2 }, 'rolling back to version 2');
    const b = await bob(h, expect);
    const bobRun = await settle(h, expect, (await enrol(h, expect, made.id, b.id)).id, (e) => e.status === 'finished', 'the next Enrollment finishes');
    const adaDone = await settle(h, expect, adaRun.id, (e) => e.status === 'finished', 'Ada finishes', USER, 60_000);
    expect.equal(adaDone.version, 3, 'Ada finishes on version 3');
    expect.equal(await tagNames(h, expect, a.id), ['three'], "Ada gets version 3's step");
    expect.equal(bobRun.version, 4, 'the next Enrollment uses version 4');
    expect.equal(await tagNames(h, expect, b.id), ['two'], "and version 4 holds version 2's steps");
  },
  'workflows.version.rollback.ac5': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, W.Rollback, { workflowId: workflow.id, number: 2 }), 'the assistant rolls back to version 2');
    const approval = await done(expect, rest(h, USER), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal(approval.status, 'waiting', 'the rollback waits in the Approvals list');
    expect.equal((await get(h, expect, workflow.id)).liveVersion, 3, 'version 3 stays live until a person approves');
  },
  'workflows.version.rollback.ac6': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    await done(expect, rest(h, USER), W.Rollback, { workflowId: workflow.id, number: 2 }, 'rolling back from version 3 to version 2');
    await undoLast(h, expect, rest(h, USER), workflow.id, 'undoing the rollback');
    const now = await get(h, expect, workflow.id);
    expect.equal(now.liveVersion, 5, 'a new version 5 is live');
    expect.equal(tagsOf((await versionOf(h, expect, workflow.id, 5)).definition), ['v1', 'v2', 'v3'], "version 3's steps are live again as version 5");
  },
} satisfies Bindings;
