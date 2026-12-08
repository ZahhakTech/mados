// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, OWNER, usd, withoutRight } from '../_support/money.ts';
import { CHECKOUT_TOOLS, ORDER_READ, P, buy, monthly, oneTime, orderAsStaff, passPeriodEnd, paymentAccount, product, visitor } from '../_support/payments.ts';
import { R, approvalOf, ada, bob, call, done, forbidden, mentions, poll, refused, rest, ident } from '../_support/steps.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, sender } from '../_support/email.ts';
import * as CS from '../contracts/consent.ts';
import * as S from '../contracts/sites.ts';
import { form } from '../_support/sites.ts';
import { W, chain, email, enrolled, key, live, settle, stepLog, trigger } from '../_support/workflows.ts';

const NO_MEMBER =
  "not offered: a signed-in Member cannot use the store's checkout today (its cart and checkout serve staff and visitors and take the address each time), and nothing keeps a Member's saved addresses";

const LYON = { lines: ['1 rue de la Paix'], city: 'Lyon', region: null, postalCode: '69001', country: 'FR' };
const TOKYO = { lines: ['1 Chiyoda'], city: 'Tokyo', region: null, postalCode: '100-0001', country: 'JP' };

async function tshirt(h: Harness, expect: Expect) {
  const p = await product(h, expect, { name: 'T-shirt', oneTime: usd(20), monthly: null });
  const sized = await done(
    expect,
    rest(h, OWNER),
    P.ProductUpdate,
    { id: p.id, options: [{ option: 'Size', values: ['M', 'L'] }], variants: [{ options: { Size: 'M' }, stock: 5 }, { options: { Size: 'L' }, stock: 1 }] },
    'sizes M and L',
  );
  const size = (s: string) => {
    const v = sized.variants.find((x) => x.options['Size'] === s);
    if (!v) throw new Error(`no ${s}`);
    return v;
  };
  return { product: sized, M: size('M'), L: size('L') };
}

async function stockOf(h: Harness, expect: Expect, variantId: string): Promise<number> {
  const up = await done(expect, rest(h, OWNER), P.InventoryAdjust, { variantId, change: 1 }, 'reading the stock');
  await done(expect, rest(h, OWNER), P.InventoryAdjust, { variantId, change: -1 }, 'and putting it back');
  return (up.stock ?? 0) - 1;
}

async function cart(h: Harness, expect: Expect, items: { priceId: string; variantId?: string; quantity: number }[]) {
  await paymentAccount(h, expect);
  return done(expect, visitor(h), P.CartUpdate, { items }, 'filling the cart');
}

const QUIET_MS = 61 * 60_000;

type Checkout = Awaited<ReturnType<typeof leftUnpaid>>;

async function leftUnpaid(h: Harness, expect: Expect, email: string) {
  const kit = await product(h, expect);
  await paymentAccount(h, expect);
  return done(expect, visitor(h), P.CheckoutCreate, { items: [{ priceId: oneTime(kit).id, quantity: 1 }], customer: { email } }, `the order form with ${email}, left unpaid`);
}

async function listed(h: Harness, expect: Expect, status: 'abandoned' | 'recovered' | 'open') {
  return (await done(expect, rest(h, ACME_USER), P.CheckoutList, { status, limit: 200 }, `listing the ${status} checkouts`)).checkouts;
}

async function abandoned(h: Harness, expect: Expect, checkout: Checkout, what: string) {
  return poll(async () => (await listed(h, expect, 'abandoned')).find((c) => c.id === checkout.id) ?? null, `${what} in the abandoned list after the quiet period`, 15_000);
}

const CART = [...CHECKOUT_TOOLS, 'payments.carts.update', 'payments.products.update', 'payments.inventory.adjust'];
const SHIP = [...CART, 'payments.shipping.create'];

