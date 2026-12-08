// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import { developerApp, install } from '../_support/platform.ts';

const checks: AttackChecks = {
  async 'an installed App'({ h, expect }): Promise<Driver> {
    const dev = await developerApp(h, expect, `Once app ${Date.now()}`, ['workflows.view', 'workflows.edit', 'contacts.view']);
    return (await install(h, expect, h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest'), dev.developerApp.id)).driver;
  },
};

export default checks;
