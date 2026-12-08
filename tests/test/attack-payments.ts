// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID } from 'node:crypto';
import { FAKE_SECRET } from '@mados/payments';
import { boot, defaultTools, type BootOptions, type Driver, type Harness, type Outcome } from '../src/index.ts';

export const OWNER = 'Owner of Harbor';
export const BRAND = 'Harbor Digital';
export const CARD = 'tok_fake_visa';

export function bootPayments(options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  return boot({ tools: defaultTools, ...options });
}

export interface Money {
  amountMicros: number;
  currency: string;
}

export const usd = (units: number): Money => ({ amountMicros: Math.round(units * 1_000_000), currency: 'USD' });

export function rest(h: Harness, who: string = OWNER, subAccount: string | null = 'Acme'): Driver {
  return h.as(who, { subAccount }).driver('rest');
}

export function visitor(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous(BRAND, subAccount).driver('rest');
}

export function ok<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

export function code(outcome: Outcome): string {
  return outcome.ok ? 'ok' : outcome.error.code;
}

export const said = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

export function tokenOf(url: string): string {
  return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
}

export interface FakeEvent {
  id?: string;
  type: string;
  data: Record<string, unknown>;
}

export function signed(event: FakeEvent, secret: string = FAKE_SECRET): { payload: string; signature: string; id: string } {
  const id = event.id ?? `evt_${randomUUID()}`;
  const payload = JSON.stringify({ id, type: event.type, data: event.data });
  return { payload, signature: createHmac('sha256', secret).update(payload).digest('hex'), id };
}

export function deliverRaw(h: Harness, paymentAccountId: string, payload: string, signature: string, provider = 'fake'): Promise<Outcome> {
  return h.anonymous(BRAND).driver('rest').call('payments.events.receive', { provider, paymentAccountId, payload, signature });
}

export async function deliver(h: Harness, paymentAccountId: string, event: FakeEvent, provider = 'fake'): Promise<Outcome> {
  const { payload, signature } = signed(event);
  return deliverRaw(h, paymentAccountId, payload, signature, provider);
}

export function platformEvent(h: Harness, event: FakeEvent, account = 'Harbor'): Promise<Outcome> {
  return deliver(h, 'platform', { ...event, data: { accountId: h.world.account(account).id, ...event.data } });
}

export interface PaymentAccount {
  id: string;
  status: string;
  canTakePayments: boolean;
  isDefault: boolean;
  provider: string;
}

export async function accounts(h: Harness, subAccount = 'Acme', who = OWNER): Promise<PaymentAccount[]> {
  return ok<{ accounts: PaymentAccount[] }>(await rest(h, who, subAccount).call('payments.accounts.list', {}), 'listing Payment accounts').accounts;
}

export async function connect(h: Harness, options: { subAccount?: string; who?: string; ready?: boolean; provider?: string } = {}): Promise<PaymentAccount> {
  const subAccount = options.subAccount ?? 'Acme';
  const who = options.who ?? OWNER;
  const { account } = ok<{ account: PaymentAccount }>(await rest(h, who, subAccount).call('payments.accounts.connect', { provider: options.provider ?? 'fake' }), 'connecting');
  if (options.ready !== false) {
    ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }, options.provider ?? 'fake'), 'the ready event');
  }
  const found = (await accounts(h, subAccount, who)).find((a) => a.id === account.id);
  if (!found) throw new Error('the connected account is not listed');
  return found;
}

export async function payAccount(h: Harness, subAccount = 'Acme'): Promise<PaymentAccount> {
  const list = await accounts(h, subAccount);
  return list.find((a) => a.isDefault && a.canTakePayments) ?? list.find((a) => a.canTakePayments) ?? connect(h, { subAccount });
}

export interface Price {
  id: string;
  amount: Money;
  recurring: { interval: string; every: number } | null;
  active: boolean;
}
export interface Product {
  id: string;
  name: string;
  prices: Price[];
}

let made = 0;

export async function product(h: Harness, options: { oneTime?: Money; monthly?: Money; subAccount?: string } = {}): Promise<Product> {
  const prices: Record<string, unknown>[] = [{ amount: options.oneTime ?? usd(49) }];
  if (options.monthly) prices.push({ amount: options.monthly, recurring: { interval: 'month', every: 1 } });
  return ok<Product>(await rest(h, OWNER, options.subAccount ?? 'Acme').call('payments.products.create', { name: `Attack kit ${++made}`, prices }), 'adding a product');
}

