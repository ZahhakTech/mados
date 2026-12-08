// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { pro, subscribe } from '../_support/account.ts';

export default {
  async 'assign and pay for the Pro plan'({ h, expect, given }) {
    const plan = await pro(h, expect);
    for (const name of Object.values(given ?? {})) await subscribe(h, expect, name, plan.id);
  },
} satisfies AttackChecks;
