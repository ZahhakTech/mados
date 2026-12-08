// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { KIM, VIEW_ONLY, chain, entries, save, withRole } from './helpers-build.ts';
import {
  CANVAS_TOOLS, MOD, S, canvasOf, saveError, ids, newLead, notesWhen, onStep, openCanvas, pause, plainDraft, saveText, savedWhen, stepNode, stepOf, tagStep, thankYou, unsaved,
} from './canvas-support.ts';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.undo.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac5': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac6': [...CANVAS_TOOLS],
  'workflows.canvas.undo.ac7': [...CANVAS_TOOLS],
};

type Page = Awaited<ReturnType<typeof openCanvas>>;

const undoButton = (page: Page) => page.getByTestId('undo-change');
const redoButton = (page: Page) => page.getByTestId('redo-change');

async function enabled(button: ReturnType<typeof undoButton>, want: boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if ((await button.isEnabled()) === want) return true;
    if (Date.now() > until) return false;
    await pause(100);
  }
}

const gone = (h: Harness, expect: Expect, id: string, what: string) => savedWhen(h, expect, id, (d) => !ids(d).includes(S.wait), what);
const back = (h: Harness, expect: Expect, id: string, what: string) => savedWhen(h, expect, id, (d) => ids(d).includes(S.wait) && stepOf(d, S.sms)?.next === S.wait, what);

async function withWaitDeleted(h: Harness, expect: Expect) {
  const made = await plainDraft(h, expect);
  const page = await openCanvas(h, made.id);
  await onStep(page, S.wait, 'delete');
  await gone(h, expect, made.id, 'the wait deleted');
  return { made, page };
}

