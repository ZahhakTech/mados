// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import bound from '../sites/chat.spec.ts';

function parked(bindings: Bindings, key: string): AttackChecks[string] {
  return async ({ h, expect }) => {
    const run = bindings[key];
    if (!run) throw new Error(`the parked binding of ${key} is gone`);
    const at = key.lastIndexOf('.');
    h.currentStep = key;
    await run({ h, expect, feature: { id: key.slice(0, at) } as Feature, step: { id: key.slice(at + 1) } as Step });
  };
}

const all: Bindings = bound;

const checks: AttackChecks = {
  "the editor's preview takes no message it then drops": parked(all, 'sites.chat-widget.design.ac9'),
  "the editor's test page takes a visitor's message into Conversations": parked(all, 'sites.chat-widget.design.ac10'),
  "the editor's preview draws the contact form step": parked(all, 'sites.chat-widget.design.ac11'),
};

export default checks;
