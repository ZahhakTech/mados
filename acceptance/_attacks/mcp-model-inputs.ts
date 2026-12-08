// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import bound from '../platform/mcp-model-inputs.spec.ts';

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
  "an assistant's export of Companies by a bare number on money is refused before a person is asked": parked(bound, 'platform.mcp.model-inputs.ac4'),
};

export default checks;