export function oneTime(p: Product): Price {
  const price = p.prices.find((x) => x.recurring === null && x.active);
  if (!price) throw new Error(`${p.name} has no one-time price`);
  return price;
}

export function monthly(p: Product): Price {
  const price = p.prices.find((x) => x.recurring !== null && x.active);
  if (!price) throw new Error(`${p.name} has no monthly price`);
  return price;
}

export async function contact(h: Harness, subAccount = 'Acme'): Promise<{ id: string; email: string }> {
  const email = `payer-${randomUUID()}@example.com`;
  const { id } = ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName: 'Payer', email }), 'adding a Contact');
  return { id, email };
}

export interface Invoice {
  id: string;
  number: string;
  status: string;
  currency: string;
  total: Money;
  amountPaid: Money;
  amountRefunded: Money;
  amountDue: Money;
  payUrl: string;
  paymentAccountId: string | null;
}

export interface Payment {
  id: string;
  providerPaymentId: string | null;
  paymentAccountId: string | null;
  amount: Money;
  refunded: Money;
  method: string;
  status: string;
}

export const DEPOSIT = 10_000;

export async function sentInvoice(
  h: Harness,
  options: { subAccount?: string; amount?: Money; allowPartial?: boolean } = {},
): Promise<{ invoice: Invoice; contactId: string }> {
  const subAccount = options.subAccount ?? 'Acme';
  await payAccount(h, subAccount);
  const c = await contact(h, subAccount);
  const d = rest(h, OWNER, subAccount);
  const amount = options.amount ?? usd(100);
  const deposit = { amountMicros: DEPOSIT, currency: amount.currency };
  const lines = [
    { description: 'Work', unitAmount: amount, quantity: 1 },
    { description: 'Deposit', unitAmount: deposit, quantity: 1 },
  ];
  const draft = ok<Invoice>(await d.call('payments.invoices.create', { contactId: c.id, lines, ...(options.allowPartial ? { allowPartial: true } : {}) }), 'drafting an invoice');
  const sent = ok<{ invoice: Invoice }>(await d.call('payments.invoices.record-payment', { id: draft.id, amount: deposit, method: 'cash', note: 'Deposit' }), 'recording the deposit');
  return { invoice: sent.invoice, contactId: c.id };
}

export async function readInvoice(h: Harness, id: string, subAccount = 'Acme'): Promise<Invoice> {
  return ok<{ invoice: Invoice }>(await rest(h, OWNER, subAccount).call('payments.invoices.pdf', { id }), 'reading the invoice').invoice;
}

export function payOnPage(h: Harness, invoice: Invoice, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<Outcome> {
  return visitor(h, subAccount).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...extra });
}

export async function paidInvoice(h: Harness, options: { amount?: Money; subAccount?: string } = {}): Promise<{ invoice: Invoice; payment: Payment; contactId: string }> {
  const { invoice, contactId } = await sentInvoice(h, { ...(options.subAccount ? { subAccount: options.subAccount } : {}), ...(options.amount ? { amount: options.amount } : {}) });
  const paid = ok<{ invoice: Invoice; payment: Payment }>(await payOnPage(h, invoice, {}, options.subAccount ?? 'Acme'), 'paying the invoice');
  return { invoice: paid.invoice, payment: paid.payment, contactId };
}

export interface Checkout {
  id: string;
  status: string;
  contactId: string | null;
  subtotal: Money;
  discount: Money;
  shipping: Money | null;
  tax: Money;
  total: Money;
  changes: { kind: string; message: string }[];
}

export async function checkout(h: Harness, items: Record<string, unknown>[], extra: Record<string, unknown> = {}): Promise<Checkout> {
  return ok<Checkout>(await visitor(h).call('payments.checkouts.create', { items, customer: { email: `buyer-${randomUUID()}@example.com` }, ...extra }), 'starting a checkout');
}

export function complete(h: Harness, id: string, extra: Record<string, unknown> = {}): Promise<Outcome> {
  return visitor(h).call('payments.checkouts.complete', { id, card: CARD, ...extra });
}

export interface AccountWallet {
  balance: Money;
  row: Money;
  paused: boolean;
  topUpLimit: { daily: Money; usedToday: Money };
}

export async function wallet(h: Harness): Promise<AccountWallet> {
  const view = ok<{ account: AccountWallet | null }>(await rest(h, OWNER, null).call('wallet.get', {}), 'reading the Wallet');
  if (!view.account) throw new Error('the Owner sees no Account Wallet');
  return view.account;
}

