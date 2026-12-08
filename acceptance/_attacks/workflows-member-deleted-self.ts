// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import { ADMIN, PASSWORD, mailsTo, member, openPortal, portalOf, settle, visitor } from '../_support/memberships.ts';

const checks: AttackChecks = {
  async 'the portal kit'({ h, expect }) {
    return {
      admin: ADMIN,
      password: PASSWORD,
      settle: () => settle(h),
      openPortal: async () => {
        await openPortal(h, expect);
      },
      member: async (name: string) => {
        const m = await member(h, expect, name, { open: false });
        return { contactId: m.contact.id, email: m.contact.email ?? '', d: m.d };
      },
      portalSlug: async () => (await portalOf(h, expect)).slug,
      visitor: () => visitor(h),
      deletionCode: (email: string, mark: number) => {
        const mail = [...mailsTo(h, email, mark)].reverse().find((m) => `${m.subject ?? ''}`.toLowerCase().includes('delete'));
        return `${mail?.text ?? ''}`.split(/\s+/).filter((w) => /^[A-Za-z0-9_-]{20,}$/.test(w)).at(-1) ?? '';
      },
    };
  },
};

export default checks;
