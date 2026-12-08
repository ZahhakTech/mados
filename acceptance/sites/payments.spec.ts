// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as P from '../contracts/payments.ts';
import { paymentAccount, product, twoReady, usd, visitor as payer } from '../_support/payments.ts';
import { bob, ada } from '../_support/steps.ts';
import {
  S, USER, VIEW_ONLY, approvalOf, asKim, assistant, call, data, done, form, forbiddenEach, publishForm, refused, rest, submissions, submit, visitor, type Form,
} from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.submit', 'sites.submissions.list', 'payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.products.create', 'payments.checkouts.complete', 'payments.orders.list', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'sites.form.payment.ac1': BASE,
  'sites.form.payment.ac2': BASE,
  'sites.form.payment.ac3': BASE,
  'sites.form.payment.ac4': [...BASE, 'payments.coupons.create'],
  'sites.form.payment.ac5': [...BASE, 'grants.create', 'sites.forms.get'],
  'sites.form.payment.ac6': BASE,
  'sites.form.tax.ac1': [...BASE, 'payments.taxes.create'],
  'sites.form.tax.ac2': [...BASE, 'payments.taxes.create'],
  'sites.form.tax.ac3': BASE,
  'sites.form.tax.ac4': [...BASE, 'payments.taxes.create'],
};

type Sent = { status: string; submissionId: string | null; checkoutId: string | null; total: { amountMicros: number } | null; tax: { amountMicros: number } | null; contactId: string | null };

async function donate(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], accountId?: string): Promise<Form> {
  const account = accountId ?? (await paymentAccount(h, expect)).id;
  return publishForm(h, expect, await form(h, expect, 'Donate', [
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    { key: 'gift', label: 'Your gift', type: 'payment', payment: { donation: { minimum: usd(5) } } },
  ], { paymentAccountId: account }));
}

async function kitForm(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], priceId: string, tax = false): Promise<Form> {
  const account = await paymentAccount(h, expect);
  return publishForm(h, expect, await form(h, expect, 'Quote request', [
    { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
    { key: 'address', label: 'Address', type: 'address' },
    { key: 'kit', label: 'Starter kit', type: 'payment', payment: { priceIds: [priceId], tax } },
  ], { paymentAccountId: account.id }));
}

const LYON = { lines: ['1 Rue de la République'], city: 'Lyon', region: null, postalCode: '69001', country: 'FR' };

async function ordersOf(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], contactId: string) {
  return (await done(expect, rest(h, 'Owner of Harbor'), P.OrderList, { contactId, limit: 50 }, 'reading the orders')).orders;
}

