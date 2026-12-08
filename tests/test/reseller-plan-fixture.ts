// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ok, rest } from './attack-account.ts';

export function paidPlan(h: Harness, businesses: Record<string, string>) {
  return attackCheck('business-reseller-billing.ts', 'assign and pay for the Pro plan', { h, expect: acceptanceExpect, given: businesses });
}

type PlanSubscription = {
  id: string;
  status: string;
  price: { currency: string; amountMicros: number };
  paymentAccountId: string;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
};

export async function subscriptionOf(h: Harness, name: string) {
  const subAccountId = h.world.subAccount(name).id;
  return ok<{ subscription: PlanSubscription | null }>(await rest(h).call('client-plans.seats.get', { subAccountId }), 'agency reads the client subscription').subscription;
}
