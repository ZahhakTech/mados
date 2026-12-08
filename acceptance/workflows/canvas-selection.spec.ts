// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, VIEW_ONLY, chain, draft, withRole } from './helpers-build.ts';
import {
  CANVAS_TOOLS, MOD, NAME, S, canvasOf, choose, clickEmpty, clipboardOf, closeMenu, disabledItems, focusInWords, ids, isSelected, item, logged, mainLine, menuFor, newLead, nextOf, oneDay, oneEntry, onStep, openCanvas, pause,
  plainDraft, rightClick, savedWhen, selectedBecome, stepNode, stepOf, tagStep, thankYou, toast, unsaved,
} from './canvas-support.ts';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.selection.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac5': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac6': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac7': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac8': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac9': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac10': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac11': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac12': [...CANVAS_TOOLS],
  'workflows.canvas.selection.ac13': [...CANVAS_TOOLS],
};

type Page = Awaited<ReturnType<typeof openCanvas>>;
const sorted = (list: readonly string[]) => [...list].sort();

async function shiftClick(page: Page, ...steps: string[]): Promise<void> {
  for (const id of steps) await stepNode(page, id).click({ modifiers: ['Shift'] });
}

export default {
  'workflows.canvas.selection.ac1': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.sms, S.wait);
    expect.equal(await selectedBecome(page, [S.sms, S.wait]), sorted([S.sms, S.wait]), "'Thank you text' and the wait show as selected");
    expect.ok((await isSelected(page, S.sms)) && (await isSelected(page, S.wait)), 'both are marked selected and pressed');
    await shiftClick(page, S.wait);
    expect.equal(await selectedBecome(page, [S.sms]), [S.sms], 'the second click takes the wait out');
    await stepNode(page, S.tag).click({ modifiers: [MOD] });
    expect.equal(await selectedBecome(page, [S.sms, S.tag]), sorted([S.sms, S.tag]), "the tag step joins with 'Ctrl'");
    expect.equal(await page.getByTestId('step-panel').isVisible(), false, 'selecting opens no step');
    await stepNode(page, S.wait).click();
    const panel = page.getByTestId('step-panel');
    expect.ok(await panel.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "the plain click opens the wait's panel");
    expect.ok((await panel.innerText()).includes('Wait'), "the open panel is the wait's");
  },

  'workflows.canvas.selection.ac3': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await stepNode(page, S.wait).click();
    const name = page.getByTestId('step-panel').getByLabel('Action name');
    await name.click();
    await name.fill('Wait a day');
    await name.press('Backspace');
    await name.press(`${MOD}+a`);
    await name.press(`${MOD}+c`);
    await pause(1_500);
    expect.equal(await name.inputValue(), 'Wait a da', "'Backspace' changes the name field's text");
    expect.equal(await page.locator('.react-flow__node-step').count(), 3, 'no step is deleted on the canvas');
    expect.equal(await clipboardOf(page), null, 'no step is copied');
    expect.equal(await page.getByTestId('toast').filter({ hasText: 'copied' }).count(), 0, 'nothing says steps were copied');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === 'Wait a da', 'the name typed saved');
    await onStep(page, S.wait, 'rename');
    const text = page.getByTestId('canvas-menu-text');
    await text.waitFor({ state: 'visible', timeout: 10_000 });
    await text.press('Home');
    await text.press('Delete');
    expect.equal(await text.inputValue(), 'ait a da', "'Delete' in the dialog changes its text");
    await page.keyboard.press('Escape');
    await page.getByTestId('rename-step-dialog').waitFor({ state: 'hidden', timeout: 10_000 });
    await pause(1_000);
    expect.equal(await page.locator('.react-flow__node-step').count(), 3, 'no step is deleted on the canvas');
    const saved = await savedWhen(h, expect, made.id, () => true, 'reading the draft');
    expect.equal(ids(saved.draft), [S.sms, S.wait, S.tag], 'every step is still in the saved draft');
    expect.equal(stepOf(saved.draft, S.wait)?.name, 'Wait a da', 'the dialog left unsaved changes nothing');
  },

  'workflows.canvas.selection.ac4': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const [w, t] = await Promise.all([stepNode(page, S.wait).boundingBox(), stepNode(page, S.tag).boundingBox()]);
    expect.ok(w !== null && t !== null, 'the wait and the tag step have boxes');
    if (!w || !t) return;
    const from = { x: Math.min(w.x, t.x) - 30, y: w.y - 14 };
    const to = { x: Math.max(w.x + w.width, t.x + t.width) + 30, y: t.y + t.height + 14 };
    await page.keyboard.down('Shift');
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    expect.equal(await selectedBecome(page, [S.wait, S.tag]), sorted([S.wait, S.tag]), "the wait and the tag step show as selected, and 'Thank you text' does not");
  },

  'workflows.canvas.selection.ac5': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.wait, S.tag);
    await selectedBecome(page, [S.wait, S.tag]);
    await rightClick(page, stepNode(page, S.wait));
    const menu = await menuFor(page, 'step');
    expect.ok(await menu.getByText('2 steps selected').isVisible(), "the menu is headed '2 steps selected'");
    expect.ok((await item(page, 'delete').innerText()).includes('Delete 2 steps'), "it offers 'Delete 2 steps'");
    const before = await logged(h, made.id);
    await choose(page, 'delete');
    const saved = await savedWhen(h, expect, made.id, (d) => d.steps.length === 1, 'both steps deleted');
    expect.equal(ids(saved.draft), [S.sms], "both leave the draft, 'Thank you text' staying");
    expect.equal(nextOf(saved.draft, S.sms), null, "'Thank you text' ends it");
    await oneEntry(h, expect, made.id, before, 'deleting both');
  },

  'workflows.canvas.selection.ac6': async ({ h, expect }) => {
    const made = await draft(h, expect, NAME, chain([newLead()], [thankYou(), oneDay(S.wait, { disabled: true }), tagStep()]));
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.sms, S.wait);
    await selectedBecome(page, [S.sms, S.wait]);
    await rightClick(page, stepNode(page, S.sms));
    await menuFor(page, 'step');
    expect.equal((await item(page, 'switch').innerText()).trim(), 'Switch off', "'Switch off' is offered, as one of them is on");
    const before = await logged(h, made.id);
    await choose(page, 'switch');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled === true && stepOf(d, S.wait)?.disabled === true, 'both switched off');
    const switched = await oneEntry(h, expect, made.id, before, 'switching both off');
    await rightClick(page, stepNode(page, S.sms));
    await menuFor(page, 'step');
    await choose(page, 'duplicate');
    const saved = await savedWhen(h, expect, made.id, (d) => d.steps.length === 5, 'copies of both');
    const line = mainLine(saved.draft);
    expect.equal([line[0], line[1], line[4]], [S.sms, S.wait, S.tag], `the copies go after the wait, before the tag step: ${JSON.stringify(line)}`);
    expect.equal([stepOf(saved.draft, line[2] ?? '')?.name, stepOf(saved.draft, line[3] ?? '')?.kind], ['Thank you text', 'wait'], "the copies are of 'Thank you text' and the wait, in that order");
    await oneEntry(h, expect, made.id, switched, 'duplicating both');
  },

  'workflows.canvas.selection.ac7': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.sms, S.wait);
    await selectedBecome(page, [S.sms, S.wait]);
    await clickEmpty(page);
    expect.equal(await selectedBecome(page, []), [], 'clicking the empty canvas leaves no step selected');
    await shiftClick(page, S.sms, S.wait);
    await selectedBecome(page, [S.sms, S.wait]);
    await page.keyboard.press('Escape');
    expect.equal(await selectedBecome(page, []), [], "'Escape' leaves no step selected");
    await unsaved(h, expect, made, 'clearing the selection', USER, 'Acme', 0);
  },

  'workflows.canvas.selection.ac9': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    expect.equal(await selectedBecome(page, []), [], 'no step is selected');
    const before = await logged(h, made.id);
    await stepNode(page, S.wait).focus();
    await page.keyboard.press(`${MOD}+d`);
    const first = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 4, 'the wait duplicated');
    const copy = mainLine(first.draft)[2] ?? '';
    expect.equal({ line: mainLine(first.draft), kind: stepOf(first.draft, copy)?.kind }, { line: [S.sms, S.wait, copy, S.tag], kind: 'wait' }, 'the focused wait is duplicated right after itself');
    const duplicated = await oneEntry(h, expect, made.id, before, 'the duplicate');
    await page.keyboard.press('Escape');
    expect.equal(await selectedBecome(page, []), [], 'the selection is cleared');
    await stepNode(page, S.tag).focus();
    await page.keyboard.press(`${MOD}+x`);
    await toast(page, '1 step cut');
    const second = await savedWhen(h, expect, made.id, (d) => !ids(d).includes(S.tag), 'the tag step cut');
    expect.equal(mainLine(second.draft), [S.sms, S.wait, copy], 'the focused tag step is cut');
    await oneEntry(h, expect, made.id, duplicated, 'the cut');
  },

  'workflows.canvas.selection.ac10': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await stepNode(page, S.tag).focus();
    await page.keyboard.press('Backspace');
    const first = await savedWhen(h, expect, made.id, (d) => !ids(d).includes(S.tag), "the tag step deleted by 'Backspace'");
    expect.equal(ids(first.draft), [S.sms, S.wait], "'Backspace' deletes the focused tag step");
    const deleted = await oneEntry(h, expect, made.id, before, "the 'Backspace'");
    await canvasOf(page).focus();
    await page.keyboard.press(`${MOD}+a`);
    expect.equal(await selectedBecome(page, [S.sms, S.wait]), sorted([S.sms, S.wait]), 'both steps left show as selected');
    await page.keyboard.press('Delete');
    const saved = await savedWhen(h, expect, made.id, (d) => d.steps.length === 0, 'every step deleted');
    expect.equal(saved.draft.triggers.length, 1, 'the trigger stays');
    await oneEntry(h, expect, made.id, deleted, "deleting both with 'Delete'");
  },

  'workflows.canvas.selection.ac11': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const help = page.getByTestId('canvas-shortcuts-help');
    await canvasOf(page).focus();
    await page.keyboard.press('?');
    expect.ok(await help.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "'?' opens the list of keyboard shortcuts");
    expect.ok((await help.innerText()).includes('Keyboard shortcuts'), 'it is the list of keyboard shortcuts');
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.getByTestId('canvas-shortcuts').click();
    expect.ok(await help.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), 'the keyboard button by the zoom controls opens it too');
  },

  'workflows.canvas.selection.ac12': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await stepNode(page, S.sms).click({ modifiers: [MOD] });
    expect.equal(await selectedBecome(page, [S.sms]), [S.sms], "'Thank you text' is selected");
    await page.keyboard.press(`${MOD}+c`);
    const focus = await focusInWords(page);
    await toast(page, '1 step copied').catch((error: unknown) => {
      throw new Error(`${String(error)}; focus was on ${focus}`);
    });
    await stepNode(page, S.sms).click({ modifiers: [MOD] });
    await stepNode(page, S.wait).click({ modifiers: [MOD] });
    expect.equal(await selectedBecome(page, [S.wait]), [S.wait], 'the wait alone is selected');
    await page.keyboard.press(`${MOD}+v`);
    const first = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 4, 'a copy pasted after the wait');
    const one = mainLine(first.draft)[2] ?? '';
    expect.equal(mainLine(first.draft), [S.sms, S.wait, one, S.tag], 'the first copy is saved right after the wait, leading to the tag step');
    expect.equal(stepOf(first.draft, one)?.name, 'Thank you text', "it is a copy of 'Thank you text'");
    await page.keyboard.press('Escape');
    expect.equal(await selectedBecome(page, []), [], 'the selection is cleared');
    await page.keyboard.press(`${MOD}+v`);
    const second = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 5, 'a second copy');
    const two = mainLine(second.draft)[4] ?? '';
    expect.equal(mainLine(second.draft), [S.sms, S.wait, one, S.tag, two], 'with nothing selected the second is saved at the end of the main line, after the tag step');
  },

  'workflows.canvas.selection.ac13': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.wait, S.tag);
    await selectedBecome(page, [S.wait, S.tag]);
    await rightClick(page, stepNode(page, S.wait));
    await menuFor(page, 'step');
    await choose(page, 'copy');
    await toast(page, '2 steps copied');
    const before = await logged(h, made.id);
    await rightClick(page, stepNode(page, S.wait));
    const menu = await menuFor(page, 'step');
    expect.ok(await menu.getByText('2 steps selected').isVisible(), 'the menu is for both steps');
    await choose(page, 'cut');
    await toast(page, '2 steps cut');
    const saved = await savedWhen(h, expect, made.id, (d) => d.steps.length === 1, 'both steps cut');
    expect.equal(ids(saved.draft), [S.sms], "both leave the draft, 'Thank you text' staying");
    await oneEntry(h, expect, made.id, before, 'the cut');
    expect.equal(((await clipboardOf(page))?.steps ?? []).map((s) => s.id).sort(), sorted([S.wait, S.tag]), 'the clipboard holds both');
  },

  'workflows.canvas.selection.ac2': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    await withRole(h, USER, VIEW_ONLY, async () => {
      const page = await openCanvas(h, made.id);
      await shiftClick(page, S.sms, S.wait);
      await selectedBecome(page, [S.sms, S.wait]);
      await rightClick(page, stepNode(page, S.sms));
      const menu = await menuFor(page, 'step');
      expect.ok(await menu.getByText('2 steps selected').isVisible(), 'the menu is for the two steps');
      expect.equal(
        await disabledItems(page, ['copy', 'cut', 'duplicate', 'switch', 'delete']),
        { copy: false, cut: true, duplicate: true, switch: true, delete: true },
        "the menu offers 'Copy', with cut, duplicate, switch off and delete disabled",
      );
      await closeMenu(page);
      await page.keyboard.press('Delete');
      await pause(1_500);
      expect.equal([await stepNode(page, S.sms).count(), await stepNode(page, S.wait).count()], [1, 1], "'Delete' leaves both steps on the canvas");
      await unsaved(h, expect, made, "after 'Delete'", USER, 'Acme', 0);
    });
  },

  'workflows.canvas.selection.ac8': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await shiftClick(page, S.sms);
    await selectedBecome(page, [S.sms]);
    await page.keyboard.press(`${MOD}+c`);
    const focus = await focusInWords(page);
    await toast(page, '1 step copied').catch((error: unknown) => {
      throw new Error(`${String(error)}; focus was on ${focus}`);
    });
    await page.keyboard.press('Escape');
    await shiftClick(page, S.wait);
    expect.equal(await selectedBecome(page, [S.wait]), [S.wait], 'the wait alone is selected');
    await page.keyboard.press(`${MOD}+v`);
    const first = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 4, 'a copy pasted after the wait');
    const one = mainLine(first.draft)[2] ?? '';
    expect.equal(mainLine(first.draft), [S.sms, S.wait, one, S.tag], 'the first copy is saved right after the wait, leading to the tag step');
    expect.equal(stepOf(first.draft, one)?.name, 'Thank you text', "it is a copy of 'Thank you text'");
    await page.keyboard.press('Escape');
    expect.equal(await selectedBecome(page, []), [], 'the selection is cleared');
    await page.keyboard.press(`${MOD}+v`);
    const second = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 5, 'a second copy');
    const two = mainLine(second.draft)[4] ?? '';
    expect.equal(mainLine(second.draft), [S.sms, S.wait, one, S.tag, two], 'with nothing selected the second is saved at the end of the main line, after the tag step');
  },
} satisfies Bindings;