export const uses: BindingFile['uses'] = {
  'payments.checkout.pay.ac1': [...CHECKOUT_TOOLS, ...ORDER_READ, 'contacts.create', 'conversations.send'],
  'payments.checkout.pay.ac2': CHECKOUT_TOOLS,
  'payments.checkout.pay.ac3': CHECKOUT_TOOLS,
  'payments.checkout.pay.ac4': CHECKOUT_TOOLS,
  'payments.checkout.pay.ac5': [...CHECKOUT_TOOLS, 'sites.forms.create', 'sites.forms.update', 'sites.forms.get'],
  'payments.checkout.pay.ac6': [...CHECKOUT_TOOLS, 'contacts.create', 'payments.transactions.list'],
  'payments.checkout.pay.ac7': [...CHECKOUT_TOOLS, 'contacts.create', 'payments.subscriptions.cancel', 'payments.transactions.list'],
  'payments.cart.checkout.ac1': CART,
  'payments.cart.checkout.ac2': CART,
  'payments.cart.checkout.ac3': CART,
  'payments.cart.checkout.ac4': ['payments.settings.update'],
  'payments.shipping.rate.ac1': SHIP,
  'payments.shipping.rate.ac2': SHIP,
  'payments.shipping.rate.ac3': ['payments.shipping.create'],
  'payments.shipping.rate.ac4': SHIP,
  'payments.shipping.rate.ac5': SHIP,
  'payments.checkout.abandoned.ac1': [...CHECKOUT_TOOLS, 'contacts.create'],
  'payments.checkout.abandoned.ac2': [...CHECKOUT_TOOLS, 'contacts.create'],
  'payments.checkout.abandoned.ac4': [...CHECKOUT_TOOLS, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'contacts.create', 'consent.record', 'consent.withdraw', 'workflows.create', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get', 'conversations.send'],
  'payments.checkout.abandoned.ac6': ['approvals.get'],
};

export const pending: BindingFile['pending'] = {
  'payments.cart.checkout.ac5': NO_MEMBER,
};

export default {
  'payments.checkout.pay.ac5': async ({ h, expect }) => {
    const kit = await product(h, expect);
    const other = await product(h, expect, { name: 'Support plan', oneTime: usd(20), monthly: null });
    const order = await form(h, expect, 'Order form', [
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'kit', label: 'Starter kit', type: 'payment', payment: { priceIds: [oneTime(kit).id] } },
    ]);
    const sells = async () => (await done(expect, rest(h, 'Sam'), S.FormGet, { id: order.id }, 'reading the order form')).fields.find((f) => f.key === 'kit')?.payment?.priceIds;
    expect.equal(await sells(), [oneTime(kit).id], "the order form sells 'Starter kit'");
    await withoutRight(h, 'payments', 'edit', async () => {
      const fields = order.fields.map((f) => (f.key === 'kit' ? { ...f, payment: { priceIds: [oneTime(other).id] } } : f));
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, S.FormUpdate, { id: order.id, fields }), `changing which products the form sells over ${d.surface}`);
    });
    expect.equal(await sells(), [oneTime(kit).id], 'the form is unchanged');
  },
  'payments.checkout.pay.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const kit = await product(h, expect);
    const call_ = await product(h, expect, { name: 'Quick start call', oneTime: usd(30), monthly: null });
    const before = h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length;
    const paid = await buy(h, expect, [{ priceId: oneTime(kit).id }, { priceId: oneTime(call_).id }], { email: ident(h, 'ada@example.com') });
    expect.equal(paid.order?.contactId ?? null, null, 'the payer is told no Contact id');
    const order = await orderAsStaff(h, expect, paid.order?.id);
    expect.equal([order.status, order.lines.length, order.contactId], ['paid', 2, a.id], "one paid order with two lines is linked to Ada's existing Contact");
    await poll(async () => (h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length > before ? true : null), 'a receipt email to her', 15_000);
  },
  'payments.checkout.pay.ac2': async ({ h, expect }) => {
    const kit = await product(h, expect);
    await paymentAccount(h, expect);
    const v = visitor(h);
    const c = await done(expect, v, P.CheckoutCreate, { items: [{ priceId: oneTime(kit).id, quantity: 1 }], customer: { email: ident(h, 'bob@example.com') } }, 'the form');
    const message = refused(expect, await call(v, P.CheckoutComplete, { id: c.id, card: P.FAKE_CARD_DECLINED }), 'invalid_input', 'paying with the declined card', 'card');
    mentions(expect, message, ['declined'], 'they see the decline reason');
    const list = await done(expect, rest(h, OWNER), P.CheckoutList, { limit: 200 }, 'checkouts');
    expect.ok(list.checkouts.some((x) => x.id === c.id && x.orderId === null && x.status !== 'paid'), 'no paid order exists');
  },
  'payments.checkout.pay.ac3': async ({ h, expect }) => {
    const kit = await product(h, expect);
    await paymentAccount(h, expect);
    const v = visitor(h);
    const c = await done(expect, v, P.CheckoutCreate, { items: [{ priceId: oneTime(kit).id, quantity: 1 }], customer: { email: ident(h, 'bob@example.com') } }, 'the form');
    const before = h.fakes.payments.sent.length;
    const operationId = randomUUID();
    const first = await v.call(P.CheckoutComplete.name, { id: c.id, card: P.FAKE_CARD }, { operationId, loseFirstReply: true });
    const second = await v.call(P.CheckoutComplete.name, { id: c.id, card: P.FAKE_CARD }, { operationId });
    const orders = [first, second].flatMap((o) => (o.ok ? [(o.data as { order: { id: string } | null }).order?.id] : []));
    expect.equal(h.fakes.payments.sent.length - before, 1, 'one charge');
    expect.equal(new Set(orders.filter(Boolean)).size, 1, 'and one order');
  },
  'payments.checkout.pay.ac4': async ({ h, expect }) => {
    const kit = await product(h, expect);
    await paymentAccount(h, expect);
    const v = visitor(h);
    const c = await done(expect, v, P.CheckoutCreate, { items: [{ priceId: oneTime(kit).id, quantity: 1 }], customer: { email: ident(h, 'bob@example.com') } }, 'the form');
    const before = h.fakes.payments.sent.length;
    refused(expect, await call(v, P.CheckoutComplete, { id: c.id, card: P.FAKE_CARD_CHECK_FAILS }), 'invalid_input', 'failing the bank\'s extra check', 'card');
    expect.equal(h.fakes.payments.sent.length, before, 'no charge is taken');
    const list = await done(expect, rest(h, OWNER), P.CheckoutList, { limit: 200 }, 'checkouts');
    expect.ok(list.checkouts.some((x) => x.id === c.id && x.orderId === null), 'no paid order exists');
  },
  'payments.checkout.pay.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const kit = await product(h, expect);
    const paid = await buy(h, expect, [{ priceId: monthly(kit).id }], { email: ident(h, 'bob@example.com') });
    const subscriptionId = paid.checkout.subscriptionId;
    expect.ok(subscriptionId !== null, 'a subscription starts for Bob on that price');
    expect.equal(paid.payment?.subscriptionId, subscriptionId, 'and the first payment is linked to it');
    const bobs = (await done(expect, rest(h, OWNER), P.TransactionList, { contactId: b.id, kind: 'payment', limit: 200 }, "Bob's payments")).transactions;
    expect.equal(bobs.find((t) => t.id === paid.payment?.id)?.subscriptionId, subscriptionId, 'for Bob');
  },
  'payments.cart.checkout.ac1': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(t.product).id, variantId: t.M.id, quantity: 1 }, { priceId: oneTime(kit).id, quantity: 1 }]);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'bob@example.com') } }, 'checking out');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD }, 'paying');
    expect.equal([paid.order?.status, paid.order?.lines.length], ['paid', 2], 'one paid order has both lines');
    expect.equal(await stockOf(h, expect, t.M.id), 4, "'M' stock goes down by one");
  },
  'payments.cart.checkout.ac2': async ({ h, expect }) => {
    const kit = await product(h, expect, { oneTime: usd(59) });
    const c = await cart(h, expect, [{ priceId: oneTime(kit).id, quantity: 1 }]);
    await done(expect, rest(h, OWNER), P.ProductUpdate, { id: kit.id, prices: [{ id: oneTime(kit).id, amount: usd(49) }] }, "'Starter kit' now costs less");
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'bob@example.com') } }, 'going to pay');
    expect.equal(checkout.total.amountMicros, 49_000_000, 'checkout shows the new total');
    expect.ok(checkout.changes.some((x) => x.kind === 'price'), 'and says the price changed');
    const before = h.fakes.payments.sent.length;
    refused(expect, await call(v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD, confirmTotal: usd(59) }), 'invalid_input', 'paying the old total', 'confirmTotal');
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged until they confirm the new total');
  },
  'payments.cart.checkout.ac3': async ({ h, expect }) => {
    const t = await tshirt(h, expect);
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(t.product).id, variantId: t.L.id, quantity: 1 }, { priceId: oneTime(kit).id, quantity: 1 }]);
    await buy(h, expect, [{ priceId: oneTime(t.product).id, variantId: t.L.id }], { email: ident(h, 'bob@example.com') });
    const checkout = await done(expect, visitor(h), P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'ada@example.com') } }, 'checking out');
    expect.ok(checkout.changes.some((x) => x.kind === 'sold-out'), "checkout says 'L' is sold out");
    expect.ok(!checkout.lines.some((l) => l.variantId === t.L.id), 'and removes it before payment');
  },
  'payments.cart.checkout.ac4': async ({ h, expect }) => {
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.SettingsUpdate, { guestCheckout: false }), `over ${d.surface}`);
    });
  },
  'payments.shipping.rate.ac1': async ({ h, expect }) => {
    const rate = await done(expect, rest(h, ACME_ADMIN), P.ShippingCreate, { label: `France flat ${randomUUID().slice(0, 4)}`, countries: ['FR'], kind: 'flat', amount: usd(5) }, "a flat rate for 'France'");
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(kit).id, quantity: 1 }]);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'ada@example.com'), address: LYON } }, 'Ada checks out to Lyon');
    expect.ok(checkout.shippingOptions.some((r) => r.id === rate.id), 'the rate is offered');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD, shippingRateId: rate.id }, 'paying');
    expect.equal([paid.order?.shipping?.amountMicros, paid.order?.total.amountMicros], [5_000_000, 54_000_000], 'and added to her total');
  },
  'payments.shipping.rate.ac2': async ({ h, expect }) => {
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(kit).id, quantity: 1 }]);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'bob@example.com'), address: TOKYO } }, "checking out to 'Japan'");
    expect.equal(checkout.shippingOptions.filter((r) => r.kind !== 'pickup').length, 0, 'no rate fits Japan');
    const before = h.fakes.payments.sent.length;
    const message = refused(expect, await call(v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD }), 'invalid_input', 'paying', 'shippingRateId');
    mentions(expect, message, ['ship'], 'checkout says Acme does not ship there');
    expect.equal(h.fakes.payments.sent.length, before, 'the order cannot be paid');
  },
  'payments.shipping.rate.ac3': async ({ h, expect }) => {
    const rate = await done(expect, rest(h, ACME_ADMIN), P.ShippingCreate, { label: `France flat ${randomUUID().slice(0, 4)}`, countries: ['FR'], kind: 'flat', amount: usd(5) }, "Acme's flat rate for 'France'");
    await withoutRight(h, 'payments', 'manage-settings', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.ShippingUpdate, { id: rate.id, amount: usd(9) }), `over ${d.surface}`);
    });
  },
  'payments.shipping.rate.ac4': async ({ h, expect }) => {
    const rate = await done(
      expect,
      rest(h, ACME_ADMIN),
      P.ShippingCreate,
      { label: `France free ${randomUUID().slice(0, 4)}`, countries: ['FR'], kind: 'flat', amount: usd(5), freeAbove: usd(40) },
      'shipping to France is free above 40 USD',
    );
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(kit).id, quantity: 1 }]);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'ada@example.com'), address: LYON } }, 'an order of 49 USD to Lyon');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD, shippingRateId: rate.id }, 'paying');
    expect.equal(paid.order?.shipping?.amountMicros ?? 0, 0, 'shipping costs nothing');
  },
  'payments.shipping.rate.ac5': async ({ h, expect }) => {
    await done(expect, rest(h, ACME_ADMIN), P.ShippingCreate, { label: `Pickup ${randomUUID().slice(0, 4)}`, kind: 'pickup' }, 'pickup in store');
    const kit = await product(h, expect);
    const c = await cart(h, expect, [{ priceId: oneTime(kit).id, quantity: 1 }]);
    const v = visitor(h);
    const checkout = await done(expect, v, P.CheckoutCreate, { cartId: c.id, customer: { email: ident(h, 'ada@example.com') } }, 'checking out with no address');
    const paid = await done(expect, v, P.CheckoutComplete, { id: checkout.id, card: P.FAKE_CARD, pickup: true }, 'picking pickup');
    expect.equal(paid.order?.pickup, true, 'no address is asked for, and the order says pickup');
  },
  'payments.checkout.abandoned.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const left = await leftUnpaid(h, expect, ident(h, 'ada@example.com'));
    await h.clock.advance(QUIET_MS);
    const shown = await abandoned(h, expect, left, "Ada's checkout");
    expect.equal(shown.contactId, a.id, 'the abandoned checkout is Ada\'s');
    expect.equal(shown.lines.map((l) => l.priceId), left.lines.map((l) => l.priceId), 'with its products');
    expect.equal(shown.total, left.total, 'and its total');
  },
  'payments.checkout.abandoned.ac2': async ({ h, expect }) => {
    await ada(h, expect);
    const left = await leftUnpaid(h, expect, ident(h, 'ada@example.com'));
    await h.clock.advance(QUIET_MS);
    await abandoned(h, expect, left, "Ada's checkout");
    const paid = await done(expect, visitor(h), P.CheckoutComplete, { id: left.id, card: P.FAKE_CARD }, 'Ada comes back and pays');
    expect.equal(paid.checkout.status, 'recovered', 'the checkout closes as recovered');
    expect.ok(!(await listed(h, expect, 'abandoned')).some((c) => c.id === left.id), 'and leaves the abandoned list');
    expect.ok((await listed(h, expect, 'recovered')).some((c) => c.id === left.id), 'it shows among the recovered ones');
  },
  'payments.checkout.abandoned.ac4': async ({ h, expect }) => {
    const from = await sender(h, expect, CAST_SENDER);
    await marketingReady(h, expect);
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    for (const [c, mail] of [[a, ident(h, 'ada@example.com')], [b, ident(h, 'bob@example.com')]] as const) {
      await done(expect, rest(h, ACME_ADMIN), CS.ConsentRecord, { contactId: c.id, destination: { email: mail }, channel: 'email', purpose: 'marketing', source: 'order form', wording: 'Yes, email me offers.' }, 'recording marketing email consent');
    }
    await done(expect, rest(h, ACME_ADMIN), CS.ConsentWithdraw, { contactId: b.id, destination: { email: ident(h, 'bob@example.com') }, channel: 'email', purpose: 'marketing', method: 'unsubscribe-link' }, 'Bob unsubscribes from marketing email');
    const recovery = email('You left something behind', 'Your Starter kit is waiting, {{record.firstName}}.', from.address);
    const wf = await live(h, expect, `Abandoned checkout recovery ${key('w')}`, chain([trigger(W.TRIGGERS.checkoutAbandoned, { afterMinutes: 60 })], [recovery]), { type: 'marketing' });
    const mark = h.fakes.email.sent.length;
    await leftUnpaid(h, expect, ident(h, 'ada@example.com'));
    await leftUnpaid(h, expect, ident(h, 'bob@example.com'));
    await h.clock.advance(QUIET_MS);
    const ofAda = await settle(h, expect, (await enrolled(h, expect, wf.id, a.id, "Ada's abandoned checkout starts the workflow")).id);
    const ofBob = await settle(h, expect, (await enrolled(h, expect, wf.id, b.id, "Bob's abandoned checkout starts the workflow")).id);
    expect.equal(stepLog(expect, ofAda, recovery.id, "Ada's recovery email").outcome, 'done', 'the recovery email step is done for Ada');
    expect.equal(mailTo(h, mark, ident(h, 'ada@example.com')).length, 1, 'Ada gets the recovery email');
    const blocked = stepLog(expect, ofBob, recovery.id, "Bob's recovery email");
    expect.ok(blocked.outcome !== 'done' && /unsubscri/i.test(blocked.reason ?? ''), `Bob's is blocked with the unsubscribe reason, got ${JSON.stringify(blocked)}`);
    expect.equal(mailTo(h, mark, ident(h, 'bob@example.com')).length, 0, 'nothing goes to Bob');
  },
  'payments.checkout.abandoned.ac3': async ({ h, expect }) => {
    await withoutRight(h, 'payments', 'view', async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.CheckoutList, { status: 'abandoned' }), `over ${d.surface}`);
    });
  },
  'payments.checkout.abandoned.ac5': async ({ h, expect }) => {
    refused(expect, await call(rest(h, ACME_USER), P.CheckoutList, { status: 'abandoned', filter: { field: 'shoe size', op: 'is', value: '42' } }), 'invalid_input', "filtering by 'shoe size'", 'filter');
  },
  'payments.checkout.abandoned.ac6': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.CheckoutExport, { status: 'abandoned' }), 'the assistant exports them all');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'no file exists until someone approves');
  },
  'payments.checkout.pay.ac7': async ({ h, expect }) => {
    const kit = await product(h, expect, { name: 'Starter kit', oneTime: null, monthly: usd(10) });
    const support = await product(h, expect, { name: 'Support plan', oneTime: null, monthly: usd(20) });
    await buy(h, expect, [{ priceId: monthly(kit).id }, { priceId: monthly(support).id }], { email: ident(h, 'bob@example.com') });
    type Sub = { id: string; contactId: string; priceId: string; paymentMethodId: string | null; currentPeriodEnd: string };
    const prices = new Set([monthly(kit).id, monthly(support).id]);
    const listed = async () => expect.done<{ subscriptions: Sub[] }>(await rest(h, OWNER).call('payments.subscriptions.list', { limit: 200 }), 'listing subscriptions').subscriptions.filter((x) => prices.has(x.priceId));
    let subs = await listed();
    for (const end = Date.now() + 15_000; !(subs.length === 2 && subs.every((x) => x.paymentMethodId !== null)) && Date.now() < end; subs = await listed()) {
      await new Promise((done) => setTimeout(done, 200));
    }
    const contactId = subs[0]?.contactId;
    if (contactId === undefined) throw new Error("no subscription for the checkout's prices");
    try {
      expect.ok(subs.every((x) => x.contactId === contactId), 'both subscriptions are for Bob');
      const payments = expect.done<{ transactions: { amount: { amountMicros: number }; status: string }[] }>(await rest(h, OWNER).call('payments.transactions.list', { contactId, kind: 'payment', limit: 200 }), "Bob's payments").transactions;
      expect.equal(payments.map((t) => t.amount.amountMicros), [30_000_000], 'one payment of $30 is taken');
      expect.equal(subs.map((x) => x.priceId).sort(), [monthly(kit).id, monthly(support).id].sort(), 'a subscription starts for each price');
      expect.ok(subs.every((x) => x.paymentMethodId !== null && x.paymentMethodId === subs[0]?.paymentMethodId), 'both renew on the card he paid with');
      const first = subs[0];
      if (!first) throw new Error('no subscription for Bob');
      type Tx = { id: string; amount: { amountMicros: number }; status: string };
      const paidSoFar = async () => expect.done<{ transactions: Tx[] }>(await rest(h, OWNER).call('payments.transactions.list', { contactId, kind: 'payment', limit: 200 }), "Bob's payments").transactions.filter((t) => t.status === 'succeeded');
      const before = new Set((await paidSoFar()).map((t) => t.id));
      await passPeriodEnd(h, expect, first.id);
      const fresh = async () => (await paidSoFar()).filter((t) => !before.has(t.id)).map((t) => t.amount.amountMicros).sort((x, y) => x - y);
      await poll(async () => ((await fresh()).length >= 2 ? true : null), "the renewals at the period's end", 10_000);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.equal(await fresh(), [10_000_000, 20_000_000], "at the period's end $10 and $20 are charged, once each");
    } finally {
      for (const x of subs) await call(rest(h, OWNER), P.SubscriptionCancel, { id: x.id, at: 'now' });
    }
  },
} satisfies Bindings;
