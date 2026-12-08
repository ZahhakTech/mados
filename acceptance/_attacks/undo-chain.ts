// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import chainBound from '../platform/undo-chain.spec.ts';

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
  'a wait and then a note on it are undone newest first, leaving the workflow as it began': parked(chainBound, 'platform.activity-log.undo-chain.ac1'),
  "after the note's undo, its redo and the redo's undo, the wait is undone too": parked(chainBound, 'platform.activity-log.undo-chain.ac5'),
  'three saves of a draft are undone newest first, leaving it with no steps': parked(chainBound, 'platform.activity-log.undo-chain.ac6'),
  'two changes to a Contact are undone newest first, leaving it as before': parked(chainBound, 'platform.activity-log.undo-chain.ac7'),
  'two changes to a tag are undone newest first, leaving it as before': parked(chainBound, 'platform.activity-log.undo-chain.ac8'),
};

export default checks;
