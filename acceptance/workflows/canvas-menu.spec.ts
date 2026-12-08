// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { USER, VIEW_ONLY, W, done, rest, withRole } from './helpers-build.ts';
import {
  CANVAS_ITEMS, CANVAS_TOOLS, NOTE_ITEMS, S, STEP_ITEMS, branchingDraft, canvasOf, choose, clipboardOf, closeMenu, disabledItems, emptySpot, focusedTestId, inView, isDisabled, isSelected, item, logged, mainLine, menuFor, menuOf,
  nextOf, notesWhen, onCanvas, onStep, oneEntry, openCanvas, openStepMenu, pause, pickStep, plainDraft, rightClick, rightClickEmpty, savedWhen, selectedBecome, stepNode, stepOf, toast, unsaved,
  type Locator, type Point,
} from './canvas-support.ts';

const NOTE = 'Ask Kim before changing the wait';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.menu.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac5': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac6': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac7': [...CANVAS_TOOLS],
  'workflows.canvas.menu.ac8': [...CANVAS_TOOLS],
};

async function beside(expect: Expect, menu: Locator, at: Point, what: string): Promise<void> {
  const box = await menu.boundingBox();
  expect.ok(box !== null, `${what} has a box`);
  if (!box) return;
  expect.ok(box.x >= at.x - 4 && box.x <= at.x + 32, `${what} opens just right of the pointer (${Math.round(at.x)}), at ${Math.round(box.x)}`);
  expect.ok(box.y - 8 <= at.y && at.y <= box.y + box.height + 8, `${what} spans the pointer's height (${Math.round(at.y)}): ${Math.round(box.y)} to ${Math.round(box.y + box.height)}`);
}

async function offers(expect: Expect, page: Awaited<ReturnType<typeof openCanvas>>, names: readonly string[], what: string): Promise<void> {
  const missing: string[] = [];
  for (const name of names) if (!(await item(page, name).isVisible())) missing.push(name);
  expect.equal(missing, [], `${what} offers every item`);
}

const sticky = (page: Awaited<ReturnType<typeof openCanvas>>, text: string) => page.getByTestId('sticky-note').filter({ hasText: text }).first();

