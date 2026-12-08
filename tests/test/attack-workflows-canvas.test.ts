// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('workflows-canvas.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('parked canvas steps', () => {
  it("regression: a viewer finds every changing item on the canvas and note menus disabled (workflows.canvas.menu.ac2)", async () => {
    await check("a viewer finds the canvas's and a note's changing items disabled");
  }, T);
  it("regression: a viewer finds every changing item on a step's menu disabled (workflows.canvas.step-menu.ac2)", async () => {
    await check("a viewer finds a step's changing items disabled");
  }, T);
  it("regression: a viewer finds 'Add branch' and every change on a path's page disabled (workflows.canvas.paths.ac2)", async () => {
    await check('a viewer finds the paths page changing nothing');
  }, T);
  it('regression: a viewer finds the changing items for two selected steps disabled (workflows.canvas.selection.ac2)', async () => {
    await check('a viewer finds the selection menu changing nothing');
  }, T);
  it("regression: a viewer finds 'Paste after' disabled with steps on the clipboard (workflows.canvas.clipboard.ac2)", async () => {
    await check('a viewer cannot paste');
  }, T);
  it("regression: 'Ctrl+C' right after Shift-clicking a step copies it (workflows.canvas.selection.ac8)", async () => {
    await check('the keys act right after a Shift-click');
  }, T);
  it('regression: a second undo in a row takes back the change before, so the canvas walks back step by step (workflows.canvas.undo.ac6)', async () => {
    await check('a second undo takes back the change before');
  }, T);
  it("regression: deleting one of a 50/50 split's two paths saves, the other taking 100% (workflows.canvas.paths.ac8)", async () => {
    await check("deleting one of a split's two paths is saved");
  }, T);
});
