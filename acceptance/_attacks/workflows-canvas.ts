// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import clipboardBound from '../workflows/canvas-clipboard.spec.ts';
import menuBound from '../workflows/canvas-menu.spec.ts';
import pathsBound from '../workflows/canvas-paths.spec.ts';
import selectionBound from '../workflows/canvas-selection.spec.ts';
import stepMenuBound from '../workflows/canvas-step-menu.spec.ts';
import undoBound from '../workflows/canvas-undo.spec.ts';

function parked(bindings: Bindings, key: string): AttackChecks[string] {
  return async ({ h, expect }) => {
    const run = bindings[key];
    if (!run) throw new Error(`the parked binding of ${key} is gone`);
    const at = key.lastIndexOf('.');
    h.currentStep = key;
    await run({ h, expect, feature: { id: key.slice(0, at) } as Feature, step: { id: key.slice(at + 1) } as Step });
  };
}

const checks: AttackChecks = {
  "a viewer finds the canvas's and a note's changing items disabled": parked(menuBound, 'workflows.canvas.menu.ac2'),
  "a viewer finds a step's changing items disabled": parked(stepMenuBound, 'workflows.canvas.step-menu.ac2'),
  'a viewer finds the paths page changing nothing': parked(pathsBound, 'workflows.canvas.paths.ac2'),
  'a viewer finds the selection menu changing nothing': parked(selectionBound, 'workflows.canvas.selection.ac2'),
  'a viewer cannot paste': parked(clipboardBound, 'workflows.canvas.clipboard.ac2'),
  'the keys act right after a Shift-click': parked(selectionBound, 'workflows.canvas.selection.ac8'),
  'a second undo takes back the change before': parked(undoBound, 'workflows.canvas.undo.ac6'),
  "deleting one of a split's two paths is saved": parked(pathsBound, 'workflows.canvas.paths.ac8'),
};

export default checks;
