// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { renewSession } from '../api/oidc.ts';
import { readSession, writeSession, type Session } from '../api/session.ts';
import { createToolClient } from '../api/tools.ts';

export function homeOf(session: Session | null) {
  if (session === null) return { to: '/sign-in' } as const;
  if (session.operator === true) return { to: '/operator' } as const;
  const first = session.subAccounts[0]?.id;
  return first === undefined ? ({ to: '/agency' } as const) : ({ to: '/s/$subAccountId/$module', params: { subAccountId: first, module: 'home' } } as const);
}

const BILLING_PLANS = '/agency/settings/billing?plans=1';
const BILLING = '/agency/settings/billing';

export async function landingOf(session: Session | null): Promise<ReturnType<typeof homeOf> | { href: string }> {
  const home = homeOf(session);
  if (session === null || session.operator === true) return home;
  const api = createToolClient({
    baseUrl: `${window.location.origin}/api`,
    session: readSession,
    subAccountId: null,
    renew: async () => {
      const now = readSession();
      if (!now) return null;
      const renewed = await renewSession(now);
      if (!renewed && readSession()?.token === now.token) writeSession(null);
      return renewed;
    },
  });
  const billing = await api.call('billing.get', {}).catch(() => null);
  if (billing === null || !billing.enabled) return home;
  if (billing.mustStartPlan) return { href: BILLING_PLANS };
  if (billing.suspended) return { href: BILLING };
  if (billing.plan?.id === 'free' && billing.card === null && session.subAccounts.length === 1) {
    const businesses = await api.call('clients.list', { limit: 1 }).catch(() => null);
    if (businesses?.clients[0]?.operatingBusiness) return { to: '/agency' };
  }
  return home;
}
