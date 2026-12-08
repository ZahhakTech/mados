// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { CARD, code, connect, deliver, ok, payAccount, rest, said, usd, visitor, type Invoice, type PaymentAccount, type Product } from './attack-payments.ts';
import { bootLifecycle, everyMonth, person, plan, saveCard, type Card, type Person, type Sub } from './attack-payments-lifecycle.ts';

let h: Harness;

interface Acme {
  account: PaymentAccount;
  who: Person;
  card: Card;
  product: Product;
  oneTimeId: string;
  monthlyId: string;
  variantId: string;
  taxId: string;
  shippingId: string;
  giftCode: string;
  linkToken: string;
  linkId: string;
}
interface Birch {
  account: PaymentAccount;
  who: Person;
  card: Card;
  monthlyId: string;
  oneTimeId: string;
  sub: Sub;
  draft: Invoice;
  scheduleId: string;
  linkId: string;
}
let acme: Acme;
let birch: Birch;

const inAcme = () => rest(h, undefined, 'Acme');
const inBirch = () => rest(h, undefined, 'Birch');
const clockDay = (offset: number) => new Date(h.clock.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  h = await bootLifecycle();
  const account = await payAccount(h, 'Acme');
  const who = await person(h, 'Valentina', 'Osei', 'Acme');
  const card = await saveCard(h, who.id, 'Acme');
  const made = ok<Product>(await inAcme().call('payments.products.create', { name: 'Merino throw', prices: [{ amount: usd(85) }, everyMonth(usd(12))] }), "adding Acme's product");
  const product = ok<Product & { variants: { id: string }[] }>(
    await inAcme().call('payments.products.update', {
      id: made.id,
      options: [{ option: 'Colour', values: ['Moss', 'Slate'] }],
      variants: [{ options: { Colour: 'Moss' }, stock: 4 }, { options: { Colour: 'Slate' }, stock: 4 }],
    }),
    "adding its variants",
  );
  if (product.variants.length !== 2) throw new Error(`Acme's product has ${product.variants.length} variants`);
  const tax = ok<{ id: string }>(await inAcme().call('payments.taxes.create', { label: 'Acme luxury tax', rateBps: 5000 }), "adding Acme's tax rate");
  ok(await inAcme().call('payments.coupons.create', { code: 'ACMEFREE', percentOffBps: 10_000, duration: 'forever' }), "adding Acme's coupon");
  const shipping = ok<{ id: string }>(await inAcme().call('payments.shipping.create', { label: 'Acme courier', kind: 'flat', amount: usd(1) }), "adding Acme's shipping rate");
  const gift = ok<{ code: string }>(await inAcme().call('payments.gift-cards.issue', { amount: usd(500) }), "issuing Acme's gift card");
  const oneTimeId = product.prices.find((p) => p.recurring === null)?.id ?? '';
  const monthlyId = product.prices.find((p) => p.recurring !== null)?.id ?? '';
  const link = ok<{ id: string; url: string }>(await inAcme().call('payments.links.create', { name: 'Merino throw', items: [{ priceId: oneTimeId, quantity: 1 }] }), "making Acme's payment link");
  acme = { account, who, card, product, oneTimeId, monthlyId, variantId: product.variants[0]?.id ?? '', taxId: tax.id, shippingId: shipping.id, giftCode: gift.code, linkToken: new URL(link.url).pathname.split('/').filter(Boolean).at(-1) ?? '', linkId: link.id };

  const birchAccount = await connect(h, { subAccount: 'Birch' });
  const birchWho = await person(h, 'Thelonius', 'Grieg', 'Birch');
  const birchCard = await saveCard(h, birchWho.id, 'Birch');
  const birchPlan = await plan(h, [{ amount: usd(40) }, everyMonth(usd(15))], 'Birch', 'Sauna membership');
  const birchMonthly = birchPlan.prices.find((p) => p.recurring !== null)?.id ?? '';
  const birchOneTime = birchPlan.prices.find((p) => p.recurring === null)?.id ?? '';
  const sub = ok<{ subscription: Sub }>(await inBirch().call('payments.subscriptions.create', { contactId: birchWho.id, priceId: birchMonthly, paymentMethodId: birchCard.id }), "starting Birch's subscription").subscription;
  const draft = ok<Invoice>(await inBirch().call('payments.invoices.create', { contactId: birchWho.id, lines: [{ description: 'Towel hire', unitAmount: usd(9), quantity: 1 }] }), "drafting Birch's invoice");
  const schedule = ok<{ id: string }>(
    await inBirch().call('payments.invoices.schedules.create', { contactId: birchWho.id, lines: [{ description: 'Locker rent', unitAmount: usd(14), quantity: 1 }], interval: 'month', startsOn: clockDay(20), timeZone: 'UTC' }),
    "scheduling Birch's invoice",
  );
  const birchLink = ok<{ id: string }>(await inBirch().call('payments.links.create', { name: 'Day pass', items: [{ priceId: birchOneTime, quantity: 1 }] }), "making Birch's payment link");
  birch = { account: birchAccount, who: birchWho, card: birchCard, monthlyId: birchMonthly, oneTimeId: birchOneTime, sub, draft, scheduleId: schedule.id, linkId: birchLink.id };
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

async function notRefused(calls: [string, () => Promise<Outcome>][]): Promise<string> {
  const leaks: string[] = [];
  for (const [what, call] of calls) {
    const out = await call();
    if (out.ok || !['not_found', 'invalid_input'].includes(code(out))) leaks.push(`${what}: ${said(out)}`);
  }
  return leaks.join(' || ');
}

describe("Birch's staff naming Acme's objects inside their own", () => {
  it("regression: Acme's price, variant, tax rate and Contact in an invoice, a draft's change, an estimate and a recurring invoice are refused", async () => {
    const before = h.fakes.payments.sent.length;
    expect(
      await notRefused([
        ["an invoice line with Acme's price", () => inBirch().call('payments.invoices.create', { contactId: birch.who.id, lines: [{ priceId: acme.oneTimeId, quantity: 1 }] })],
        ["an invoice line with Acme's tax rate", () => inBirch().call('payments.invoices.create', { contactId: birch.who.id, lines: [{ description: 'Sauna oil', unitAmount: usd(10), quantity: 1, taxRateId: acme.taxId }] })],
        ["an invoice line with Birch's price and Acme's variant", () => inBirch().call('payments.invoices.create', { contactId: birch.who.id, lines: [{ priceId: birch.oneTimeId, variantId: acme.variantId, quantity: 1 }] })],
        ["an invoice for Acme's Contact", () => inBirch().call('payments.invoices.create', { contactId: acme.who.id, lines: [{ description: 'Sauna oil', unitAmount: usd(10), quantity: 1 }] })],
        ["a draft changed to Acme's price", () => inBirch().call('payments.invoices.update', { id: birch.draft.id, lines: [{ priceId: acme.oneTimeId, quantity: 1 }] })],
        ["an estimate with Acme's price", () => inBirch().call('payments.estimates.create', { contactIds: [birch.who.id], lines: [{ priceId: acme.oneTimeId, quantity: 1 }], expiresOn: clockDay(30) })],
        ["an estimate for Acme's Contact too", () => inBirch().call('payments.estimates.create', { contactIds: [birch.who.id, acme.who.id], lines: [{ description: 'Cedar bench', unitAmount: usd(300), quantity: 1 }], expiresOn: clockDay(30) })],
        ["a recurring invoice with Acme's price", () => inBirch().call('payments.invoices.schedules.create', { contactId: birch.who.id, lines: [{ priceId: acme.oneTimeId, quantity: 1 }], interval: 'month', startsOn: clockDay(5), timeZone: 'UTC' })],
        ["a recurring invoice charged to Acme's card", () => inBirch().call('payments.invoices.schedules.create', { contactId: birch.who.id, lines: [{ description: 'Locker rent', unitAmount: usd(14), quantity: 1 }], interval: 'month', startsOn: clockDay(5), timeZone: 'UTC', paymentMethodId: acme.card.id })],
        ["Birch's schedule moved to Acme's card", () => inBirch().call('payments.invoices.schedules.update', { id: birch.scheduleId, paymentMethodId: acme.card.id })],
      ]),
    ).toBe('');
    expect(h.fakes.payments.sent.length - before).toBe(0);
  });

  it("regression: Acme's card, price, coupon and Payment account in a subscription, a card charge, an invoice's payment and a card link are refused, and Acme's card is charged nothing", async () => {
    const acmeCharged = h.fakes.payments.sent.filter((c) => c.customer === acme.who.id).length;
    const before = h.fakes.payments.sent.length;
    expect(
      await notRefused([
        ["a subscription on Acme's price", () => inBirch().call('payments.subscriptions.create', { contactId: birch.who.id, priceId: acme.monthlyId, paymentMethodId: birch.card.id })],
        ["a subscription charged to Acme's card", () => inBirch().call('payments.subscriptions.create', { contactId: birch.who.id, priceId: birch.monthlyId, paymentMethodId: acme.card.id })],
        ["a subscription for Acme's Contact", () => inBirch().call('payments.subscriptions.create', { contactId: acme.who.id, priceId: birch.monthlyId, paymentMethodId: birch.card.id })],
        ["a subscription with Acme's coupon", () => inBirch().call('payments.subscriptions.create', { contactId: birch.who.id, priceId: birch.monthlyId, paymentMethodId: birch.card.id, couponCode: 'ACMEFREE' })],
        ["Birch's subscription changed to Acme's price", () => inBirch().call('payments.subscriptions.update', { id: birch.sub.id, priceId: acme.monthlyId })],
        ["Birch's subscription switched to Acme's price at the period's end", () => inBirch().call('payments.subscriptions.update', { id: birch.sub.id, priceId: acme.monthlyId, at: 'period-end' })],
        ["Birch's subscription given Acme's coupon", () => inBirch().call('payments.subscriptions.update', { id: birch.sub.id, couponCode: 'ACMEFREE' })],
        ["Birch's subscription moved to Acme's Payment account", () => inBirch().call('payments.subscriptions.move', { id: birch.sub.id, toPaymentAccountId: acme.account.id })],
        ["a charge of Acme's card", () => inBirch().call('payments.cards.charge', { paymentMethodId: acme.card.id, amount: usd(20), description: 'Day pass' })],
        ["a charge of Acme's Contact", () => inBirch().call('payments.cards.charge', { contactId: acme.who.id, amount: usd(20), description: 'Day pass' })],
        ["Birch's Contact charged on Acme's card", () => inBirch().call('payments.cards.charge', { contactId: birch.who.id, paymentMethodId: acme.card.id, amount: usd(20), description: 'Day pass' })],
        ["Birch's invoice paid with Acme's card", () => inBirch().call('payments.invoices.pay', { id: birch.draft.id, paymentMethodId: acme.card.id })],
        ["a card link for Acme's Contact", () => inBirch().call('payments.card-links.create', { contactId: acme.who.id })],
        ["a card link on Acme's Payment account", () => inBirch().call('payments.card-links.create', { contactId: birch.who.id, paymentAccountId: acme.account.id })],
        ["a card saved for Acme's Contact", () => inBirch().call('payments.cards.save', { contactId: acme.who.id, card: CARD, agreement: 'I agree to future charges.' })],
        ["Acme's Payment account made Birch's default", () => inBirch().call('payments.accounts.set-default', { id: acme.account.id })],
        ["Acme's Payment account disconnected from Birch", () => inBirch().call('payments.accounts.disconnect', { id: acme.account.id })],
      ]),
    ).toBe('');
    expect({ acmeCard: h.fakes.payments.sent.filter((c) => c.customer === acme.who.id).length - acmeCharged, any: h.fakes.payments.sent.length - before }).toEqual({ acmeCard: 0, any: 0 });
    const birchSub = ok<{ subscriptions: Sub[] }>(await inBirch().call('payments.subscriptions.list', { limit: 200 }), "listing Birch's subscriptions").subscriptions.find((s) => s.id === birch.sub.id);
    expect(birchSub && { priceId: birchSub.priceId, couponCode: birchSub.couponCode, scheduledChange: birchSub.scheduledChange, paymentAccountId: birchSub.paymentAccountId }).toEqual({ priceId: birch.monthlyId, couponCode: null, scheduledChange: null, paymentAccountId: birch.account.id });
    const acmeAccount = ok<{ accounts: PaymentAccount[] }>(await inAcme().call('payments.accounts.list', {}), "listing Acme's accounts").accounts.find((a) => a.id === acme.account.id);
    expect(acmeAccount?.status).toBe(acme.account.status);
  });

  it("regression: Acme's price in a payment link, Acme's product in a copy, Acme's variant's stock, gift card and Contact are refused", async () => {
    const stockBefore = ok<Product & { variants: { id: string; stock: number | null }[] }>(await inAcme().call('payments.products.get', { id: acme.product.id }), "reading Acme's product").variants.map((v) => v.stock);
    expect(
      await notRefused([
        ["a payment link with Acme's price", () => inBirch().call('payments.links.create', { name: 'Throw', items: [{ priceId: acme.oneTimeId, quantity: 1 }] })],
        ["a payment link on Acme's Payment account", () => inBirch().call('payments.links.create', { name: 'Day pass', items: [{ priceId: birch.oneTimeId, quantity: 1 }], paymentAccountId: acme.account.id })],
        ["Birch's link changed to Acme's price", () => inBirch().call('payments.links.update', { id: birch.linkId, items: [{ priceId: acme.oneTimeId, quantity: 1 }] })],
        ["a copy into Acme's product", () => inBirch().call('payments.products.copy', { definition: { name: 'Sauna hat', prices: [{ amount: usd(1) }] }, into: acme.product.id })],
        ["a copy of Acme's product by its id", () => inBirch().call('payments.products.copy', { id: acme.product.id })],
        ["Acme's variant's stock adjusted", () => inBirch().call('payments.inventory.adjust', { variantId: acme.variantId, change: 3 })],
        ["Acme's gift card redeemed in Birch", () => inBirch().call('payments.gift-cards.redeem', { code: acme.giftCode, amount: usd(100) })],
        ["a gift card issued to Acme's Contact", () => inBirch().call('payments.gift-cards.issue', { amount: usd(10), contactId: acme.who.id })],
      ]),
    ).toBe('');
    const after = ok<Product & { variants: { id: string; stock: number | null }[] }>(await inAcme().call('payments.products.get', { id: acme.product.id }), "reading Acme's product again");
    expect({ stock: after.variants.map((v) => v.stock), name: after.name }).toEqual({ stock: stockBefore, name: 'Merino throw' });
    const gifts = ok<{ giftCards: { last4: string; balance: { amountMicros: number } }[] }>(await inAcme().call('payments.gift-cards.list', { limit: 200 }), "listing Acme's gift cards").giftCards.find((g) => g.last4 === acme.giftCode.slice(-4));
    expect(gifts?.balance.amountMicros).toBe(500_000_000);
  });

  it("regression: a coupon or a tax rate for a product that is not this Sub-account's (Acme's, named in Birch) is refused", async () => {
    expect(
      await notRefused([
        ["a coupon for Acme's product", () => inBirch().call('payments.coupons.create', { code: 'THROWS10', percentOffBps: 1000, productIds: [acme.product.id] })],
        ["a tax rate for Acme's product", () => inBirch().call('payments.taxes.create', { label: 'Throw tax', rateBps: 100, productIds: [acme.product.id] })],
      ]),
    ).toBe('');
  });

  it("regression: lists filtered by Acme's Contact answer nothing in Birch", async () => {
    const lists: [string, string][] = [
      ['payments.invoices.list', 'invoices'],
      ['payments.subscriptions.list', 'subscriptions'],
      ['payments.transactions.list', 'transactions'],
      ['payments.invoices.schedules.list', 'schedules'],
      ['payments.gift-cards.list', 'giftCards'],
    ];
    const seen: Record<string, unknown> = {};
    for (const [tool, key] of lists) {
      const out = await inBirch().call(tool, { contactId: acme.who.id, limit: 200 });
      seen[tool] = out.ok ? (out.data as Record<string, unknown[]>)[key]?.length : code(out);
    }
    expect(Object.values(seen).every((n) => n === 0 || n === 'not_found'), JSON.stringify(seen)).toBe(true);
  });
});

describe("a visitor on Birch's pages naming Acme's objects", () => {
  const onBirch = () => visitor(h, 'Birch');

  it("regression: a Birch checkout takes no Acme price beside its own, no Acme coupon, shipping rate or gift card", async () => {
    const before = h.fakes.payments.sent.length;
    const customer = { email: 'ingeborg.asante@example.com' };
    expect(
      await notRefused([
        ["Acme's price beside Birch's", () => onBirch().call('payments.checkouts.create', { items: [{ priceId: birch.oneTimeId, quantity: 1 }, { priceId: acme.oneTimeId, quantity: 1 }], customer })],
        ["Birch's price with Acme's variant", () => onBirch().call('payments.checkouts.create', { items: [{ priceId: birch.oneTimeId, variantId: acme.variantId, quantity: 1 }], customer })],
      ]),
    ).toBe('');
    const withCoupon = await onBirch().call('payments.checkouts.create', { items: [{ priceId: birch.oneTimeId, quantity: 1 }], customer, couponCode: 'ACMEFREE' });
    const discount = withCoupon.ok ? (withCoupon.data as { discount: { amountMicros: number } }).discount.amountMicros : 0;
    expect({ discount }, said(withCoupon)).toEqual({ discount: 0 });
    const plain = ok<{ id: string; total: { amountMicros: number } }>(await onBirch().call('payments.checkouts.create', { items: [{ priceId: birch.oneTimeId, quantity: 1 }], customer }), 'a plain Birch checkout');
    expect(
      await notRefused([
        ["paid with Acme's gift card", () => onBirch().call('payments.checkouts.complete', { id: plain.id, giftCardCode: acme.giftCode })],
        ["shipped at Acme's rate", () => onBirch().call('payments.checkouts.complete', { id: plain.id, card: CARD, shippingRateId: acme.shippingId })],
      ]),
    ).toBe('');
    expect(h.fakes.payments.sent.length - before).toBe(0);
  });

  it("regression: a signed event for Birch's Payment account naming Acme's subscription or payment renews and settles nothing of Acme's", async () => {
    const acmeSub = ok<{ subscription: Sub }>(await inAcme().call('payments.subscriptions.create', { contactId: acme.who.id, priceId: acme.monthlyId, paymentMethodId: acme.card.id }), "starting Acme's subscription").subscription;
    await deliver(h, birch.account.id, { type: 'subscription.renewed', data: { subscriptionId: acmeSub.id } });
    await deliver(h, birch.account.id, { type: 'subscription.updated', data: { subscriptionId: acmeSub.id, status: 'cancelled' } });
    const now = ok<{ subscriptions: Sub[] }>(await inAcme().call('payments.subscriptions.list', { limit: 200 }), "listing Acme's subscriptions").subscriptions.find((s) => s.id === acmeSub.id);
    expect(now && { status: now.status, currentPeriodEnd: now.currentPeriodEnd }).toEqual({ status: 'active', currentPeriodEnd: acmeSub.currentPeriodEnd });
    await inAcme().call('payments.subscriptions.cancel', { id: acmeSub.id, at: 'now' });
  });
});
