// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { usd } from '../_support/money.ts';
import { P, oneTime, paymentAccount, product, visitor } from '../_support/payments.ts';
import { ADMIN, rest } from '../_support/steps.ts';

const code = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

const checks: AttackChecks = {
  async 'an upsell offered, agreed to and bought'({ h, expect }) {
    await paymentAccount(h, expect);
    const main = await product(h, expect, { name: `Main ${randomUUID().slice(0, 6)}`, oneTime: usd(10), monthly: null });
    const extra = await product(h, expect, { name: `Extra ${randomUUID().slice(0, 6)}`, oneTime: usd(25), monthly: null });
    const customer = { email: `buyer-${randomUUID()}@example.com` };
    const items = [{ priceId: oneTime(main).id }];
    const byVisitor = await visitor(h).call('payments.checkouts.create', { items, customer, upsell: [oneTime(extra).id] });
    const co = expect.done<{ id: string }>(await rest(h, ADMIN).call('payments.checkouts.create', { items, customer, upsell: [oneTime(extra).id] }), 'the seller offering the upsell');
    const page = expect.done<{ agreement: string | null }>(await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id }), 'the pay page');
    const before = h.fakes.payments.sent.length;
    expect.done(await visitor(h).call('payments.checkouts.complete', { id: co.id, card: P.FAKE_CARD }), 'paying');
    await visitor(h).call('payments.checkout-pages.get', { checkoutId: co.id });
    for (let i = 0; i < 3; i++) await h.engine?.settle();
    const hundred = await visitor(h).call('payments.upsells.accept', { checkoutId: co.id, priceId: oneTime(extra).id, quantity: 100 }, { operationId: randomUUID() });
    const one = await visitor(h).call('payments.upsells.accept', { checkoutId: co.id, priceId: oneTime(extra).id }, { operationId: randomUUID() });
    return {
      byVisitor: code(byVisitor),
      agreementShown: typeof page.agreement === 'string' && page.agreement.length > 0,
      hundred: code(hundred),
      one: one.ok ? 'ok' : `${one.error.code}: ${one.error.message}`,
      charges: h.fakes.payments.sent.slice(before).map((x) => x.amountMicros),
    };
  },
};

export default checks;
