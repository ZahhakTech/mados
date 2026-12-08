// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import notifications from '../platform/notifications.spec.ts';
import privacy from '../platform/privacy.spec.ts';

const steps: Bindings = { ...privacy, ...notifications };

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
  "Saving open tracking alone leaves click tracking following the Account": parked(steps, 'platform.privacy.retention.ac7'),
  "Saving one Notification default keeps the Account's others, still following it": parked(steps, 'platform.notification.preferences.ac6'),
};

export default checks;
