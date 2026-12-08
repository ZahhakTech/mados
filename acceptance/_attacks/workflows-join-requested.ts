// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { member, openPortal, settle } from '../_support/memberships.ts';

const checks: AttackChecks = {
  async 'the portal kit'({ h, expect }) {
    return {
      settle: () => settle(h),
      openPortal: async () => {
        await openPortal(h, expect);
      },
      member: async (name: string) => {
        const m = await member(h, expect, name, { open: false });
        return { contactId: m.contact.id, d: m.d };
      },
    };
  },
};

export default checks;
