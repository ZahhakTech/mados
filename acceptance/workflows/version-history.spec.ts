// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  NO_VIEW, USER, W, addTag, call, done, forbidden, get, manual, mentions, refused, rest, save, tagsOf, unchanged, userId, versions, withRole,
} from './helpers-build.ts';

const SETUP = ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.version.history.ac1': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.history.ac2': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.history.ac3': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.history.ac4': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.history.ac5': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get'],
  'workflows.version.history.ac6': [...SETUP],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.version.history.ac1': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: workflow.id }, 'listing versions');
    expect.equal(list.versions.map((v) => v.number).sort(), [1, 2, 3], 'versions 1 to 3 are kept');
    const diff = await done(expect, rest(h, USER), W.VersionCompare, { workflowId: workflow.id, from: 1, to: 3 }, 'comparing versions 1 and 3');
    expect.equal(diff.added.map((s) => s.stepId).sort(), ['v2', 'v3'], 'the steps added');
    expect.equal(diff.removed, [], 'nothing removed');
    expect.equal(diff.changed, [], 'nothing changed');
    for (const v of [diff.from, diff.to]) {
      expect.equal(v.publishedBy, { kind: 'user', id: userId(h, USER) }, `version ${v.number} names who published it`);
      expect.ok(!Number.isNaN(Date.parse(v.publishedAt)), `version ${v.number} says when`);
    }
  },
  'workflows.version.history.ac2': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    await withRole(h, USER, NO_VIEW, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.VersionList, { workflowId: workflow.id }), `listing versions over ${d.surface}`);
    });
  },
  'workflows.version.history.ac3': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const before = await get(h, expect, workflow.id);
    const message = refused(expect, await call(rest(h, USER), W.VersionRestore, { workflowId: workflow.id, number: 9 }), 'invalid_input', 'restoring version 9', 'number');
    mentions(expect, message, ['9'], 'the error says there is no version 9');
    await unchanged(h, expect, before, 'the draft is unchanged');
  },
  'workflows.version.history.ac4': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const restored = await done(expect, rest(h, USER), W.VersionRestore, { workflowId: workflow.id, number: 1 }, 'restoring version 1 into the draft');
    expect.equal(tagsOf(restored.draft), ['v1'], "the draft holds version 1's steps");
    expect.equal(restored.liveVersion, 3, 'version 3 stays live');
  },
  'workflows.version.history.ac5': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const changed = await save(h, expect, workflow.id, manual([addTag('v1', 'v1'), addTag('draft-only', 'd1')]));
    expect.ok(changed.hasDraftChanges, 'the draft has unpublished changes');
    const restored = await done(expect, rest(h, USER), W.VersionRestore, { workflowId: workflow.id, number: 1 }, 'restoring with unpublished changes');
    expect.equal(tagsOf(restored.draft), ['v1'], "the draft holds version 1's steps");
  },
  'workflows.version.history.ac6': async ({ h, expect }) => {
    const { workflow } = await versions(h, expect, 'Welcome series', 3);
    const person = await done(expect, rest(h, USER), W.VersionCompare, { workflowId: workflow.id, from: 2, to: 3 }, 'Sam compares versions 2 and 3');
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['workflows.versions.list', 'workflows.versions.get', 'workflows.versions.compare', 'workflows.get'] }).driver('mcp');
    const theirs = await done(expect, assistant, W.VersionCompare, { workflowId: workflow.id, from: 2, to: 3 }, 'the assistant compares versions 2 and 3');
    expect.equal(theirs, person, 'it gets the same step-by-step comparison a person sees, with no approval');
  },
} satisfies Bindings;
