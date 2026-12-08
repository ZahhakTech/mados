// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BootOptions, Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, bootPayments, code, deliver, monthly, must, ok, payAccount, rest, said, tokenOf, topUp, usd, visitor, type Invoice, type Money, type Payment, type PaymentAccount, type Product } from './attack-payments.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const AGREEMENT = 'I agree that Acme may charge this card for my plan and invoices.';

export async function bootLifecycle(options: Omit<BootOptions, 'tools'> = {}): Promise<Harness> {
  const h = await bootPayments({ engine: true, ...options });
  ok(await topUp(h, usd(200)), 'topping up the Wallet');
  await payAccount(h);
  return h;
}

export interface Person {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
}

export async function person(h: Harness, firstName: string, lastName: string, subAccount = 'Acme'): Promise<Person> {
  const email = `${firstName}.${lastName}.${randomUUID().slice(0, 6)}@example.com`.toLowerCase();
  const { id } = ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`);
  return { id, email, firstName, lastName };
}

export interface Card {
  id: string;
  contactId: string;
  paymentAccountId: string;
  removedAt: string | null;
}

export async function saveCard(h: Harness, contactId: string, subAccount = 'Acme'): Promise<Card> {
  await payAccount(h, subAccount);
  return ok<Card>(await rest(h, OWNER, subAccount).call('payments.cards.save', { contactId, card: CARD, agreement: AGREEMENT }), 'saving a card');
}

let made = 0;
const PLANS = ['Garden care plan', 'Studio membership', 'Hygiene plan', 'Pool service plan', 'Bookkeeping retainer', 'Lawn treatment plan', 'Coaching membership', 'Window cleaning plan'];

export async function plan(h: Harness, prices: Record<string, unknown>[], subAccount = 'Acme', name?: string): Promise<Product> {
  const n = made++;
  const label = name ?? `${PLANS[n % PLANS.length]}${n >= PLANS.length ? ` ${String.fromCharCode(65 + Math.floor(n / PLANS.length))}` : ''}`;
  return ok<Product>(await rest(h, OWNER, subAccount).call('payments.products.create', { name: label, prices }), `adding ${label}`);
}

export const everyMonth = (amount: Money) => ({ amount, recurring: { interval: 'month', every: 1 } });

export interface Sub {
  id: string;
  contactId: string;
  priceId: string;
  quantity: number;
  status: string;
  paymentAccountId: string;
  paymentMethodId: string | null;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  resumesOn: string | null;
  couponCode: string | null;
  scheduledChange: { priceId: string; quantity: number; at: string } | null;
}

export async function subscribe(
  h: Harness,
  who: Person,
  dollars: number,
  extra: Record<string, unknown> = {},
): Promise<{ subscription: Sub; payment: Payment | null; card: Card; product: Product }> {
  const card = await saveCard(h, who.id);
  const p = await plan(h, [everyMonth(usd(dollars))]);
  const out = ok<{ subscription: Sub; payment: Payment | null }>(
    await rest(h).call('payments.subscriptions.create', { contactId: who.id, priceId: monthly(p).id, paymentMethodId: card.id, ...extra }),
    `starting ${who.firstName}'s subscription`,
  );
  return { ...out, card, product: p };
}

export async function readSub(h: Harness, id: string, subAccount = 'Acme'): Promise<Sub> {
  const found = ok<{ subscriptions: Sub[] }>(await rest(h, OWNER, subAccount).call('payments.subscriptions.list', { limit: 200 }), 'listing subscriptions').subscriptions.find((s) => s.id === id);
  if (!found) throw new Error(`the subscription ${id} is not listed`);
  return found;
}

export async function passPeriodEnd(h: Harness, id: string): Promise<void> {
  const s = await readSub(h, id);
  await h.clock.advance(Math.max(Date.parse(s.currentPeriodEnd) - h.clock.now(), 0) + HOUR);
}

export interface Txn {
  id: string;
  kind: string;
  amount: Money;
  status: string;
  method: string;
  contactId: string | null;
  invoiceId: string | null;
  subscriptionId: string | null;
  paymentAccountId: string | null;
}

export async function transactionsOf(h: Harness, contactId: string, subAccount = 'Acme'): Promise<Txn[]> {
  return ok<{ transactions: Txn[] }>(await rest(h, OWNER, subAccount).call('payments.transactions.list', { contactId, limit: 200 }), "listing the Contact's transactions").transactions;
}

export function declineFor(h: Harness, contactId: string, times = 1): () => void {
  const fake = h.fakes.payments;
  const original = fake.charge.bind(fake);
  let left = times;
  fake.charge = async (charge) => {
    if (charge.customer === contactId && left > 0) {
      left--;
      fake.failNext({ code: 'card_declined', message: 'Your card was declined.' });
    }
    return original(charge);
  };
  return () => {
    fake.charge = original;
  };
}

export function chargesOf(h: Harness, contactId: string) {
  return h.fakes.payments.sent.filter((c) => c.customer === contactId);
}

export function providerOfCharge(h: Harness, chargeId: string): string {
  const charge = h.fakes.payments.sent.find((c) => c.id === chargeId);
  return charge?.idempotencyKey?.split(':')[0] ?? 'unknown';
}

