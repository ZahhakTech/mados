// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { USER, VIEW_ONLY, chain, draft, withRole, type Step } from './helpers-build.ts';
import {
  CANVAS_TOOLS, NAME, S, bookedACall, branchingDraft, choose, closeMenu, disabledItems, emailStep, ids, isDisabled, item, logged, newLead, nextOf, onCanvas, onStep, oneEntry, openCanvas,
  pickStep, saveText, savedWhen, stepNode, stepOf, tagStep, thankYou, toast, type Draft,
} from './canvas-support.ts';

export const uses: BindingFile['uses'] = {
  'workflows.canvas.paths.ac1': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac2': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac3': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac4': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac5': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac6': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac7': [...CANVAS_TOOLS],
  'workflows.canvas.paths.ac8': [...CANVAS_TOOLS],
};

async function threePaths(h: Harness, expect: Expect) {
  const paths = [
    { id: 'booked', name: 'Booked a call', next: S.tag },
    { id: 'quote', name: 'Asked for a quote', next: S.email },
    { id: 'none', name: 'None of the above', next: null },
  ];
  return draft(h, expect, NAME, chain([newLead()], [thankYou(), bookedACall(paths), tagStep(S.tag, 'booked', { next: null }), emailStep(S.email, { next: null })]));
}

const pathsOf = (d: Draft, id: string = S.ifElse) => (stepOf(d, id)?.branches ?? []).map((b) => ({ id: b.id, name: b.name ?? '', next: b.next ?? null }));
const nextOnPath = (d: Draft, branch: string, id: string = S.ifElse) => pathsOf(d, id).find((b) => b.id === branch)?.next ?? null;

async function openPaths(page: Awaited<ReturnType<typeof openCanvas>>, id: string = S.ifElse): Promise<void> {
  await onStep(page, id, 'paths');
  await item(page, 'add-path').waitFor({ state: 'visible', timeout: 10_000 });
}

async function openPath(page: Awaited<ReturnType<typeof openCanvas>>, branch: string): Promise<void> {
  await choose(page, `path-${branch}`);
  await item(page, 'rename-path').waitFor({ state: 'visible', timeout: 10_000 });
}