export default {
  'workflows.canvas.undo.ac1': async ({ h, expect }) => {
    const { made, page } = await withWaitDeleted(h, expect);
    const deleted = (await entries(h, made.id)).at(-1);
    expect.ok(await enabled(undoButton(page), true), "'Undo' is offered");
    await undoButton(page).click();
    await back(h, expect, made.id, "'Undo' brings the wait back");
    expect.ok(await enabled(redoButton(page), true), "'Redo' is offered");
    await redoButton(page).click();
    await gone(h, expect, made.id, "'Redo' takes the wait away again");
    const log = await entries(h, made.id);
    const undo = log.find((e) => e.undoOf === deleted?.id);
    const redo = log.find((e) => undo !== undefined && e.undoOf === undo.id);
    expect.ok(undo !== undefined, 'the undo is an Activity log entry undoing the delete');
    expect.ok(redo !== undefined, "the redo's Activity log entry undoes the undo's own entry");
  },

  'workflows.canvas.undo.ac2': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const after = await save(h, expect, made.id, chain([newLead()], [thankYou(), tagStep()]));
    expect.ok(!ids(after.draft).includes(S.wait), 'Sam deleted the wait');
    await withRole(h, KIM, VIEW_ONLY, async () => {
      const page = await openCanvas(h, made.id, KIM);
      expect.equal([await undoButton(page).isEnabled(), await redoButton(page).isEnabled()], [false, false], "'Undo' and 'Redo' are disabled for Kim: Sam's change is not on her stack");
      await canvasOf(page).focus();
      await page.keyboard.press(`${MOD}+z`);
      await pause(1_000);
      expect.equal(await stepNode(page, S.wait).count(), 0, 'nothing is undone on the canvas');
      await unsaved(h, expect, after, "after Kim's 'Ctrl+Z'", KIM, 'Acme', 0);
    });
  },

  'workflows.canvas.undo.ac3': async ({ h, expect }) => {
    const { made, page } = await withWaitDeleted(h, expect);
    expect.ok(await enabled(undoButton(page), true), "'Undo' is offered");
    await undoButton(page).click();
    await back(h, expect, made.id, 'the delete undone');
    expect.ok(await enabled(redoButton(page), true), "'Redo' is offered after the undo");
    await onStep(page, S.sms, 'switch');
    const switched = await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled === true, "'Thank you text' switched off");
    expect.ok(await enabled(redoButton(page), false), "the new change makes 'Redo' disabled");
    await canvasOf(page).focus();
    await page.keyboard.press(`${MOD}+Shift+z`);
    await unsaved(h, expect, switched, "after 'Shift+Ctrl+Z'");
    const now = await savedWhen(h, expect, made.id, () => true, 'reading the draft');
    expect.ok(ids(now.draft).includes(S.wait) && stepOf(now.draft, S.sms)?.disabled === true, "nothing is redone: the wait stays, and 'Thank you text' stays switched off");
  },

  'workflows.canvas.undo.ac4': async ({ h, expect }) => {
    const { made, page } = await withWaitDeleted(h, expect);
    await canvasOf(page).focus();
    expect.ok(await enabled(undoButton(page), true), 'the delete can be undone');
    await page.keyboard.press(`${MOD}+z`);
    await back(h, expect, made.id, "'Ctrl+Z' brings the wait back");
    expect.ok(await enabled(redoButton(page), true), 'the undo can be redone');
    await page.keyboard.press(`${MOD}+Shift+z`);
    await gone(h, expect, made.id, "'Shift+Ctrl+Z' takes it away again");
    expect.ok(await enabled(undoButton(page), true), 'the redo can be undone');
    await page.keyboard.press(`${MOD}+z`);
    await back(h, expect, made.id, "'Ctrl+Z' brings it back again");
    expect.ok(await enabled(redoButton(page), true), 'and can be redone');
    await page.keyboard.press('Control+y');
    await gone(h, expect, made.id, "'Ctrl+Y' takes it away again");
  },

  'workflows.canvas.undo.ac5': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.wait, 'rename');
    await saveText(page, 'rename-step-dialog', 'Wait a day');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === 'Wait a day', "the wait named 'Wait a day'");
    await onStep(page, S.wait, 'note');
    await saveText(page, 'step-note-dialog', 'Ask Kim first');
    await notesWhen(h, expect, made.id, (n) => n.steps[S.wait] === 'Ask Kim first', 'the note on the wait');
    await pause(800);
    await canvasOf(page).focus();
    await page.keyboard.press(`${MOD}+z`);
    await notesWhen(h, expect, made.id, (n) => !(S.wait in n.steps), "'Ctrl+Z' takes back the note");
    await pause(600);
    const named = await savedWhen(h, expect, made.id, () => true, 'reading the draft');
    expect.equal(stepOf(named.draft, S.wait)?.name, 'Wait a day', "not the change before it: the name 'Wait a day' stays");
  },

  'workflows.canvas.undo.ac7': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.wait, 'rename');
    await saveText(page, 'rename-step-dialog', 'Wait a day');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === 'Wait a day', "the wait named 'Wait a day'");
    await page.getByTestId('notes-toggle').click();
    const note = page.getByTestId('workflow-note');
    await note.waitFor({ state: 'visible', timeout: 10_000 });
    await note.fill('Owned by Sam');
    await note.press('Tab');
    await notesWhen(h, expect, made.id, (n) => n.workflow === 'Owned by Sam', "the workflow's note");
    await pause(800);
    await canvasOf(page).focus();
    await page.keyboard.press(`${MOD}+z`);
    await notesWhen(h, expect, made.id, (n) => n.workflow === null, "'Ctrl+Z' takes back the note");
    await pause(600);
    const named = await savedWhen(h, expect, made.id, () => true, 'reading the draft');
    expect.equal(stepOf(named.draft, S.wait)?.name, 'Wait a day', "the name 'Wait a day' stays");
  },

  'workflows.canvas.undo.ac6': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.wait, 'rename');
    await saveText(page, 'rename-step-dialog', 'Wait a day');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === 'Wait a day', "the wait named 'Wait a day'");
    await onStep(page, S.sms, 'switch');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled === true, "'Thank you text' switched off");
    expect.ok(await enabled(undoButton(page), true), "'Undo' is offered");
    await undoButton(page).click();
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled !== true, "the first 'Undo' takes back the switch");
    expect.ok(await enabled(undoButton(page), true), "'Undo' is still offered for the rename");
    await undoButton(page).click();
    const back = await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === undefined, "the second 'Undo' takes back the name").catch(async (error: unknown) => {
      throw new Error(`${String(error)}; the screen says ${(await saveError(page)) ?? 'nothing of a refusal'}`);
    });
    expect.equal(back.draft.steps, made.draft.steps, 'the draft is as it was');
  },
} satisfies Bindings;