export default {
  'sites.form.payment.ac3': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const gift = await donate(h, expect);
    const outcome = await submit(visitor(h), gift.id, { email: b.email, gift: usd(2) });
    refused(expect, outcome, 'invalid_input', 'giving 2 under a minimum of 5', 'answers.gift');
    expect.ok(!JSON.stringify(outcome).includes('checkoutId'), 'the field refuses the amount before any payment starts');
  },
  'sites.form.payment.ac5': async ({ h, expect }) => {
    const [first, second] = await twoReady(h, expect);
    const gift = await donate(h, expect, first.id);
    const { driver } = await assistant(h, expect);
    approvalOf(expect, await call(driver, S.FormUpdate, { id: gift.id, paymentAccountId: second.id }), "the assistant switching 'Donate' to the second account");
    expect.equal((await done(expect, rest(h, USER), S.FormGet, { id: gift.id }, 'reading the form')).paymentAccountId, first.id, 'payments keep going to the first account until someone approves');
  },
  'sites.form.payment.ac6': async ({ h, expect }) => {
    const gift = await form(h, expect, 'Donate', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }]);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: gift.id, fields: [...gift.fields, { key: 'gift', label: 'Gift', type: 'payment', payment: { donation: { minimum: usd(5) } } }] }), 'adding a payment field'));
  },

  'sites.form.tax.ac3': async ({ h, expect }) => {
    const kit = await product(h, expect, { name: 'Starter kit', monthly: null });
    const quote = await form(h, expect, 'Quote request', [{ key: 'kit', label: 'Starter kit', type: 'payment', payment: { priceIds: [kit.prices[0]?.id ?? ''] } }]);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: quote.id, fields: [{ key: 'kit', label: 'Starter kit', type: 'payment', payment: { priceIds: [kit.prices[0]?.id ?? ''], tax: true } }] }), 'turning on tax'));
  },
  'sites.form.payment.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const gift = await donate(h, expect);
    const out = data<Sent>(await submit(visitor(h), gift.id, { email: b.email, gift: usd(20) }), 'Bob giving 20');
    expect.ok(!(await call(payer(h), P.CheckoutComplete, { id: out.checkoutId ?? '', card: P.FAKE_CARD_DECLINED })).ok, 'the payment fails');
    expect.equal((await ordersOf(h, expect, b.id)).filter((o) => o.status === 'paid').length, 0, 'no order is saved');
    expect.equal((await submissions(h, expect, gift.id)).submissions.length, 0, 'and no submission');
    const again = await done(expect, payer(h), P.CheckoutComplete, { id: out.checkoutId ?? '', card: P.FAKE_CARD }, 'Bob trying again');
    expect.equal(again.checkout.status, 'paid', 'the form lets him try again');
  },
  'sites.form.payment.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const kit = await product(h, expect, { name: 'Starter kit', monthly: null });
    const code = (await done(expect, rest(h, 'Owner of Harbor'), P.CouponCreate, { code: `FREEKIT${Date.now()}`.slice(0, 20), percentOffBps: 10_000, productIds: [kit.id] }, "a coupon taking the whole price of 'Starter kit' off")).code;
    const quote = await kitForm(h, expect, kit.prices[0]?.id ?? '');
    const out = data<Sent>(await submit(visitor(h), quote.id, { email: a.email, kit: true }, { couponCode: code }), 'Ada applying the coupon');
    expect.equal([out.status, out.checkoutId, out.total?.amountMicros], ['saved', null, 0], 'the card fields disappear and the submission is saved');
    const order = (await ordersOf(h, expect, a.id)).at(0);
    expect.equal([order?.status, order?.total.amountMicros], ['paid', 0], 'the order is recorded as paid at zero');
  },
  'sites.form.tax.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const kit = await product(h, expect, { name: 'Starter kit', monthly: null });
    await done(expect, rest(h, 'Owner of Harbor'), P.TaxCreate, { label: 'TVA', rateBps: 2000, region: { country: 'FR' }, productIds: [kit.id] }, 'a tax by address');
    const quote = await kitForm(h, expect, kit.prices[0]?.id ?? '', true);
    refused(expect, await submit(visitor(h), quote.id, { email: b.email, kit: true }, { address: { ...LYON, postalCode: null } }), 'invalid_input', 'an address without a postcode', 'address.postalCode');
    expect.equal((await ordersOf(h, expect, b.id)).length, 0, 'nothing is charged');
  },
  'sites.form.payment.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const gift = await donate(h, expect);
    const mark = h.fakes.email.sent.length;
    const out = data<Sent>(await submit(visitor(h), gift.id, { email: b.email, gift: usd(20) }), 'Bob giving 20');
    expect.equal(out.status, 'awaiting-payment', 'the form waits for the payment');
    const paid = await done(expect, payer(h), P.CheckoutComplete, { id: out.checkoutId ?? '', card: P.FAKE_CARD }, 'Bob paying');
    const order = (await ordersOf(h, expect, b.id)).find((o) => o.id === paid.order?.id);
    expect.equal([paid.order?.status, paid.order?.total.amountMicros, order?.contactId], ['paid', 20_000_000, b.id], 'one paid order of 20 is linked to Bob');
    const saved = (await submissions(h, expect, gift.id)).submissions.find((s) => s.contactId === b.id);
    expect.equal(saved?.orderId, paid.order?.id, 'the submission is saved with it');
    await h.engine?.settle();
    expect.ok(h.fakes.email.sent.slice(mark).some((m) => m.to.includes(b.email ?? '?')), 'a receipt reaches Bob');
  },
  'sites.form.tax.ac1': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const kit = await product(h, expect, { name: 'Starter kit', oneTime: usd(100), monthly: null });
    await done(expect, rest(h, 'Owner of Harbor'), P.TaxCreate, { label: 'TVA Lyon', rateBps: 2000, region: { country: 'FR', city: 'Lyon' }, productIds: [kit.id] }, 'a tax for Lyon');
    const quote = await kitForm(h, expect, kit.prices[0]?.id ?? '', true);
    const out = data<Sent>(await submit(visitor(h), quote.id, { email: b.email, kit: true }, { address: LYON }), 'Bob giving an address in Lyon');
    expect.equal(out.tax?.amountMicros, 20_000_000, 'the tax for that address shows before he pays');
    const paid = await done(expect, payer(h), P.CheckoutComplete, { id: out.checkoutId ?? '', card: P.FAKE_CARD }, 'Bob paying');
    expect.equal(paid.order?.tax.amountMicros, 20_000_000, 'and is stored on his order');
  },
  'sites.form.tax.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const kit = await product(h, expect, { name: 'Starter kit', oneTime: usd(100), monthly: null });
    await done(expect, rest(h, 'Owner of Harbor'), P.TaxCreate, { label: 'TVA Lyon', rateBps: 2000, region: { country: 'FR', city: 'Lyon' }, productIds: [kit.id] }, 'a tax for Lyon');
    const quote = await kitForm(h, expect, kit.prices[0]?.id ?? '', true);
    const out = data<Sent>(await submit(visitor(h), quote.id, { email: b.email, kit: true }, { address: LYON }), 'Bob buying last week');
    const paid = await done(expect, payer(h), P.CheckoutComplete, { id: out.checkoutId ?? '', card: P.FAKE_CARD }, 'Bob paying');
    await h.clock.advance(7 * 24 * 3600_000);
    await done(expect, rest(h, 'Owner of Harbor'), P.TaxCreate, { label: 'TVA Lyon new', rateBps: 2500, region: { country: 'FR', city: 'Lyon' }, productIds: [kit.id] }, 'the rate for Lyon changing');
    const order = (await ordersOf(h, expect, b.id)).find((o) => o.id === paid.order?.id);
    expect.equal(order?.tax.amountMicros, 20_000_000, "Bob's order keeps the tax he paid");
  },
} satisfies Bindings;
