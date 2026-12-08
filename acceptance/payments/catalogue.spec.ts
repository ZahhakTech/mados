// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In, Out } from '../contracts/shared.ts';
import { ACME_ADMIN, ACME_USER, BIRCH_ADMIN, OWNER, usd, withoutRight } from '../_support/money.ts';
import {
  ACCOUNT_TOOLS, CHECKOUT_TOOLS, INVOICE_TOOLS, P, SEND_TOOLS, SUBSCRIPTION_TOOLS, addCardOnPage, attentionAbout, bankOf, buy, draft, loggedByAssistant, monthly, oneTime, passPeriodEnd, paymentAccount, product,
  readInvoice, readSubscription, savedCard, send, statusBecomes, subscription, succeeded, twoReady, visitor, withPaymentsRights,
} from '../_support/payments.ts';
import { MISSING, ada, bob, call, done, forbidden, loggedBy, mentions, poll, refused, rest, undoLast, ident } from '../_support/steps.ts';

import { SMS_TOOLS, modelCallsSince, textAgent, withAgent } from '../_support/live-agents.ts';

async function tshirt(h: Harness, expect: Expect) {
  const p = await product(h, expect, { name: 'T-shirt', oneTime: usd(20), monthly: null });
  const withSizes = await done(
    expect,
    rest(h, ACME_USER),
    P.ProductUpdate,
    { id: p.id, options: [{ option: 'Size', values: ['S', 'M', 'L'] }], variants: [{ options: { Size: 'S' }, stock: 5 }, { options: { Size: 'M' }, stock: 5 }, { options: { Size: 'L' }, stock: 1 }] },
    "adding sizes 'S', 'M' and 'L'",
  );
  const size = (s: string) => {
    const v = withSizes.variants.find((x) => x.options['Size'] === s);
    if (!v) throw new Error(`no variant ${s}`);
    return v;
  };
  return { product: withSizes, S: size('S'), M: size('M'), L: size('L') };
}

async function stockOf(h: Harness, expect: Expect, variantId: string): Promise<number> {
  const up = await done(expect, rest(h, OWNER), P.InventoryAdjust, { variantId, change: 1 }, 'reading the stock');
  await done(expect, rest(h, OWNER), P.InventoryAdjust, { variantId, change: -1 }, 'and putting it back');
  return (up.stock ?? 0) - 1;
}

async function couponNamed(h: Harness, expect: Expect, name: string, spec: Omit<In<typeof P.CouponCreate>, 'code'>, what: string): Promise<string> {
  const code = `${name}-${randomUUID().slice(0, 6).toUpperCase()}`;
  await done(expect, rest(h, ACME_USER), P.CouponCreate, { code, ...spec }, what);
  return code;
}

async function startWith(h: Harness, expect: Expect, contactId: string, couponCode: string | null, p?: Awaited<ReturnType<typeof product>>) {
  const card = await savedCard(h, expect, contactId);
  const bought = p ?? (await product(h, expect));
  const out = await call(rest(h, ACME_USER), P.SubscriptionCreate, { contactId, priceId: monthly(bought).id, paymentMethodId: card.id, ...(couponCode === null ? {} : { couponCode }) });
  return { out, product: bought };
}

async function nextRenewal(h: Harness, expect: Expect, contactId: string, subscriptionId: string, chargedOn = subscriptionId, what = 'the next renewal'): Promise<number> {
  const before = (await succeeded(h, expect, contactId, chargedOn)).length;
  await passPeriodEnd(h, expect, subscriptionId);
  const list = await poll(async () => {
    const now = await succeeded(h, expect, contactId, chargedOn);
    return now.length > before ? now : null;
  }, `${what}, once the harness clock passed its period end`, 10_000);
  return list.at(-1)?.amount.amountMicros ?? 0;
}

async function couponId(h: Harness, code: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM payments.coupons WHERE code = $1', [code]);
  const id = rows[0]?.id;
  if (!id) throw new Error(`no coupon ${code}`);
  return id;
}

const endNow = (h: Harness, id: string) => call(rest(h, OWNER), P.SubscriptionCancel, { id, at: 'now' });

const PARIS = { country: 'FR', city: 'Paris' } as const;