export default {
  'workflows.canvas.menu.ac1': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: NOTE, nearStepId: S.wait }] }, 'the sticky note beside the wait');
    const page = await openCanvas(h, made.id);

    const onStepAt = await rightClick(page, stepNode(page, S.sms));
    await beside(expect, await menuFor(page, 'step'), onStepAt, "'Thank you text''s menu");
    await offers(expect, page, STEP_ITEMS, "the step's menu");
    expect.equal((await item(page, 'switch').innerText()).trim(), 'Switch off', "the step's menu offers to switch it off");
    await closeMenu(page);

    const onNoteAt = await rightClick(page, sticky(page, NOTE));
    await beside(expect, await menuFor(page, 'note'), onNoteAt, "the note's menu");
    await offers(expect, page, NOTE_ITEMS, "the note's menu");
    await closeMenu(page);

    const onCanvasAt = await rightClickEmpty(page);
    await beside(expect, await menuFor(page, 'canvas'), onCanvasAt, "the canvas's menu");
    await offers(expect, page, CANVAS_ITEMS, "the canvas's menu");
  },

  'workflows.canvas.menu.ac3': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    expect.equal(await clipboardOf(page), null, 'nothing has been copied in this browser');
    await openStepMenu(page, S.sms);
    expect.ok(await isDisabled(item(page, 'paste-after')), "'Paste after' is disabled");
    await closeMenu(page);
    await rightClickEmpty(page);
    await menuFor(page, 'canvas');
    expect.ok(await isDisabled(item(page, 'paste')), "'Paste' is disabled");
    await closeMenu(page);
    await unsaved(h, expect, made, 'with nothing to paste');
  },

  'workflows.canvas.menu.ac4': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const wait = stepNode(page, S.wait);
    await wait.focus();
    await page.keyboard.press('Shift+F10');
    const menu = await menuFor(page, 'step');
    expect.ok(await isSelected(page, S.wait), "the menu is the wait's: the wait is the step it acts on");
    const [m, n] = await Promise.all([menu.boundingBox(), wait.boundingBox()]);
    expect.ok(m !== null && n !== null, 'the menu and the step have boxes');
    if (m && n) {
      const edge = n.y + n.height;
      const screen = page.viewportSize()?.height ?? 800;
      expect.ok(m.x >= n.x && m.x <= n.x + 64, `the menu starts at the step's start (${Math.round(n.x)}), at ${Math.round(m.x)}`);
      expect.ok(m.y - 8 <= edge && edge <= m.y + m.height + 8, `the menu reaches the step's bottom edge (${Math.round(edge)}): ${Math.round(m.y)} to ${Math.round(m.y + m.height)}`);
      expect.ok(m.y >= edge - 24 || m.y + m.height >= screen - 24, `the menu opens at the step's bottom edge, or moved up only as far as the screen's bottom needs (it ends at ${Math.round(m.y + m.height)} of ${screen})`);
    }
    await page.keyboard.press('Escape');
    await menuOf(page).waitFor({ state: 'hidden', timeout: 10_000 });
    expect.equal(await focusedTestId(page), `step-${S.wait}`, "'Escape' closes it with focus back on the step");
    await page.keyboard.press('ContextMenu');
    await menuFor(page, 'step');
    expect.ok(await isSelected(page, S.wait), "the context-menu key opens the wait's menu again");
    await closeMenu(page);
    await canvasOf(page).focus();
    await page.keyboard.press('Shift+F10');
    await menuFor(page, 'canvas');
    expect.ok(await item(page, 'add-sticky').isVisible(), "on the canvas itself the canvas's own menu opens");
    await page.keyboard.press('Escape');
    await menuOf(page).waitFor({ state: 'hidden', timeout: 10_000 });
    expect.equal(await focusedTestId(page), 'workflow-canvas', "'Escape' brings focus back to the canvas");
  },

  'workflows.canvas.menu.ac5': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await page.evaluate(() => {
      const w = globalThis as unknown as { __menus: boolean[]; addEventListener(type: string, fn: (e: { defaultPrevented: boolean }) => void): void };
      w.__menus = [];
      w.addEventListener('contextmenu', (e) => w.__menus.push(e.defaultPrevented));
    });
    const bars: [string, Locator][] = [
      ['the zoom bar', canvasOf(page).getByRole('button', { name: 'Zoom in' })],
      ['the notes and stats bar', page.getByTestId('notes-toggle')],
    ];
    for (const [what, bar] of bars) {
      await rightClick(page, bar);
      await pause(400);
      expect.equal(await menuOf(page).isVisible(), false, `right-clicking ${what} opens no canvas menu`);
    }
    const seen = await page.evaluate(() => (globalThis as unknown as { __menus: boolean[] }).__menus);
    expect.equal(seen, [false, false], "both right-clicks are left to the browser's own menu (not prevented)");
  },

  'workflows.canvas.menu.ac6': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onCanvas(page, 'add-step');
    await pickStep(page, 'wait', 'wait');
    const saved = await savedWhen(h, expect, made.id, (d) => {
      const after = nextOf(d, S.tag);
      return after !== null && stepOf(d, after)?.kind === 'wait';
    }, 'a wait after the tag step on the first path');
    const waitId = nextOf(saved.draft, S.tag) ?? '';
    expect.equal(mainLine(saved.draft), [S.sms, S.ifElse, S.tag, waitId], 'the wait is saved at the end of the main line');
    expect.equal(nextOf(saved.draft, waitId), null, 'and leads nowhere');
    const panel = page.getByTestId('step-panel');
    expect.ok(await panel.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "the new wait's panel opens");
    expect.ok((await panel.innerText()).includes('Wait'), "the open panel is the wait's");
  },

  'workflows.canvas.menu.ac7': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    for (let i = 0; i < 3; i++) await canvasOf(page).getByRole('button', { name: 'Zoom in' }).click();
    const from = await emptySpot(page);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 700, from.y + 500, { steps: 12 });
    await page.mouse.up();
    await pause(300);
    const outOfView: string[] = [];
    for (const id of [S.sms, S.wait, S.tag]) if (!(await inView(page, stepNode(page, id)))) outOfView.push(id);
    expect.ok(outOfView.length > 0, 'before zooming to fit, some step is out of view');

    await onCanvas(page, 'add-sticky');
    const notes = await notesWhen(h, expect, made.id, (n) => n.sticky.length === 1, 'the new sticky note');
    expect.equal(notes.sticky.map((n) => ({ text: n.text, nearStepId: n.nearStepId })), [{ text: 'New note', nearStepId: null }], "a sticky note 'New note' is saved beside no step");

    await onCanvas(page, 'select-all');
    expect.equal(await selectedBecome(page, [S.sms, S.wait, S.tag]), [S.sms, S.tag, S.wait].sort(), 'every step is marked selected');

    await onCanvas(page, 'fit');
    await pause(600);
    const missing: string[] = [];
    for (const id of [S.sms, S.wait, S.tag]) if (!(await inView(page, stepNode(page, id)))) missing.push(id);
    expect.equal(missing, [], 'after zooming to fit, every step is back in view');
  },

  'workflows.canvas.menu.ac8': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.sms, 'copy');
    await toast(page, '1 step copied');
    const before = await logged(h, made.id);
    await rightClickEmpty(page);
    await menuFor(page, 'canvas');
    await choose(page, 'paste');
    const saved = await savedWhen(h, expect, made.id, (d) => nextOf(d, S.tag) !== null, 'a step after the tag step on the first path');
    const copyId = nextOf(saved.draft, S.tag) ?? '';
    const copy = stepOf(saved.draft, copyId);
    expect.ok(copyId !== S.sms, `the copy has a new id (${copyId})`);
    expect.equal({ name: copy?.name, body: copy?.['body'], next: copy?.next ?? null }, { name: 'Thank you text', body: stepOf(made.draft, S.sms)?.['body'], next: null }, "it is a copy of 'Thank you text', ending the main line");
    expect.equal(mainLine(saved.draft), [S.sms, S.ifElse, S.tag, copyId], 'saved at the end of the main line, after the tag step');
    await oneEntry(h, expect, made.id, before, 'the paste');
  },

  'workflows.canvas.menu.ac2': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    await done(expect, rest(h, USER), W.NotesUpdate, { workflowId: made.id, sticky: [{ text: NOTE, nearStepId: S.wait }] }, 'the sticky note');
    await withRole(h, USER, VIEW_ONLY, async () => {
      const page = await openCanvas(h, made.id);
      await onStep(page, S.sms, 'copy');
      await toast(page, '1 step copied');
      await rightClickEmpty(page);
      await menuFor(page, 'canvas');
      expect.equal(
        await disabledItems(page, CANVAS_ITEMS),
        { paste: true, 'add-step': true, 'add-sticky': true, 'select-all': false, fit: false },
        "on the canvas's menu 'Paste', 'Add a step' and 'Add a sticky note' are disabled while 'Select all' and 'Zoom to fit' stay",
      );
      await closeMenu(page);
      await rightClick(page, sticky(page, NOTE));
      await menuFor(page, 'note');
      const noteItems = await disabledItems(page, NOTE_ITEMS);
      expect.equal(Object.entries(noteItems).filter(([, off]) => !off).map(([name]) => name), [], "the note's edit, colours and delete are all disabled");
    });
  },
} satisfies Bindings;
