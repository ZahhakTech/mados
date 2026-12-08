// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, VIEW_ONLY, W, done, forbidden, refused, rest, withRole } from './helpers-build.ts';
import {
  CANVAS_TOOLS, S, choose, item, logged, menuFor, notesOf, notesWhen, oneEntry, openCanvas, plainDraft, rightClick, saveText,
} from './canvas-support.ts';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.sticky-notes.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.sticky-notes.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.sticky-notes.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.sticky-notes.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.sticky-notes.ac5': [...CANVAS_TOOLS],
};

export const pending: BindingFile['pending'] = {};

const ASK = 'Ask Kim first';
const CHECK = 'Check the wait';
const COLOURS = ['yellow', 'blue', 'green', 'orange', 'teal', 'pink'] as const;

type Sticky = { id?: string; text: string; nearStepId: string | null; color?: string };

const setSticky = (h: Parameters<typeof rest>[0], workflowId: string, sticky: Sticky[]) => rest(h, USER).call(W.NotesUpdate.name, { workflowId, sticky });

export default {
  'workflows.canvas.sticky-notes.ac1': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const set = await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: ASK, nearStepId: S.sms }, { text: CHECK, nearStepId: S.wait }] }, 'the two sticky notes');
    const coloured = set.sticky.map((n) => ({ id: n.id, text: n.text, nearStepId: n.nearStepId, color: n.text === ASK ? 'blue' : 'yellow' }));
    expect.done(await setSticky(h, made.id, coloured), 'setting the colours through REST');
    const notes = await notesOf(h, expect, made.id);
    const ask = notes.sticky.find((n) => n.text === ASK);
    const check = notes.sticky.find((n) => n.text === CHECK);
    expect.equal(ask?.color, 'blue', `'${ASK}' reads blue`);
    expect.ok(check !== undefined && !('color' in check), `'${CHECK}' reads with no colour, as yellow is the default: ${JSON.stringify(check)}`);
  },

  'workflows.canvas.sticky-notes.ac2': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const set = await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: ASK, nearStepId: S.sms }] }, 'the sticky note');
    const note = set.sticky[0];
    await withRole(h, USER, VIEW_ONLY, async () => {
      forbidden(expect, await setSticky(h, made.id, [{ id: note?.id ?? '', text: ASK, nearStepId: S.sms, color: 'green' }]), 'setting its colour through REST');
    });
    const after = (await notesOf(h, expect, made.id)).sticky.find((n) => n.text === ASK);
    expect.ok(after !== undefined && !('color' in after), `the note keeps no colour: ${JSON.stringify(after)}`);
  },

  'workflows.canvas.sticky-notes.ac3': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: ASK, nearStepId: S.sms }] }, 'the sticky note');
    const before = await notesOf(h, expect, made.id);
    const note = before.sticky[0];
    refused(expect, await setSticky(h, made.id, [{ id: note?.id ?? '', text: ASK, nearStepId: S.sms, color: 'purple' }]), 'invalid_input', "setting the colour 'purple' through REST", 'sticky.0.color');
    expect.equal(await notesOf(h, expect, made.id), before, 'the note is unchanged');
  },

  'workflows.canvas.sticky-notes.ac4': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    expect.done(await setSticky(h, made.id, [{ text: ASK, nearStepId: S.sms, color: 'pink' }, { text: CHECK, nearStepId: S.wait }]), 'the two sticky notes, one pink');
    const { file } = await done(expect, rest(h, USER), W.Export, { id: made.id }, 'exporting it');
    const first = await done(expect, rest(h, USER), W.Import, { file }, 'importing the file');
    const firstNotes = await notesOf(h, expect, first.id);
    expect.equal(firstNotes.sticky.find((n) => n.text === ASK)?.color, 'pink', `the first new draft keeps '${ASK}' pink`);
    const parsed = JSON.parse(file) as { notes: { sticky: Sticky[] } };
    parsed.notes.sticky = parsed.notes.sticky.map((n) => (n.text === CHECK ? { ...n, color: 'gold' } : n));
    const second = await done(expect, rest(h, USER), W.Import, { file: JSON.stringify(parsed) }, "importing the copy giving 'Check the wait' the colour 'gold'");
    const secondNotes = await notesOf(h, expect, second.id);
    const check = secondNotes.sticky.find((n) => n.text === CHECK);
    expect.ok(check !== undefined && !('color' in check), `the second keeps '${CHECK}' with no colour: ${JSON.stringify(check)}`);
    expect.equal(secondNotes.sticky.find((n) => n.text === ASK)?.color, 'pink', `and '${ASK}' still pink`);
  },

  'workflows.canvas.sticky-notes.ac5': async ({ h, expect }) => {
    const NEW = 'Ask Kim before changing the wait';
    const made = await plainDraft(h, expect);
    expect.done(await setSticky(h, made.id, [{ text: ASK, nearStepId: S.wait, color: 'blue' }]), 'the blue sticky note');
    const page = await openCanvas(h, made.id);
    const sticky = (text: string) => page.getByTestId('sticky-note').filter({ hasText: text }).first();
    let count = await logged(h, made.id);

    await rightClick(page, sticky(ASK));
    await menuFor(page, 'note');
    const current: string[] = [];
    for (const colour of COLOURS) if ((await item(page, `colour-${colour}`).getAttribute('data-current')) === 'true') current.push(colour);
    expect.equal(current, ['blue'], 'the menu marks blue as the current colour');

    await choose(page, 'edit-sticky');
    await saveText(page, 'sticky-text-dialog', NEW);
    await notesWhen(h, expect, made.id, (n) => n.sticky[0]?.text === NEW, 'the new text');
    count = await oneEntry(h, expect, made.id, count, 'the new text');

    await rightClick(page, sticky(NEW));
    await menuFor(page, 'note');
    await choose(page, 'colour-green');
    const green = await notesWhen(h, expect, made.id, (n) => n.sticky[0]?.color === 'green', 'the colour green');
    expect.equal(green.sticky[0]?.text, NEW, 'the text stays');
    count = await oneEntry(h, expect, made.id, count, 'the colour');

    await rightClick(page, sticky(NEW));
    await menuFor(page, 'note');
    await choose(page, 'delete-sticky');
    await notesWhen(h, expect, made.id, (n) => n.sticky.length === 0, 'the note deleted');
    await oneEntry(h, expect, made.id, count, 'the delete');
    expect.ok(await page.getByTestId('sticky-note').first().waitFor({ state: 'detached', timeout: 10_000 }).then(() => true, () => false), 'the note is gone from the canvas');
  },
} satisfies Bindings;