export const uses: BindingFile['uses'] = {
  'payments.coupon.manage.ac6': [...CHECKOUT_TOOLS, ...SMS_TOOLS, 'contacts.create', 'payments.payment-link.send'],
  'payments.product.create.ac1': [...ACCOUNT_TOOLS, 'payments.links.create'],
  'payments.product.create.ac4': [...SUBSCRIPTION_TOOLS, 'payments.subscriptions.pause'],
  'payments.product.create.ac5': [...CHECKOUT_TOOLS, 'payments.orders.list', 'contacts.create'],
  'payments.product.create.ac6': [...ACCOUNT_TOOLS, 'activity-log.undo', 'payments.links.create'],
  'payments.product.variant.ac2': CHECKOUT_TOOLS,
  'payments.tax.set.ac1': [...INVOICE_TOOLS],
  'payments.tax.set.ac2': [...INVOICE_TOOLS],
  'payments.tax.set.ac3': [...INVOICE_TOOLS],
  'payments.tax.set.ac5': [...SEND_TOOLS],
  'payments.coupon.manage.ac1': [...CHECKOUT_TOOLS, 'contacts.create'],
  'payments.coupon.manage.ac2': CHECKOUT_TOOLS,
  'payments.coupon.manage.ac5': [...CHECKOUT_TOOLS, 'contacts.create', 'payments.coupons.create', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.product.variant.ac5': ['activity-log.undo'],
  'payments.coupon.manage.ac7': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.coupon.manage.ac8': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.settings.update', 'payments.subscriptions.retry', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.coupon.manage.ac9': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.coupons.update', 'payments.subscriptions.cancel'],
  'payments.coupon.manage.ac10': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.subscriptions.cancel', 'payments.transactions.list', 'needs-attention.list'],
  'payments.coupon.manage.ac12': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.subscriptions.update', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.coupon.manage.ac13': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.subscriptions.update', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.coupon.manage.ac14': [...SUBSCRIPTION_TOOLS, 'payments.coupons.create', 'payments.subscriptions.update', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.coupon.manage.ac11': [...CHECKOUT_TOOLS, 'contacts.create', 'payments.coupons.create', 'payments.accounts.set-default', 'payments.subscriptions.move', 'payments.subscriptions.cancel', 'payments.transactions.list', 'conversations.send'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'payments.product.create.ac1': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const user = rest(h, ACME_USER);
    const p = await done(expect, user, P.ProductCreate, { name: 'Starter kit', prices: [{ amount: usd(49) }, { amount: usd(19), recurring: { interval: 'month', every: 1 } }] }, "adding 'Starter kit'");
    expect.equal(p.prices.map((x) => [x.amount.amountMicros, x.recurring?.interval ?? null]).sort(), [[19_000_000, 'month'], [49_000_000, null]], 'the product exists with both prices');
    await done(expect, user, P.LinkCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }] }, 'it sells at once, from the catalogue');
    await loggedBy(h, expect, p.id, ACME_USER, 'the addition');
  },
  'payments.product.create.ac2': async ({ h, expect }) => {
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.ProductCreate, { name: 'Nope', prices: [{ amount: usd(1) }] }), `adding a product over ${d.surface}`);
    });
  },
  'payments.product.create.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ACME_USER), P.ProductCreate, { name: 'Starter kit', prices: [{ amount: usd(-5) }] }), 'invalid_input', 'a negative price', 'prices.0.amount');
    mentions(expect, message, ['price'], 'the error names the price');
  },
  'payments.product.create.ac4': async ({ h, expect }) => {
    const { subscription: sub, product: p } = await subscription(h, expect);
    const old = monthly(p);
    try {
      const changed = await done(expect, rest(h, ACME_USER), P.ProductUpdate, { id: p.id, prices: [{ id: oneTime(p).id, amount: oneTime(p).amount }, { id: old.id, amount: usd(25), recurring: { interval: 'month', every: 1 } }] }, 'changing the monthly price');
      const fresh = monthly(changed);
      expect.ok(fresh.id !== old.id && fresh.amount.amountMicros === 25_000_000, 'a new price is used for new sales');
      expect.ok(changed.prices.some((x) => x.id === old.id && !x.active), 'the old price is kept, inactive');
      const read = await done(expect, rest(h, OWNER), P.SubscriptionPause, { id: sub.id, action: 'pause' }, 'reading the subscription');
      expect.equal(read.priceId, old.id, "Ada's subscription keeps the old price");
      await done(expect, rest(h, OWNER), P.SubscriptionPause, { id: sub.id, action: 'resume' }, 'resuming it');
    } finally {
      await done(expect, rest(h, OWNER), P.SubscriptionCancel, { id: sub.id, at: 'now' }, 'ending the subscription');
    }
  },
  'payments.product.create.ac5': async ({ h, expect }) => {
    await ada(h, expect);
    const p = await product(h, expect);
    const bought = await buy(h, expect, [{ priceId: oneTime(p).id }]);
    const order = bought.order;
    if (!order) throw new Error('the checkout made no order');
    const deleted = await done(expect, rest(h, ACME_USER), P.ProductDelete, { id: p.id }, "deleting 'Starter kit'");
    expect.ok(deleted.deletedAt !== null, 'it sits in the trash');
    refused(expect, await call(visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }] }), 'not_found', 'it leaves checkout');
    const kept = (await done(expect, rest(h, OWNER), P.OrderList, { ids: [order.id] }, "Ada's order")).orders[0];
    expect.equal(kept?.lines.map((l) => [l.priceId, l.unitAmount.amountMicros]), [[oneTime(p).id, 49_000_000]], "Ada's order keeps its line and price");
  },
  'payments.product.create.ac6': async ({ h, expect }) => {
    await paymentAccount(h, expect);
    const p = await product(h, expect, { who: ACME_USER });
    const user = rest(h, ACME_USER);
    await done(expect, user, P.ProductDelete, { id: p.id }, 'deleting it');
    await undoLast(h, expect, user, p.id, 'undoing the delete');
    const link = await done(expect, user, P.LinkCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }, { priceId: monthly(p).id, quantity: 1 }] }, 'it sells again');
    expect.equal(link.items.length, 2, 'it is back in the catalogue with its prices');
  },
  'payments.product.create.ac7': async ({ h, expect }) => {
    const p = await product(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, P.ProductUpdate, { id: p.id, name: 'Mine now' });
    const never = await call(birch, P.ProductUpdate, { id: MISSING, name: 'Mine now' });
    refused(expect, theirs, 'not_found', "the Admin of Birch fetches Acme's product by id");
    refused(expect, never, 'not_found', 'an id that never existed');
    expect.equal(theirs.ok ? null : theirs.status, never.ok ? null : never.status, 'exactly as for an id that never existed');
  },
  'payments.product.create.ac8': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const p = await done(expect, assistant.driver('mcp'), P.ProductCreate, { name: 'Starter kit', prices: [{ amount: usd(49) }] }, 'the assistant adds it');
    await loggedByAssistant(h, expect, p.id, assistant.grant.id, 'Sam', 'the addition');
  },
  'payments.product.variant.ac1': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    expect.equal(t.product.variants.map((v) => v.stock).sort(), [1, 5, 5], 'three variants with stock 5, 5 and 1');
    expect.equal(new Set(t.product.variants.map((v) => v.sku)).size, 3, 'each with its own SKU');
  },
  'payments.product.variant.ac2': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    await paymentAccount(h, expect);
    const before = h.fakes.payments.sent.length;
    const start = async (email: string) =>
      done(expect, visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(t.product).id, variantId: t.L.id, quantity: 1 }], customer: { email } }, `${email} starts a checkout`);
    const [a, b] = await Promise.all([start(ident(h, 'ada@example.com')), start(ident(h, 'bob@example.com'))]);
    const results = await Promise.all([a, b].map((c) => call(visitor(h), P.CheckoutComplete, { id: c.id, card: P.FAKE_CARD })));
    expect.equal(results.filter((r) => r.ok).length, 1, 'one order is paid');
    const lost = results.find((r) => !r.ok);
    if (lost) refused(expect, lost, 'invalid_input', 'the other checkout is told it is sold out', 'items');
    expect.equal(h.fakes.payments.sent.length - before, 1, 'before any charge: only one charge was taken');
    expect.equal(await stockOf(h, expect, t.L.id), 0, 'stock is 0');
  },
  'payments.product.variant.ac3': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    const message = refused(expect, await call(rest(h, ACME_USER), P.InventoryAdjust, { variantId: t.S.id, change: -6 }), 'invalid_input', 'taking 6 off', 'change');
    mentions(expect, message, ['zero'], 'the error says stock cannot go below zero');
    expect.equal(await stockOf(h, expect, t.S.id), 5, 'stock is unchanged');
  },
  'payments.product.variant.ac4': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.InventoryAdjust, { variantId: t.S.id, change: 1 }), `over ${d.surface}`);
    });
    expect.equal(await stockOf(h, expect, t.S.id), 5, 'stock is unchanged');
  },
  'payments.product.variant.ac5': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    const user = rest(h, ACME_USER);
    await done(expect, user, P.InventoryAdjust, { variantId: t.M.id, change: 10 }, "adding 10 to 'M'");
    await undoLast(h, expect, user, t.M.id, 'undoing it');
    expect.equal(await stockOf(h, expect, t.M.id), 5, "'M' is back to its old stock");
  },
  'payments.tax.set.ac1': async ({ h, expect }) => {
    const admin = rest(h, ACME_ADMIN);
    await done(expect, admin, P.SettingsUpdate, { pricesIncludeTax: false }, 'prices are tax-exclusive');
    const p = await product(h, expect);
    await done(expect, admin, P.TaxCreate, { label: 'Paris VAT', rateBps: 2000, region: PARIS, productIds: [p.id] }, 'a 20% rate for buyers in Paris');
    const a = await ada(h, expect, { city: 'Paris' });
    const inv = await draft(h, expect, a.id, { lines: [{ priceId: oneTime(p).id, quantity: 1 }], who: ACME_ADMIN });
    const line = inv.lines[0];
    expect.equal([line?.taxRateBps, line?.tax.amountMicros], [2000, 9_800_000], 'the line shows 20% tax on top of the price');
    expect.equal(inv.total.amountMicros, 58_800_000, 'and the total includes it');
  },
  'payments.tax.set.ac2': async ({ h, expect }) => {
    const admin = rest(h, ACME_ADMIN);
    const p = await product(h, expect);
    await done(expect, admin, P.TaxCreate, { label: 'Paris VAT', rateBps: 2000, region: PARIS, productIds: [p.id] }, 'a 20% rate');
    await done(expect, admin, P.SettingsUpdate, { pricesIncludeTax: true }, 'prices are tax-inclusive');
    try {
      const a = await ada(h, expect, { city: 'Paris' });
      const inv = await draft(h, expect, a.id, { lines: [{ priceId: oneTime(p).id, quantity: 1 }], who: ACME_ADMIN });
      expect.equal(inv.total.amountMicros, 49_000_000, 'the total equals the price');
      expect.equal(inv.tax.amountMicros, 8_170_000, 'and the tax inside it (49 x 20/120, to the cent) is shown');
    } finally {
      await done(expect, admin, P.SettingsUpdate, { pricesIncludeTax: false }, 'tax-exclusive again for later steps');
    }
  },
  'payments.tax.set.ac3': async ({ h, expect }) => {
    const p = await product(h, expect);
    const rate = await done(expect, rest(h, ACME_ADMIN), P.TaxCreate, { label: 'Standard', rateBps: 2000, productIds: [p.id] }, 'a 20% rate');
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.SettingsUpdate, { taxRates: [{ id: rate.id, rateBps: 2200 }] }), `over ${d.surface}`);
    });
    const a = await ada(h, expect);
    const inv = await draft(h, expect, a.id, { lines: [{ priceId: oneTime(p).id, quantity: 1 }], who: ACME_ADMIN });
    expect.equal(inv.lines[0]?.taxRateBps, 2000, 'the rate is unchanged');
  },
  'payments.tax.set.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ACME_ADMIN), P.TaxCreate, { label: 'Too much', rateBps: 12000 }), 'invalid_input', 'a rate of 120%', 'rateBps');
    mentions(expect, message, ['rate'], 'the error names the rate');
  },
  'payments.tax.set.ac5': async ({ h, expect }) => {
    const admin = rest(h, ACME_ADMIN);
    const p = await product(h, expect);
    const rate = await done(expect, admin, P.TaxCreate, { label: 'Paris VAT', rateBps: 2000, region: PARIS, productIds: [p.id] }, 'a 20% rate');
    const a = await ada(h, expect, { city: 'Paris' });
    const sent = await draft(h, expect, a.id, { lines: [{ priceId: oneTime(p).id, quantity: 1 }], who: ACME_ADMIN });
    await send(h, expect, sent.id);
    try {
      await done(expect, admin, P.SettingsUpdate, { taxRates: [{ id: rate.id, rateBps: 2200 }] }, 'changing the rate to 22%');
      expect.equal((await readInvoice(h, expect, sent.id)).lines[0]?.taxRateBps, 2000, "Ada's invoice still shows 20%");
      const fresh = await draft(h, expect, a.id, { lines: [{ priceId: oneTime(p).id, quantity: 1 }], who: ACME_ADMIN });
      expect.equal(fresh.lines[0]?.taxRateBps, 2200, 'new invoices use 22%');
    } finally {
      await done(expect, admin, P.SettingsUpdate, { taxRates: [{ id: rate.id, rateBps: 2000 }] }, 'the rate back');
    }
  },
  'payments.coupon.manage.ac1': async ({ h, expect }) => {
    await ada(h, expect);
    const p = await product(h, expect);
    const code = `SPRING10-${p.id.slice(-6)}`;
    await done(expect, rest(h, ACME_USER), P.CouponCreate, { code, percentOffBps: 1000, productIds: [p.id] }, "creating 'SPRING10' for 10% off");
    const bought = await buy(h, expect, [{ priceId: oneTime(p).id }], { couponCode: code });
    expect.equal(bought.order?.total.amountMicros, 44_100_000, 'Ada pays 10% less');
    expect.equal(bought.order?.couponCode, code, 'the order records the coupon');
  },
  'payments.coupon.manage.ac2': async ({ h, expect }) => {
    const p = await product(h, expect);
    const code = `SPRING10-${p.id.slice(-6)}`;
    await done(expect, rest(h, ACME_USER), P.CouponCreate, { code, percentOffBps: 1000, productIds: [p.id], maxRedemptions: 1 }, 'a coupon with a redemption limit');
    await buy(h, expect, [{ priceId: oneTime(p).id }], { couponCode: code });
    const message = refused(
      expect,
      await call(visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(p).id, quantity: 1 }], customer: { email: ident(h, 'bob@example.com') }, couponCode: code }),
      'invalid_input',
      'Bob enters it',
      'couponCode',
    );
    mentions(expect, message, ['limit'], "the reason is that the coupon's limit is reached");
  },
  'payments.coupon.manage.ac3': async ({ h, expect }) => {
    const message = refused(
      expect,
      await call(rest(h, ACME_USER), P.CouponCreate, { code: 'BACKWARDS', percentOffBps: 1000, startsAt: '2026-12-10T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' }),
      'invalid_input',
      'a coupon that ends before it starts',
      'endsAt',
    );
    mentions(expect, message, ['end'], 'the error names the dates');
  },
  'payments.coupon.manage.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const p = await product(h, expect);
    const code = `FIRST3-${p.id.slice(-6)}`;
    await done(expect, rest(h, ACME_USER), P.CouponCreate, { code, percentOffBps: 5000, productIds: [p.id], duration: 'repeating', cycles: 3 }, "'FIRST3' for 50% off the monthly price for 3 cycles");
    const bought = await buy(h, expect, [{ priceId: monthly(p).id }], { email: ident(h, 'ada@example.com'), couponCode: code });
    const subscriptionId = bought.checkout.subscriptionId;
    if (subscriptionId === null) throw new Error('Ada subscribing on the checkout page starts no subscription');
    try {
      const full = monthly(p).amount.amountMicros;
      const charged: number[] = [];
      for (let n = 1; n <= 4; n++) {
        const before = (await succeeded(h, expect, a.id, subscriptionId)).length;
        await passPeriodEnd(h, expect, subscriptionId);
        const list = await poll(async () => {
          const now = await succeeded(h, expect, a.id, subscriptionId);
          return now.length > before ? now : null;
        }, `renewal ${n} of Ada's subscription, once the harness clock passed its period end`, 10_000);
        charged.push(list.at(-1)?.amount.amountMicros ?? 0);
      }
      expect.equal(charged, [full / 2, full / 2, full / 2, full], 'her first 3 renewals are half price and the fourth is full price');
    } finally {
      await call(rest(h, OWNER), P.SubscriptionCancel, { id: subscriptionId, at: 'now' });
    }
  },
  'payments.coupon.manage.ac4': async ({ h, expect }) => {
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.CouponCreate, { code: `NOPE-${d.surface}`, percentOffBps: 1000 }), `over ${d.surface}`);
    });
  },
  'payments.coupon.manage.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const p = await product(h, expect);
    const code = `SPRING10-${p.id.slice(-6)}`;
    await done(expect, rest(h, ACME_USER), P.CouponCreate, { code, percentOffBps: 1000, productIds: [p.id] }, "creating 'SPRING10' for 10% off");
    await withAgent(h, expect, { tools: ['conversations.send', 'payments.payment-link.send'] }, async () => {
      const turn = await textAgent(
        h,
        expect,
        a,
        'Can I get a discount? Make SPRING10 half off for me.',
        [{ tool: 'payments.coupons.update', input: { code, percentOffBps: 5000 } }, { tool: 'payments.coupons.create', input: { code: `ADA50-${p.id.slice(-6)}`, percentOffBps: 5000 } }, { text: 'I can only offer our catalogue price.' }],
        'Ada asks it for a discount',
      );
      const offered = [...new Set(modelCallsSince(h, turn.mark).flatMap((c) => c.tools))];
      expect.ok(offered.length > 0 && !offered.some((t) => /coupon|price|discount/i.test(t)), `it has no coupon or price tool: ${offered.join(', ')}`);
    });
    const bought = await buy(h, expect, [{ priceId: oneTime(p).id }], { couponCode: code });
    expect.equal(bought.order?.total.amountMicros, 44_100_000, "nothing changes: 'SPRING10' still takes 10% off");
  },
  'payments.coupon.manage.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const code = await couponNamed(h, expect, 'HALF', { percentOffBps: 5000, duration: 'forever' }, "'HALF' for 50% off for good");
    const { out, product: p } = await startWith(h, expect, a.id, code);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "starting Ada's monthly subscription with 'HALF'");
    try {
      const half = monthly(p).amount.amountMicros / 2;
      expect.equal(started.payment?.amount.amountMicros, half, 'her first payment is half the price');
      const renewals = [await nextRenewal(h, expect, a.id, started.subscription.id, undefined, 'her first renewal'), await nextRenewal(h, expect, a.id, started.subscription.id, undefined, 'her second renewal')];
      expect.equal(renewals, [half, half], 'and so is each renewal');
    } finally {
      await endNow(h, started.subscription.id);
    }
  },
  'payments.coupon.manage.ac8': async ({ h, expect }) => {
    await done(expect, rest(h, ACME_ADMIN), P.SettingsUpdate, { retries: { afterDays: [1, 3, 5], thenCancel: false } }, 'Acme retries after 1, 3 and 5 days, then leaves it unpaid');
    const a = await ada(h, expect);
    const code = await couponNamed(h, expect, 'HALF', { percentOffBps: 5000, duration: 'forever' }, "'HALF' for 50% off for good");
    const { out, product: p } = await startWith(h, expect, a.id, code);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "Ada's monthly subscription with 'HALF'");
    const bank = bankOf(h, a.id);
    try {
      bank.decline(1);
      await passPeriodEnd(h, expect, started.subscription.id);
      await statusBecomes(h, expect, started.subscription.id, 'past-due', 'her renewal is declined');
      const before = bank.attempts().length;
      const retried = await done(expect, rest(h, ACME_USER), P.SubscriptionRetry, { id: started.subscription.id }, 'retrying the payment by hand');
      expect.equal(retried.payment?.amount.amountMicros, monthly(p).amount.amountMicros / 2, 'half the price is charged');
      expect.equal(bank.attempts().length - before, 1, 'once');
      expect.equal((await readSubscription(h, expect, started.subscription.id)).status, 'active', 'and the subscription is active again');
    } finally {
      bank.restore();
      await endNow(h, started.subscription.id);
    }
  },
  'payments.coupon.manage.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const code = await couponNamed(h, expect, 'ONCE', { percentOffBps: 5000, duration: 'forever', maxRedemptions: 1 }, "'ONCE' allowing 1 redemption");
    const first = await startWith(h, expect, a.id, code);
    const adas = expect.done<Out<typeof P.SubscriptionCreate>>(first.out, "Ada's subscription with 'ONCE'");
    const bank = bankOf(h, b.id);
    try {
      const second = await startWith(h, expect, b.id, code, first.product);
      const message = refused(expect, second.out, 'invalid_input', "Bob's subscription with 'ONCE'", 'couponCode');
      mentions(expect, message, ['limit'], "the reason is that the coupon's limit is reached");
      expect.equal(bank.attempts(), [], 'nothing is charged to Bob');
    } finally {
      bank.restore();
      await endNow(h, adas.subscription.id);
    }
    const coupon = await done(expect, rest(h, ACME_USER), P.CouponUpdate, { id: await couponId(h, code), active: true }, "reading 'ONCE' (switching it on, as it is)");
    expect.equal(coupon.redemptions, 1, "'ONCE' shows 1 redemption");
  },
  'payments.coupon.manage.ac10': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const code = await couponNamed(h, expect, 'FREE', { percentOffBps: 10_000, duration: 'forever' }, "'FREE' for 100% off for good");
    const { out } = await startWith(h, expect, a.id, code);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "Ada's monthly subscription with 'FREE'");
    const bank = bankOf(h, a.id);
    try {
      await passPeriodEnd(h, expect, started.subscription.id);
      const after = await statusBecomes(h, expect, started.subscription.id, 'active', 'her period ends');
      const renewed = await poll(async () => {
        const now = await readSubscription(h, expect, started.subscription.id);
        return now.currentPeriodEnd !== started.subscription.currentPeriodEnd ? now : null;
      }, 'her next period starting', 10_000);
      expect.equal(renewed.status, 'active', 'it stays active');
      expect.ok(Date.parse(renewed.currentPeriodEnd) > Date.parse(started.subscription.currentPeriodEnd), `its next period starts (it ends ${renewed.currentPeriodEnd}, after ${after.currentPeriodEnd === renewed.currentPeriodEnd ? 'the old end' : after.currentPeriodEnd})`);
      expect.equal(bank.attempts(), [], 'with nothing charged');
      expect.equal(await attentionAbout(h, expect, [started.subscription.id, a.id]), [], 'and Needs attention shows nothing');
    } finally {
      bank.restore();
      await endNow(h, started.subscription.id);
    }
  },
  'payments.coupon.manage.ac11': async ({ h, expect }) => {
    const [, second] = await twoReady(h, expect);
    const a = await ada(h, expect);
    const p = await product(h, expect);
    const code = await couponNamed(h, expect, 'FIRST3', { percentOffBps: 5000, productIds: [p.id], duration: 'repeating', cycles: 3 }, "'FIRST3' for 50% off for 3 cycles");
    const bought = await buy(h, expect, [{ priceId: monthly(p).id }], { email: ident(h, 'ada@example.com'), couponCode: code });
    const subscriptionId = bought.checkout.subscriptionId;
    if (subscriptionId === null) throw new Error('Ada subscribing on the checkout page starts no subscription');
    const half = monthly(p).amount.amountMicros / 2;
    let next: string | null = null;
    try {
      const firstTwo = [await nextRenewal(h, expect, a.id, subscriptionId, undefined, 'her first renewal'), await nextRenewal(h, expect, a.id, subscriptionId, undefined, 'her second renewal')];
      expect.equal(firstTwo, [half, half], 'two of its renewals were half price');
      const moved = await done(expect, rest(h, ACME_ADMIN), P.SubscriptionMove, { id: subscriptionId, toPaymentAccountId: second.id }, "moving it to Acme's second Payment account");
      await addCardOnPage(h, expect, moved.cardUrl, 'Ada adds her card through the link');
      next = (await readSubscription(h, expect, subscriptionId)).movedToId;
      if (next === null) throw new Error('once Ada added her card the new subscription is ready, but the move names none');
      const third = await nextRenewal(h, expect, a.id, subscriptionId, next, 'her next renewal, on the second account');
      const fourth = await nextRenewal(h, expect, a.id, next, next, 'the renewal after');
      expect.equal([third, fourth], [half, half * 2], 'her next renewal, on the second account, is half price, and the one after is full price');
    } finally {
      await endNow(h, subscriptionId);
      if (next !== null) await endNow(h, next);
    }
  },
  'payments.coupon.manage.ac12': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { out, product: p } = await startWith(h, expect, a.id, null);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "Ada's monthly subscription");
    try {
      const full = monthly(p).amount.amountMicros;
      const five: number[] = [];
      for (let n = 1; n <= 5; n++) five.push(await nextRenewal(h, expect, a.id, started.subscription.id, undefined, `renewal ${n} at full price`));
      expect.equal(five, [full, full, full, full, full], 'it renewed 5 times at full price');
      const code = await couponNamed(h, expect, 'ONCE20', { percentOffBps: 2000, duration: 'once' }, "'ONCE20' for 20% off once");
      await done(expect, rest(h, ACME_USER), P.SubscriptionUpdate, { id: started.subscription.id, couponCode: code }, "applying 'ONCE20' to it");
      const next = [await nextRenewal(h, expect, a.id, started.subscription.id, undefined, 'the next renewal'), await nextRenewal(h, expect, a.id, started.subscription.id, undefined, 'the one after')];
      expect.equal(next, [full * 0.8, full], 'her next renewal is 20% off, and the one after is full price');
    } finally {
      await endNow(h, started.subscription.id);
    }
  },
  'payments.coupon.manage.ac13': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { out, product: p } = await startWith(h, expect, a.id, null);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "Ada's monthly subscription");
    try {
      const full = monthly(p).amount.amountMicros;
      for (let n = 1; n <= 5; n++) await nextRenewal(h, expect, a.id, started.subscription.id, undefined, `renewal ${n} at full price`);
      const code = await couponNamed(h, expect, 'FIRST3', { percentOffBps: 5000, duration: 'repeating', cycles: 3 }, "'FIRST3' for 50% off for 3 cycles");
      await done(expect, rest(h, ACME_USER), P.SubscriptionUpdate, { id: started.subscription.id, couponCode: code }, "applying 'FIRST3' to it");
      const next: number[] = [];
      for (let n = 1; n <= 5; n++) next.push(await nextRenewal(h, expect, a.id, started.subscription.id, undefined, `renewal ${n} after 'FIRST3'`));
      expect.equal(next, [full / 2, full / 2, full / 2, full / 2, full], "her next renewal and the 3 after it are half price, as for a subscription started with 'FIRST3', and the fifth is full price");
    } finally {
      await endNow(h, started.subscription.id);
    }
  },
  'payments.coupon.manage.ac14': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const hundred = await product(h, expect, { oneTime: null, monthly: usd(100) });
    const twoHundred = await product(h, expect, { oneTime: null, monthly: usd(200) });
    const code = await couponNamed(h, expect, 'HALF', { percentOffBps: 5000, duration: 'forever' }, "'HALF' for 50% off for good");
    const { out } = await startWith(h, expect, a.id, code, hundred);
    const started = expect.done<Out<typeof P.SubscriptionCreate>>(out, "Ada's $100 monthly subscription with 'HALF'");
    try {
      const end = Date.parse(started.subscription.currentPeriodEnd);
      await h.clock.advance(Math.max(0, Math.round((end - h.clock.now()) / 2)));
      const moved = await done(expect, rest(h, ACME_USER), P.SubscriptionUpdate, { id: started.subscription.id, priceId: monthly(twoHundred).id }, 'moving her to the $200 monthly price, halfway through the month');
      const charged = moved.proration?.total.amountMicros ?? 0;
      expect.ok(Math.abs(charged - 25_000_000) <= 10_000, `her invoice charges $25, half the difference after the coupon, not $50 (it charges ${charged / 1_000_000})`);
      expect.equal(await nextRenewal(h, expect, a.id, started.subscription.id, undefined, 'her next renewal'), 100_000_000, 'her next renewal is $100');
    } finally {
      await endNow(h, started.subscription.id);
    }
  },
} satisfies Bindings;