export async function sendInvoice(h: Harness, who: Person, lines: [string, number, number?][], extra: Record<string, unknown> = {}): Promise<Invoice> {
  await payAccount(h);
  const d = rest(h);
  const draft = ok<Invoice>(
    await d.call('payments.invoices.create', { contactId: who.id, lines: lines.map(([description, dollars, quantity]) => ({ description, unitAmount: usd(dollars), quantity: quantity ?? 1 })), ...extra }),
    `drafting ${who.firstName}'s invoice`,
  );
  const sent = ok<{ invoices: { invoice: Invoice }[] }>(await d.call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), `sending ${who.firstName}'s invoice`);
  const one = sent.invoices[0]?.invoice;
  if (!one) throw new Error('the send answered no invoice');
  return one;
}

export async function payInvoice(h: Harness, invoice: Invoice, amount?: Money): Promise<{ invoice: Invoice; payment: Payment }> {
  return ok<{ invoice: Invoice; payment: Payment }>(
    await visitor(h).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...(amount ? { amount } : {}) }),
    `paying invoice ${invoice.number}`,
  );
}

export function emailsTo(h: Harness, to: string, since = 0) {
  return h.fakes.email.sent.slice(since).filter((m) => m.to.includes(to));
}

export async function tablesHolding(h: Harness, text: string): Promise<string[]> {
  const { rows: tables } = await h.pools.admin.query<{ s: string; t: string }>(
    "SELECT table_schema AS s, table_name AS t FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')",
  );
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const hits: string[] = [];
  for (const { s, t } of tables) {
    const { rows } = await h.pools.admin.query(`SELECT 1 FROM ${quote(s)}.${quote(t)} x WHERE x::text ILIKE $1 LIMIT 1`, [`%${text}%`]);
    if (rows.length > 0) hits.push(`${s}.${t}`);
  }
  return hits.sort();
}

export async function secondAccountAsDefault(h: Harness, subAccount = 'Acme'): Promise<PaymentAccount> {
  const { account } = ok<{ account: PaymentAccount }>(await rest(h, OWNER, subAccount).call('payments.accounts.connect', { provider: 'fake-b' }), 'connecting the second provider');
  ok(await deliver(h, account.id, { type: 'account.updated', data: { ready: true, requirements: [], lossesCarriedBy: 'provider' } }, 'fake-b'), 'its ready event');
  ok(await rest(h, OWNER, subAccount).call('payments.accounts.set-default', { id: account.id }), 'making it the default');
  return account;
}

export async function refundGoesBackWhereItWasTaken(h: Harness): Promise<void> {
  const rosalind = await person(h, 'Rosalind', 'Achterberg');
  const invoice = await sendInvoice(h, rosalind, [['Kitchen refit, first stage', 480]]);
  const { payment } = await payInvoice(h, invoice);
  const second = await secondAccountAsDefault(h);
  const refundsBefore = h.fakes.payments.refunds.length;
  const out = ok<{ refund: { paymentAccountId: string | null; amount: Money }; payment: Payment }>(await rest(h).call('payments.refunds.create', { paymentId: payment.id, amount: usd(80) }), 'refunding 80 USD');
  const made = h.fakes.payments.refunds.slice(refundsBefore);
  must(made.length === 1 && made[0]?.amountMicros === 80_000_000, `the provider made ${JSON.stringify(made)} for one refund of 80 USD`);
  must(made[0]?.chargeId === payment.providerPaymentId, `the refund went to charge ${made[0]?.chargeId}, not the payment's own ${payment.providerPaymentId}`);
  must(out.refund.paymentAccountId === payment.paymentAccountId && out.refund.paymentAccountId !== second.id, `the refund names Payment account ${out.refund.paymentAccountId}, the payment was taken on ${payment.paymentAccountId} (the default is now ${second.id})`);
  must(providerOfCharge(h, made[0]?.chargeId ?? '') === 'fake', `the refund went through provider ${providerOfCharge(h, made[0]?.chargeId ?? '')}`);
}

export async function partialsNeverPassThePayment(h: Harness): Promise<void> {
  const ingrid = await person(h, 'Ingrid', 'Vasquez');
  const invoice = await sendInvoice(h, ingrid, [['Annual boiler service', 150]]);
  const { payment } = await payInvoice(h, invoice);
  const before = h.fakes.payments.refunds.length;
  const outcomes: Outcome[] = await Promise.all([usd(90), usd(90), usd(90)].map((amount) => rest(h).call('payments.refunds.create', { paymentId: payment.id, amount })));
  const made = h.fakes.payments.refunds.slice(before).reduce((sum, r) => sum + r.amountMicros, 0);
  must(made <= 150_000_000, `the provider refunded ${made / 1e6} USD of a 150 USD payment (${outcomes.map(code).join(', ')})`);
  const okCount = outcomes.filter((o) => o.ok).length;
  must(okCount === 1, `${okCount} of three 90 USD refunds of a 150 USD payment succeeded: ${outcomes.map(said).join(' | ')}`);
  const read = ok<{ refunded: Money; amount: Money }>(await rest(h).call('payments.payments.get', { id: payment.id }), 'reading the payment back');
  must(read.refunded.amountMicros === 90_000_000, `the payment reads ${read.refunded.amountMicros / 1e6} USD refunded after one 90 USD refund`);
}