export default {
  'workflows.canvas.paths.ac1': async ({ h, expect }) => {
    const router = {
      id: 'router-1',
      kind: 'router',
      name: 'Which service?',
      value: '{{contact.service}}',
      branches: [
        { id: 'repairs', name: 'Repairs', values: ['repairs'], next: null },
        { id: 'other', name: 'Something else', next: null },
      ],
    } as unknown as Step;
    const paths = [
      { id: 'booked', name: 'Booked a call', next: S.tag },
      { id: 'none', name: 'None of the above', next: 'router-1' },
    ];
    const made = await draft(h, expect, NAME, chain([newLead()], [thankYou(), bookedACall(paths), tagStep(S.tag, 'booked', { next: null }), router]));
    const page = await openCanvas(h, made.id);
    const each = [
      { id: S.ifElse, first: 'booked', last: 'none', names: ['Booked a call', 'None of the above'] },
      { id: 'router-1', first: 'repairs', last: 'other', names: ['Repairs', 'Something else'] },
    ];
    for (const { id, first, last, names } of each) {
      await openPaths(page, id);
      expect.equal([(await item(page, `path-${first}`).innerText()).trim(), (await item(page, `path-${last}`).innerText()).trim()], names, `the page lists the paths of ${id}`);
      await choose(page, 'add-path');
      const saved = await savedWhen(h, expect, made.id, (d) => pathsOf(d, id).length === 3, `a third path saved on ${id}`);
      const order = pathsOf(saved.draft, id).map((b) => b.id);
      expect.equal([order[0], order[2]], [first, last], `on ${id} the new path is saved before '${names[1] ?? ''}': ${JSON.stringify(order)}`);
      expect.ok(await item(page, `path-${order[1] ?? ''}`).isVisible(), 'the page now lists the new path too');
      await closeMenu(page);
    }
  },

  'workflows.canvas.paths.ac3': async ({ h, expect }) => {
    const made = await threePaths(h, expect);
    const page = await openCanvas(h, made.id);
    await openPaths(page);
    await openPath(page, 'none');
    expect.equal(await disabledItems(page, ['path-up', 'path-down', 'delete-path']), { 'path-up': true, 'path-down': true, 'delete-path': true }, "'None of the above' never moves and cannot be deleted");
    await choose(page, 'back');
    await openPath(page, 'quote');
    expect.equal(await disabledItems(page, ['path-up', 'path-down']), { 'path-up': false, 'path-down': true }, "'Asked for a quote', just above it, cannot move past it but can move up");
  },

  'workflows.canvas.paths.ac4': async ({ h, expect }) => {
    const made = await threePaths(h, expect);
    const page = await openCanvas(h, made.id);
    const before = await logged(h, made.id);
    await openPaths(page);
    await openPath(page, 'quote');
    await choose(page, 'rename-path');
    await saveText(page, 'rename-path-dialog', 'Wants a quote');
    await savedWhen(h, expect, made.id, (d) => pathsOf(d).find((b) => b.id === 'quote')?.name === 'Wants a quote', "the path renamed 'Wants a quote'");
    const renamed = await oneEntry(h, expect, made.id, before, 'the rename');
    await openPaths(page);
    await openPath(page, 'quote');
    await choose(page, 'path-up');
    const saved = await savedWhen(h, expect, made.id, (d) => pathsOf(d)[0]?.id === 'quote', 'the path moved up');
    expect.equal(pathsOf(saved.draft).map((b) => b.name), ['Wants a quote', 'Booked a call', 'None of the above'], 'the paths are saved in their new order');
    await oneEntry(h, expect, made.id, renamed, 'the move');
  },

  'workflows.canvas.paths.ac5': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.sms, 'copy');
    await toast(page, '1 step copied');
    await openPaths(page);
    await openPath(page, 'none');
    await choose(page, 'path-add-step');
    await pickStep(page, 'wait', 'wait');
    const first = await savedWhen(h, expect, made.id, (d) => !([S.email, null] as (string | null)[]).includes(nextOnPath(d, 'none')), "a step first on 'None of the above'");
    const waitId = nextOnPath(first.draft, 'none') ?? '';
    expect.equal({ kind: stepOf(first.draft, waitId)?.kind, next: nextOf(first.draft, waitId) }, { kind: 'wait', next: S.email }, 'the wait is first on the path, leading to the email step');
    await openPaths(page);
    await openPath(page, 'booked');
    await choose(page, 'path-paste');
    const second = await savedWhen(h, expect, made.id, (d) => !([S.tag, null] as (string | null)[]).includes(nextOnPath(d, 'booked')), "a step first on 'Booked a call'");
    const copyId = nextOnPath(second.draft, 'booked') ?? '';
    expect.equal({ name: stepOf(second.draft, copyId)?.name, next: nextOf(second.draft, copyId) }, { name: 'Thank you text', next: S.tag }, "a copy of 'Thank you text' is first on the path, leading to the tag step");
    expect.ok(copyId !== S.sms, `the copy has a new id (${copyId})`);
  },

  'workflows.canvas.paths.ac6': async ({ h, expect }) => {
    const split = {
      id: 'split-1',
      kind: 'split',
      name: 'Offer groups',
      branches: [
        { id: 'a', name: 'Group A', percent: 0, next: S.tag },
        { id: 'b', name: 'Group B', percent: 100, next: null },
      ],
    } as unknown as Step;
    const made = await draft(h, expect, NAME, chain([newLead()], [thankYou(), split, tagStep(S.tag, 'group-a', { next: null })]));
    const page = await openCanvas(h, made.id);
    await openPaths(page, 'split-1');
    await openPath(page, 'a');
    await choose(page, 'delete-path');
    await page.getByTestId('workflow-confirm-go').click({ timeout: 10_000 });
    const saved = await savedWhen(h, expect, made.id, (d) => pathsOf(d, 'split-1').length === 1, "'Group A' deleted");
    expect.equal(pathsOf(saved.draft, 'split-1').map((b) => b.name), ['Group B'], "'Group B' is left");
    expect.ok(!ids(saved.draft).includes(S.tag), 'the tag step only it reached goes with it');
    await openPaths(page, 'split-1');
    await openPath(page, 'b');
    expect.ok(await isDisabled(item(page, 'delete-path')), "'Delete path' is disabled for 'Group B', the last path left");
  },

  'workflows.canvas.paths.ac7': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    const page = await openCanvas(h, made.id);
    await onStep(page, S.ifElse, 'copy-branch');
    await toast(page, '3 steps copied');
    const before = await logged(h, made.id);
    await onCanvas(page, 'paste');
    const saved = await savedWhen(h, expect, made.id, (d) => nextOf(d, S.tag) !== null, 'the branch pasted after the tag step');
    const copyId = nextOf(saved.draft, S.tag) ?? '';
    const copy = stepOf(saved.draft, copyId);
    expect.ok(copyId !== S.ifElse, `the copy has a new id (${copyId})`);
    expect.equal({ kind: copy?.kind, name: copy?.name }, { kind: 'if-else', name: 'Booked a call?' }, "the copy is of 'Booked a call?', saved at the end of the main line");
    const booked = nextOnPath(saved.draft, 'booked', copyId) ?? '';
    const none = nextOnPath(saved.draft, 'none', copyId) ?? '';
    expect.ok(booked !== S.tag && none !== S.email, `each copied path leads to a copied step, not the original (${booked}, ${none})`);
    expect.equal(stepOf(saved.draft, booked)?.['tags'], ['booked'], "the copy's 'Booked a call' path leads to the copied tag step");
    expect.equal(stepOf(saved.draft, none)?.['subject'], 'Still interested?', "the copy's 'None of the above' path leads to the copied email step");
    await oneEntry(h, expect, made.id, before, 'the paste');
  },

  'workflows.canvas.paths.ac2': async ({ h, expect }) => {
    const made = await branchingDraft(h, expect);
    await withRole(h, USER, VIEW_ONLY, async () => {
      const page = await openCanvas(h, made.id);
      await onStep(page, S.sms, 'copy');
      await toast(page, '1 step copied');
      await openPaths(page);
      expect.ok(await isDisabled(item(page, 'add-path')), "'Add branch' is disabled");
      await openPath(page, 'booked');
      const states = await disabledItems(page, ['rename-path', 'path-up', 'path-down', 'path-add-step', 'path-paste', 'delete-path']);
      expect.equal(Object.entries(states).filter(([, off]) => !off).map(([name]) => name), [], "on the path's page renaming, moving, adding a step, pasting and deleting are all disabled");
    });
  },

  'workflows.canvas.paths.ac8': async ({ h, expect }) => {
    const split = {
      id: 'split-1',
      kind: 'split',
      name: 'Half and half',
      branches: [
        { id: 'a', name: 'Group A', percent: 50, next: S.tag },
        { id: 'b', name: 'Group B', percent: 50, next: null },
      ],
    } as unknown as Step;
    const made = await draft(h, expect, NAME, chain([newLead()], [thankYou(), split, tagStep(S.tag, 'group-a', { next: null })]));
    const page = await openCanvas(h, made.id);
    await openPaths(page, 'split-1');
    await openPath(page, 'a');
    await choose(page, 'delete-path');
    await page.getByTestId('workflow-confirm-go').click({ timeout: 10_000 });
    const saved = await savedWhen(h, expect, made.id, (d) => pathsOf(d, 'split-1').length === 1, "'Group A' deleted").catch(async (error: unknown) => {
      throw new Error(`${String(error)}; the split on the canvas reads: ${(await stepNode(page, 'split-1').innerText()).replace(/\s+/g, ' ')}`);
    });
    expect.equal(pathsOf(saved.draft, 'split-1').map((b) => b.name), ['Group B'], "'Group B' is left");
    expect.ok(!ids(saved.draft).includes(S.tag), 'the tag step only it reached goes with it');
    expect.ok(!(await stepNode(page, 'split-1').innerText()).includes('Not saved yet'), 'the split is not left waiting unsaved');
  },
} satisfies Bindings;
