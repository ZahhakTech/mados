// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  KIM, SMS_TOOLS, USER, VIEW_ONLY, W, addTag, call, done, draft, forbidden, get, key, manual, publish, refused, rest, smsFrom, undoLast, unchanged, withRole,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.notes.ac1': ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.get', 'workflows.versions.list', ...SMS_TOOLS],
  'workflows.notes.ac2': ['workflows.create', 'workflows.get'],
  'workflows.notes.ac3': ['workflows.create', 'workflows.get'],
  'workflows.notes.ac4': ['workflows.create', 'workflows.export', 'workflows.import'],
  'workflows.notes.ac5': ['workflows.create', 'workflows.get', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.notes.ac1': async ({ h, expect }) => {
    const text = await smsFrom(h, expect, 'Welcome to Acme');
    const made = await draft(h, expect, 'Welcome series', manual([text]));
    await publish(h, expect, made.id);
    await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, patch: { steps: [{ ...text, body: 'Welcome again' }] } }, 'a second version');
    const { workflow } = await publish(h, expect, made.id);
    expect.equal(workflow.liveVersion, 2, 'version 2 is live');
    const notes = await done(expect, rest(h, KIM), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: 'ask Sam before changing', nearStepId: text.id }] }, 'Kim adds a sticky note');
    expect.ok(notes.sticky.some((n) => n.text === 'ask Sam before changing' && n.nearStepId === text.id), 'the note is beside the SMS step');
    const seen = await get(h, expect, made.id, USER);
    expect.ok(seen.notes.sticky.some((n) => n.text === 'ask Sam before changing'), 'everyone who opens the workflow sees it');
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', `automation/workflows/${made.id}`));
    const sticky = page.getByTestId('sticky-note').filter({ hasText: 'ask Sam before changing' });
    expect.ok(await sticky.first().waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), 'Sam sees the sticky note on the canvas');
    expect.equal({ draft: seen.hasDraftChanges, live: seen.liveVersion }, { draft: false, live: 2 }, 'there is no draft');
    const list = await done(expect, rest(h, USER), W.VersionList, { workflowId: made.id }, 'the versions');
    expect.equal(list.versions.length, 2, 'and no new version');
  },
  'workflows.notes.ac2': async ({ h, expect }) => {
    const id = key('tag');
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured', id)]));
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.NotesUpdate, { workflowId: made.id, steps: { [id]: 'a note' } }), `adding a step note over ${d.surface}`);
    });
    expect.equal((await get(h, expect, made.id)).notes.steps, {}, 'nothing changes');
    await unchanged(h, expect, made, 'the draft too');
  },
  'workflows.notes.ac3': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    const outcome = await call(rest(h, USER), W.NotesUpdate, { workflowId: made.id, workflow: 'x'.repeat(5_001) });
    const message = refused(expect, outcome, 'invalid_input', 'a note longer than 5,000 characters', 'workflow');
    expect.ok(/5[,.\s]?000/.test(message), `the error gives the limit, got ${message}`);
    expect.equal((await get(h, expect, made.id)).notes.workflow, null, 'nothing is saved');
  },
  'workflows.notes.ac4': async ({ h, expect }) => {
    const id = key('tag');
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured', id), addTag('loyal')]));
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, steps: { [id]: 'first tag' }, sticky: [{ text: 'sticky one', nearStepId: id }] }, 'a step note and a sticky note');
    const file = (await done(expect, rest(h, USER), W.Export, { id: made.id }, 'exporting it')).file;
    const copy = await done(expect, rest(h, USER), W.Import, { file }, 'importing the file');
    const noted = Object.entries(copy.notes.steps).find(([, text]) => text === 'first tag');
    expect.ok(noted, `the step note travels, got ${JSON.stringify(copy.notes)}`);
    const step = copy.draft.steps.find((s) => s.id === noted?.[0]) as { tags?: string[] } | undefined;
    expect.equal(step?.tags, ['nurtured'], 'on the same step');
    const sticky = copy.notes.sticky.find((n) => n.text === 'sticky one');
    expect.ok(sticky && sticky.nearStepId === noted?.[0], 'the sticky note is in the same place');
  },
  'workflows.notes.ac5': async ({ h, expect }) => {
    const id = key('tag');
    const made = await draft(h, expect, 'Welcome series', manual([addTag('nurtured', id)]));
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, steps: { [id]: 'keep this' } }, 'a step note');
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, steps: { [id]: null } }, 'deleting the step note');
    expect.equal((await get(h, expect, made.id)).notes.steps[id], undefined, 'the note is gone');
    await undoLast(h, expect, rest(h, USER), made.id, 'undoing the delete');
    expect.equal((await get(h, expect, made.id)).notes.steps[id], 'keep this', 'the note is back on the step');
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', `automation/workflows/${made.id}`));
    const mark = page.getByTestId(`step-${id}`).getByTestId('step-note-mark');
    expect.ok(await mark.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), 'the step shows its note on the canvas');
  },
} satisfies Bindings;
