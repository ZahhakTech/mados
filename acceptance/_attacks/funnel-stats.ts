// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Bindings, Feature, Step } from '../../tests/src/acceptance/types.ts';
import pages from '../reporting/site-analytics.spec.ts';
import bound from '../sites/funnel-stats.spec.ts';

function binding(bindings: Bindings, key: string): AttackChecks[string] {
  return async ({ h, expect }) => {
    const run = bindings[key];
    if (!run) throw new Error(`the binding of ${key} is gone`);
    const at = key.lastIndexOf('.');
    h.currentStep = key;
    await run({ h, expect, feature: { id: key.slice(0, at) } as Feature, step: { id: key.slice(at + 1) } as Step });
  };
}

const checks: AttackChecks = {
  "a Role that sees only its own Contacts reads a funnel's figures whole": binding(bound, 'sites.funnel.stats.ac20'),
  "a Role that sees only its own Contacts reads a page's views and unique visitors whole": binding(pages, 'reporting.site-analytics.ac8'),
};

export default checks;
