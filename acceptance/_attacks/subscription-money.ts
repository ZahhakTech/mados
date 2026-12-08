// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, OWNER, usd } from '../_support/money.ts';
import { P, monthly, passPeriodEnd, paymentAccount, product, readSubscription, savedCard, subscription, tokenOf, twoReady, visitor } from '../_support/payments.ts';
import { cast, done, ident, poll, rest } from '../_support/steps.ts';

async function settled(h: Harness): Promise<void> {
  for (let i = 0; i < 3; i++) await h.engine?.settle();
}

interface Charged {
  id: string;
  status: string;
  amount: number;
  refunded: number;
}

async function paymentsOf(h: Harness, subscriptionIds: readonly string[]): Promise<Charged[]> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string; amount: string; refunded: string }>(
    'SELECT id, status, amount_micros::text AS amount, refunded_micros::text AS refunded FROM payments.payments WHERE subscription_id = ANY ($1::uuid[]) ORDER BY created_at, id',
    [subscriptionIds],
  );
  return rows.map((r) => ({ id: r.id, status: r.status, amount: Number(r.amount), refunded: Number(r.refunded) }));
}

const kept = (list: readonly Charged[]) => list.filter((p) => p.status === 'succeeded').reduce((sum, p) => sum + p.amount - p.refunded, 0);

async function vatOn(h: Harness, expect: Expect, productIds: string[]): Promise<void> {
  await done(expect, rest(h, ACME_ADMIN), P.TaxCreate, { label: 'VAT', rateBps: 2000, productIds }, 'a 20% VAT on the product');
}

const hundred = (h: Harness, expect: Expect, name: string) => product(h, expect, { name: `${name} ${randomUUID().slice(0, 6)}`, oneTime: null, monthly: usd(100) });

const checks: AttackChecks = {
  async 'a renewal the provider has not answered when a move finishes is the period charged once'({ h, expect }) {
    const [, second] = await twoReady(h, expect);
    const { subscription: sub, contactId } = await subscription(h, expect);
    const before = await paymentsOf(h, [sub.id]);
    const price = before[0]?.amount ?? 0;
    const moved = await done(expect, rest(h, ACME_ADMIN), P.SubscriptionMove, { id: sub.id, toPaymentAccountId: second.id }, 'moving it to the second account');
    const fake = h.fakes.payments;
    const original = fake.charge;
    let armed = true;
    fake.charge = async (c) => {
      if (armed && c.customer === contactId) {
        armed = false;
        fake.behaveNext('timeout-until-settled');
      }
      return original.call(fake, c);
    };
    try {
      await passPeriodEnd(h, expect, sub.id);
      const state = async () => (await h.pools.admin.query<{ retrying: boolean; status: string; current_period_end: Date }>('SELECT retrying, status, current_period_end FROM payments.subscriptions WHERE id = $1', [sub.id])).rows[0];
      await poll(async () => ((await state())?.retrying === true ? true : null), 'S\'s renewal taken at the provider with no answer yet', 15_000).catch(async (error: unknown) => {
        throw new Error(`${(error as Error).message}: S is ${JSON.stringify(await state())}, its payments ${JSON.stringify(await paymentsOf(h, [sub.id]))}, armed ${armed}`);
      });
    } finally {
      fake.charge = original;
    }
    const token = decodeURIComponent(tokenOf(moved.cardUrl));
    const confirmed = await visitor(h).call('payments.card-links.confirm', { token, card: P.FAKE_CARD }, { operationId: randomUUID() });
    expect.ok(confirmed.ok, `Ada saves her card on the move's link: ${JSON.stringify(confirmed)}`);
    await settled(h);
    await h.clock.advance(60_000);
    await settled(h);
    h.fakes.payments.settleUnknown();
    await settled(h);
    await h.clock.advance(60_000);
    await settled(h);
    const next = await poll(async () => {
      await settled(h);
      return (await readSubscription(h, expect, sub.id)).movedToId;
    }, 'the move finished once the card was saved and the try answered', 15_000);
    const after = (await paymentsOf(h, [sub.id, next])).filter((p) => !before.some((b) => b.id === p.id));
    return { price, kept: kept(after), payments: after };
  },

  async 'a checkout subscription with a tax rate renews with the tax'({ h, expect }) {
    await paymentAccount(h, expect);
    const p = await hundred(h, expect, 'Taxed monthly');
    await vatOn(h, expect, [p.id]);
    const v = visitor(h);
    const co = await done(expect, v, P.CheckoutCreate, { items: [{ priceId: monthly(p).id, quantity: 1 }], customer: { email: ident(h, `taxed-${randomUUID().slice(0, 6)}@example.com`) } }, 'starting a checkout');
    const paid = await done(expect, v, P.CheckoutComplete, { id: co.id, card: P.FAKE_CARD }, 'paying the checkout');
    const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.subscriptions WHERE checkout_id = $1', [co.id]);
    const subId = rows[0]?.id;
    if (subId === undefined) throw new Error(`the checkout started no subscription: ${JSON.stringify(paid).slice(0, 300)}`);
    await passPeriodEnd(h, expect, subId);
    const renewed = await poll(async () => {
      await settled(h);
      const list = (await paymentsOf(h, [subId])).filter((x) => x.status === 'succeeded');
      return list.length > 0 ? list : null;
    }, 'the renewal', 15_000);
    return { checkout: paid.payment?.amount.amountMicros ?? null, renewal: renewed.at(-1)?.amount ?? null };
  },

  async 'a subscription staff start on a saved card charges the tax'({ h, expect }) {
    const p = await hundred(h, expect, 'Taxed by hand');
    await vatOn(h, expect, [p.id]);
    const ada = await cast(h, expect, 'Ada Lovelace');
    const card = await savedCard(h, expect, ada.id);
    const made = await done(expect, rest(h, OWNER), P.SubscriptionCreate, { contactId: ada.id, priceId: monthly(p).id, paymentMethodId: card.id }, 'starting the subscription');
    const first = made.payment?.amount.amountMicros ?? (await paymentsOf(h, [made.subscription.id])).find((x) => x.status === 'succeeded')?.amount ?? null;
    await done(expect, rest(h, OWNER), P.SubscriptionCancel, { id: made.subscription.id, at: 'now' }, 'ending it');
    return { first };
  },

  async "a change to a dearer price prorates with the tax"({ h, expect }) {
    const cheap = await hundred(h, expect, 'Taxed plan');
    const dear = await product(h, expect, { name: `Taxed plan plus ${randomUUID().slice(0, 6)}`, oneTime: null, monthly: usd(200) });
    await vatOn(h, expect, [cheap.id, dear.id]);
    const ada = await cast(h, expect, 'Ada Lovelace');
    const card = await savedCard(h, expect, ada.id);
    const made = await done(expect, rest(h, OWNER), P.SubscriptionCreate, { contactId: ada.id, priceId: monthly(cheap).id, paymentMethodId: card.id }, 'starting the subscription');
    await h.clock.advance(5 * 86_400_000);
    const changed = await done(expect, rest(h, ACME_USER), P.SubscriptionUpdate, { id: made.subscription.id, priceId: monthly(dear).id }, 'moving Ada to the dearer price');
    await done(expect, rest(h, OWNER), P.SubscriptionCancel, { id: made.subscription.id, at: 'now' }, 'ending it');
    const proration = changed.proration;
    return { subtotal: proration?.subtotal.amountMicros ?? null, tax: proration?.tax.amountMicros ?? null, total: proration?.total.amountMicros ?? null };
  },
};

export default checks;
