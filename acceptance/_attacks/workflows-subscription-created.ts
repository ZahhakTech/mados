// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { FakeEvent } from '../_support/money.ts';
import { deliver, usd } from '../_support/money.ts';
import * as Pay from '../_support/payments.ts';
import { ADMIN } from '../_support/steps.ts';

const checks: AttackChecks = {
  async 'the payments kit'({ h, expect }) {
    return {
      admin: ADMIN,
      card: Pay.P.FAKE_CARD,
      paymentAccount: async () => (await Pay.paymentAccount(h, expect)).id,
      secondAccount: async () => (await Pay.twoReady(h, expect))[1].id,
      product: async (name: string, monthly: number | null, oneTime = 49) => {
        const p = await Pay.product(h, expect, { name, oneTime: usd(oneTime), monthly: monthly === null ? null : usd(monthly) });
        return { monthly: monthly === null ? null : Pay.monthly(p).id, oneTime: Pay.oneTime(p).id };
      },
      savedCard: async (contactId: string) => (await Pay.savedCard(h, expect, contactId)).id,
      visitor: () => Pay.visitor(h),
      passPeriodEnd: (subscriptionId: string) => Pay.passPeriodEnd(h, expect, subscriptionId),
      succeeded: async (contactId: string, subscriptionId: string) => (await Pay.succeeded(h, expect, contactId, subscriptionId)).length,
      bankOf: (contactId: string) => Pay.bankOf(h, contactId),
      addCardOnPage: async (url: string, what: string) => {
        await Pay.addCardOnPage(h, expect, url, what);
      },
      deliver: async (paymentAccountId: string, event: FakeEvent) => (await deliver(h, paymentAccountId, event)).ok,
    };
  },
};

export default checks;
