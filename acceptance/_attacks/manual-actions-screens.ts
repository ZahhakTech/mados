// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { manualActionsScreens as S } from '../conversations/manual-actions-screens.ts';

const run =
  (check: (h: Harness, expect: Expect) => Promise<void>): AttackChecks[string] =>
  async ({ h, expect }) => {
    h.currentStep = `manual-actions-screens.${check.name}`;
    await check(h, expect);
  };

const checks: AttackChecks = {
  'with nothing queued Manual Actions says Good work, nothing to do': run(S.emptyQueue),
  'the canvas adds Manual call and Manual text steps that save and publish': run(S.builderSteps),
  'an Enrollment queues the call and the text and goes on': run(S.enrollmentQueues),
  'the list names, filters, completes, skips and undoes': run(S.listAndFilters),
  "Let's start goes through the pending ones in order": run(S.runner),
  'only those who see the Contact see and complete its actions': run(S.whoMay),
};

export default checks;