export function topUp(h: Harness, amount: Money, operationId?: string): Promise<Outcome> {
  return rest(h, OWNER, null).call('wallet.topups.create', { amount }, operationId === undefined ? {} : { operationId });
}

export function chargesSince(h: Harness, before: number): { id: string; amountMicros: number; customer: string }[] {
  return h.fakes.payments.sent.slice(before);
}

export async function otherSubAccountsMoneyIsMissing(h: Harness): Promise<void> {
  const { invoice, payment } = await paidInvoice(h);
  const birch = rest(h, OWNER, 'Birch');
  for (const [tool, input] of [
    ['payments.invoices.pdf', { id: invoice.id }],
    ['payments.invoices.void', { id: invoice.id }],
    ['payments.invoices.record-payment', { id: invoice.id, amount: usd(1), method: 'cash' }],
    ['payments.refunds.create', { paymentId: payment.id }],
  ] as const) {
    const outcome = await birch.call(tool, input);
    must(code(outcome) === 'not_found', `${tool} from Birch on Acme's ${tool.includes('refund') ? 'payment' : 'invoice'}: ${said(outcome)}`);
  }
  const after = await readInvoice(h, invoice.id);
  must(after.amountRefunded.amountMicros === 0 && after.status === 'paid', `Acme's invoice changed: ${JSON.stringify(after)}`);
}

export async function visitorPaysOnlyItsOwnInvoice(h: Harness): Promise<void> {
  const mine = await sentInvoice(h);
  const theirs = await sentInvoice(h);
  const before = h.fakes.payments.sent.length;
  const outcome = await visitor(h).call('payments.invoices.pay', { token: tokenOf(mine.invoice.payUrl), id: theirs.invoice.id, card: CARD });
  const after = await readInvoice(h, theirs.invoice.id);
  must(after.amountPaid.amountMicros === DEPOSIT, `the visitor paid another invoice by its id: ${said(outcome)}`);
  if (outcome.ok) {
    const paidMine = (await readInvoice(h, mine.invoice.id)).amountPaid.amountMicros;
    must(h.fakes.payments.sent.length - before === 1 && paidMine > DEPOSIT, 'one charge, on the invoice of the token');
  }
}

export async function renewalAppliesOnce(h: Harness): Promise<void> {
  const account = await payAccount(h);
  const c = await contact(h);
  const card = ok<{ id: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree to future charges.' }), 'saving a card');
  const p = await product(h, { monthly: usd(19) });
  const { subscription } = ok<{ subscription: { id: string } }>(
    await rest(h).call('payments.subscriptions.create', { contactId: c.id, priceId: monthly(p).id, paymentMethodId: card.id }),
    'starting a subscription',
  );
  const periodEnd = async () =>
    (await h.pools.admin.query<{ end: Date }>('SELECT current_period_end AS end FROM payments.subscriptions WHERE id = $1', [subscription.id])).rows[0]?.end.getTime() ?? 0;
  const start = await periodEnd();
  const event = signed({ type: 'subscription.renewed', data: { subscriptionId: subscription.id } });
  for (let i = 0; i < 3; i++) await deliverRaw(h, account.id, event.payload, event.signature);
  const moved = Math.round((await periodEnd() - start) / 86_400_000);
  must(moved >= 28 && moved <= 31, `three deliveries of one renewal event moved the period end by ${moved} days`);
}

export async function couponLimitHolds(h: Harness): Promise<void> {
  await payAccount(h);
  const p = await product(h);
  const codeName = `ONCE${randomUUID().slice(0, 8).toUpperCase()}`;
  ok(await rest(h).call('payments.coupons.create', { code: codeName, percentOffBps: 5000, maxRedemptions: 1 }), 'adding the coupon');
  const a = await checkout(h, [{ priceId: oneTime(p).id }], { couponCode: codeName });
  const b = await checkout(h, [{ priceId: oneTime(p).id }], { couponCode: codeName });
  const results = await Promise.all([complete(h, a.id), complete(h, b.id)]);
  const discounted = results.filter((r) => r.ok && (r.data as { order: { discount: Money } | null }).order?.discount.amountMicros !== 0).length;
  must(discounted <= 1, `a coupon limited to one use was taken off ${discounted} orders: ${results.map(said).join(' | ')}`);
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT redemptions AS n FROM payments.coupons WHERE code = $1', [codeName]);
  must((rows[0]?.n ?? 0) <= 1, `the coupon counts ${rows[0]?.n} uses`);
}
