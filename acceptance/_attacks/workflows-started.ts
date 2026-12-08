// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { member, openPortal, portalOf, settle } from '../_support/memberships.ts';

const checks: AttackChecks = {
  async 'the portal kit'({ h, expect }) {
    return {
      settle: () => settle(h),
      openPortal: async () => {
        await openPortal(h, expect);
      },
      slug: async () => (await portalOf(h, expect)).slug,
      member: async (name: string, offers: readonly string[] = []) => {
        const m = await member(h, expect, name, { offers, open: false });
        return { contactId: m.contact.id, d: m.d, subject: m.subject };
      },
    };
  },
};

export default checks;
