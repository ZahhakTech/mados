// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { USER, VIEW_ONLY, chain, draft, withRole, type Step } from './helpers-build.ts';
import {
  CANVAS_TOOLS, NAME, S, STEP_ITEMS, bookedACall, branchingDraft, choose, clipboardOf, closeMenu, disabledItems, emailStep, ids, item, logged, mainLine, newLead, nextOf, notesWhen, onStep,
  oneDay, oneEntry, openCanvas, openStepMenu, pause, pickStep, plainDraft, saveText, savedWhen, stepNode, stepOf, tagStep, thankYou, toast,
} from './canvas-support.ts';

const NOTE = 'Ask Kim before changing the wait';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.step-menu.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac5': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac6': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac7': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac8': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac9': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac10': [...CANVAS_TOOLS],
  'workflows.canvas.step-menu.ac11': [...CANVAS_TOOLS],
};

async function shows(page: Awaited<ReturnType<typeof openCanvas>>, id: string, words: string, present: boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    const text = await stepNode(page, id).innerText().catch(() => '');
    if (text.includes(words) === present) return true;
    if (Date.now() > until) return false;
    await pause(100);
  }
}

export default {
  'workflows.canvas.step-menu.ac1': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await onStep(page, S.wait, 'rename');
    await saveText(page, 'rename-step-dialog', 'Wait a day');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.wait)?.name === 'Wait a day', "the wait named 'Wait a day'");
    await oneEntry(h, expect, made.id, before, 'the rename');
    expect.ok(await shows(page, S.wait, 'Wait a day', true), 'the canvas shows the new name');
    await onStep(page, S.wait, 'edit');
    const panel = page.getByTestId('step-panel');
    expect.ok(await panel.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "'Edit' opens the step's panel");
    expect.equal(await panel.getByLabel('Action name').inputValue(), 'Wait a day', "the open panel is the wait's");
  },

  'workflows.canvas.step-menu.ac3': async ({ h, expect }) => {
    const paths = [
      { id: 'booked', name: 'Booked a call', next: 'tag-1' },
      { id: 'quote', name: 'Asked for a quote', next: 'email-1' },
      { id: 'none', name: 'None of the above', next: 'goto-1' },
    ];
    const made = await draft(h, expect, NAME, chain([newLead()], [
      thankYou(),
      oneDay(),
      bookedACall(paths),
      tagStep('tag-1', 'booked', { next: 'final-1' }),
      emailStep('email-1', { next: 'final-1' }),
      tagStep('final-1', 'followed-up', { name: 'Mark followed up', next: null }),
      { id: 'goto-1', kind: 'goto', target: S.wait } as unknown as Step,
    ]));
    const page = await openCanvas(h, made.id);
    const moves = async (id: string) => {
      await openStepMenu(page, id);
      const states = await disabledItems(page, ['move-up', 'move-down']);
      await closeMenu(page);
      return states;
    };
    expect.equal((await moves(S.sms))['move-up'], true, "'Move up' is disabled on 'Thank you text', where the trigger starts");
    expect.equal(await moves(S.ifElse), { 'move-up': true, 'move-down': true }, "both moves are disabled on 'Booked a call?'");
    expect.equal(await moves('goto-1'), { 'move-up': true, 'move-down': true }, 'both moves are disabled on the go-to step');
    expect.equal((await moves(S.wait))['move-down'], true, "'Move down' is disabled on the wait, as a branching step follows it");
    expect.equal(await moves('final-1'), { 'move-up': true, 'move-down': true }, "both moves are disabled on 'Mark followed up', which two steps lead to and nothing follows");
  },

  'workflows.canvas.step-menu.ac4': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.sms, 'copy');
    await toast(page, '1 step copied');
    const before = await logged(h, made.id);
    await onStep(page, S.wait, 'paste-after');
    const saved = await savedWhen(h, expect, made.id, (d) => !([S.tag, null] as (string | null)[]).includes(nextOf(d, S.wait)), 'a step pasted after the wait');
    const copyId = nextOf(saved.draft, S.wait) ?? '';
    const copy = stepOf(saved.draft, copyId);
    expect.equal(copyId, 'sms-2', 'the copy gets a new id of its kind');
    expect.equal({ name: copy?.name, body: copy?.['body'] }, { name: 'Thank you text', body: stepOf(made.draft, S.sms)?.['body'] }, "it is a copy of 'Thank you text'");
    expect.equal(mainLine(saved.draft), [S.sms, S.wait, copyId, S.tag], 'it runs after the wait and leads to the tag step; the original stays first');
    await oneEntry(h, expect, made.id, before, 'the paste');
  },

  'workflows.canvas.step-menu.ac5': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await onStep(page, S.ifElse, 'cut');
    await toast(page, '3 steps cut');
    const saved = await savedWhen(h, expect, made.id, (d) => !ids(d).includes(S.ifElse), "'Booked a call?' gone");
    expect.equal(ids(saved.draft), [S.sms], "the tag and email steps go with it, leaving 'Thank you text'");
    expect.equal(nextOf(saved.draft, S.sms), null, "'Thank you text' ends the draft");
    await oneEntry(h, expect, made.id, before, 'the cut');
    const clip = await clipboardOf(page);
    expect.equal((clip?.steps ?? []).map((s) => s.id).sort(), [S.email, S.ifElse, S.tag].sort(), 'the three steps are on the clipboard');
  },

  'workflows.canvas.step-menu.ac6': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await onStep(page, S.sms, 'duplicate');
    const saved = await savedWhen(h, expect, made.id, (d) => nextOf(d, S.sms) !== S.wait, "a step after 'Thank you text'");
    const copyId = nextOf(saved.draft, S.sms) ?? '';
    expect.ok(copyId !== S.sms && copyId !== '', `the copy has a new id (${copyId})`);
    expect.equal(stepOf(saved.draft, copyId)?.name, 'Thank you text', "it is a copy of 'Thank you text'");
    expect.equal(mainLine(saved.draft), [S.sms, copyId, S.wait, S.tag], 'saved right after the original, leading to the wait');
    await oneEntry(h, expect, made.id, before, 'the duplicate');
  },

  'workflows.canvas.step-menu.ac7': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await onStep(page, S.sms, 'move-down');
    const down = [S.wait, S.sms, S.tag];
    await savedWhen(h, expect, made.id, (d) => JSON.stringify(mainLine(d)) === JSON.stringify(down), "'Thank you text' below the wait");
    const after = await oneEntry(h, expect, made.id, before, 'moving down');
    await onStep(page, S.tag, 'move-up');
    const up = [S.wait, S.tag, S.sms];
    await savedWhen(h, expect, made.id, (d) => JSON.stringify(mainLine(d)) === JSON.stringify(up), "the tag step above 'Thank you text'");
    await oneEntry(h, expect, made.id, after, 'moving up');
  },

  'workflows.canvas.step-menu.ac8': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const panel = page.getByTestId('step-panel');
    await onStep(page, S.tag, 'insert-before');
    await pickStep(page, 'wait', 'wait');
    const first = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 4, 'a step inserted before the tag step');
    const newWait = mainLine(first.draft)[2] ?? '';
    expect.equal(stepOf(first.draft, newWait)?.kind, 'wait', 'the new step is a wait');
    expect.equal(mainLine(first.draft), [S.sms, S.wait, newWait, S.tag], 'it runs before the tag step, the first wait now leading to it');
    expect.ok(await panel.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "the new wait's panel opens");
    expect.ok((await panel.innerText()).includes('Wait'), "the open panel is the wait's");
    await onStep(page, S.sms, 'insert-after');
    await pickStep(page, 'sms', 'sms');
    const second = await savedWhen(h, expect, made.id, (d) => mainLine(d).length === 5, "a step inserted after 'Thank you text'");
    const newSms = mainLine(second.draft)[1] ?? '';
    expect.equal({ kind: stepOf(second.draft, newSms)?.kind, channel: stepOf(second.draft, newSms)?.['channel'] }, { kind: 'send', channel: 'sms' }, 'the new step is an SMS step');
    expect.equal(mainLine(second.draft), [S.sms, newSms, S.wait, newWait, S.tag], "it runs right after 'Thank you text'");
    expect.ok((await panel.innerText()).includes('Send SMS'), "the new SMS step's panel opens");
  },

  'workflows.canvas.step-menu.ac9': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.sms, 'switch');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled === true, "'Thank you text' switched off");
    expect.ok(await shows(page, S.sms, 'Off', true), "the step shows 'Off' on the canvas");
    await openStepMenu(page, S.sms);
    expect.equal((await item(page, 'switch').innerText()).trim(), 'Switch on', "its menu now offers 'Switch on'");
    await choose(page, 'switch');
    await savedWhen(h, expect, made.id, (d) => stepOf(d, S.sms)?.disabled !== true, "'Thank you text' switched on");
    expect.ok(await shows(page, S.sms, 'Off', false), "'Off' is gone from the step");
  },

  'workflows.canvas.step-menu.ac10': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    const page = await openCanvas(h, made.id);
    const mark = stepNode(page, S.wait).getByTestId('step-note-mark');
    await onStep(page, S.wait, 'note');
    await saveText(page, 'step-note-dialog', NOTE);
    await notesWhen(h, expect, made.id, (n) => n.steps[S.wait] === NOTE, 'the note on the wait');
    expect.ok(await mark.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), 'the wait shows its note mark');
    await openStepMenu(page, S.wait);
    expect.equal((await item(page, 'note').innerText()).trim(), 'Edit the note', "its menu now offers 'Edit the note'");
    await choose(page, 'note');
    await saveText(page, 'step-note-dialog', '');
    await notesWhen(h, expect, made.id, (n) => !(S.wait in n.steps), 'the note removed');
    expect.ok(await mark.waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => false), 'the note mark goes');
  },

  'workflows.canvas.step-menu.ac11': async ({ h, expect }) => {
    const paths = [
      { id: 'booked', name: 'Booked a call', next: S.tag },
      { id: 'none', name: 'None of the above', next: S.email },
    ];
    const made = await draft(h, expect, NAME, chain([newLead()], [thankYou(), oneDay(), bookedACall(paths), tagStep(S.tag, 'booked', { next: null }), emailStep(S.email, { next: null })]));
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await onStep(page, S.wait, 'delete');
    const first = await savedWhen(h, expect, made.id, (d) => !ids(d).includes(S.wait), 'the wait deleted');
    expect.equal(nextOf(first.draft, S.sms), S.ifElse, "'Thank you text' leads to 'Booked a call?'");
    const after = await oneEntry(h, expect, made.id, before, 'deleting the wait');
    await openStepMenu(page, S.ifElse);
    expect.ok((await item(page, 'delete').innerText()).includes('Delete step and its branches'), "the branching step's item says it takes its branches");
    await choose(page, 'delete');
    await page.getByTestId('workflow-confirm-go').click({ timeout: 10_000 });
    const second = await savedWhen(h, expect, made.id, (d) => !ids(d).includes(S.ifElse), "'Booked a call?' deleted");
    expect.equal(ids(second.draft), [S.sms], "both of its paths' steps go with it, leaving 'Thank you text' alone");
    await oneEntry(h, expect, made.id, after, 'deleting the branching step');
  },

  'workflows.canvas.step-menu.ac2': async ({ h, expect }) => {
    const made = await plainDraft(h, expect);
    await withRole(h, USER, VIEW_ONLY, async () => {
      const page = await openCanvas(h, made.id);
      await openStepMenu(page, S.sms);
      const states = await disabledItems(page, STEP_ITEMS.filter((name) => name !== 'paste-after'));
      const wrong = Object.entries(states).filter(([name, off]) => off !== !['copy', 'edit'].includes(name)).map(([name, off]) => `${name} ${off ? 'disabled' : 'enabled'}`);
      expect.equal(wrong, [], "every item that would change the step is disabled while 'Copy' and 'Edit' stay");
      await choose(page, 'edit');
      const panel = page.getByTestId('step-panel');
      expect.ok(await panel.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false), "'Edit' opens the step's panel");
      expect.ok((await panel.getByLabel('Action name').getAttribute('readonly')) !== null, 'the step name is read-only');
      expect.equal(await page.getByTestId('delete-step').count(), 0, 'the panel offers no way to delete the step');
    });
  },
} satisfies Bindings;
