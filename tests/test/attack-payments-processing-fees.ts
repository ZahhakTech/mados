// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { CARD, OWNER, ok, payAccount, rest, tokenOf, visitor, type Money } from './attack-payments.ts';
import { person, type Person } from './attack-payments-lifecycle.ts';

export const FEE_GET = 'payments.processing-fees.get';
export const FEE_UPDATE = 'payments.processing-fees.update';

export interface Terms {
  on: boolean;
  basisPoints: number;
  flat: Money | null;
  methods: string[];
}
export interface FeeRow extends Terms {
  paymentAccountId: string;
  label: string | null;
  provider: string;
  offers: string[];
}
export type Shown = { basisPoints: number; flat: Money | null; methods: string[]; onDueNow: Money } | null;

export const usdMicros = (micros: number): Money => ({ amountMicros: micros, currency: 'USD' });
export const money = (micros: number, currency: string): Money => ({ amountMicros: micros, currency });
export const micros = (m: Money | null | undefined): number | null => (m ? m.amountMicros : null);

export const owner = (h: Harness, subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);

export async function accountIdOf(h: Harness, subAccount = 'Acme'): Promise<string> {
  return (await payAccount(h, subAccount)).id;
}

export async function setFee(h: Harness, terms: Partial<Terms>, subAccount = 'Acme', accountId?: string): Promise<FeeRow> {
  const id = accountId ?? (await accountIdOf(h, subAccount));
  const whole: Terms = { on: true, basisPoints: 0, flat: null, methods: ['card'], ...terms };
  return ok<{ fee: FeeRow }>(await owner(h, subAccount).call(FEE_UPDATE, { paymentAccountId: id, ...whole }), `setting ${subAccount}'s fee to ${JSON.stringify(whole)}`).fee;
}
export const feeOff = (h: Harness, subAccount = 'Acme', accountId?: string): Promise<FeeRow> => setFee(h, { on: false }, subAccount, accountId);

export function payer(h: Harness, subAccount = 'Acme'): Promise<Person> {
  return person(h, 'Margot', `Fairweather-${randomUUID().slice(0, 4)}`, subAccount);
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

export async function invoiceOf(h: Harness, amount: Money, extra: Record<string, unknown> = {}, subAccount = 'Acme', description = 'Root canal treatment'): Promise<Invoice> {
  await payAccount(h, subAccount);
  const who = await payer(h, subAccount);
  const d = owner(h, subAccount);
  const draft = ok<Invoice>(await d.call('payments.invoices.create', { contactId: who.id, lines: [{ description, unitAmount: amount, quantity: 1 }], ...extra }), `drafting an invoice of ${JSON.stringify(amount)}`);
  const sent = ok<{ invoices: { invoice: Invoice }[] }>(await d.call('payments.invoices.send', { ids: [draft.id], channels: ['email'] }), 'sending it').invoices[0]?.invoice;
  if (!sent) throw new Error('the send answered no invoice');
  return sent;
}

export interface InvoicePage {
  invoice: { status: string; currency: string; amountDue: Money; amountPaid: Money; dueNow: Money };
  processingFee: Shown;
  fieldsUrl: string | null;
}
export async function pageOf(h: Harness, invoice: Invoice, subAccount = 'Acme'): Promise<InvoicePage> {
  return ok<InvoicePage>(await visitor(h, subAccount).call('payments.invoice-pages.get', { token: tokenOf(invoice.payUrl) }), `opening invoice ${invoice.number}'s pay page`);
}

export function payOnPage(h: Harness, invoice: Invoice, confirmFee: Money | null, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<Outcome> {
  return visitor(h, subAccount).call('payments.invoices.pay', { token: tokenOf(invoice.payUrl), card: CARD, ...(confirmFee === null ? {} : { confirmFee }), ...extra });
}

export interface Paid {
  invoice: Invoice;
  payment: { id: string; amount: Money; fee: Money; tip: Money; refunded: Money; status: string; providerPaymentId: string | null; paymentAccountId: string | null; method: string };
}

export async function payAsShown(h: Harness, invoice: Invoice, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<Paid> {
  const page = await pageOf(h, invoice, subAccount);
  const fee = page.processingFee && page.processingFee.onDueNow.amountMicros > 0 ? page.processingFee.onDueNow : null;
  return ok<Paid>(await payOnPage(h, invoice, fee, extra, subAccount), `paying invoice ${invoice.number} as its page shows`);
}

export const chargedSince = (h: Harness, mark: number): number[] => h.fakes.payments.sent.slice(mark).map((c) => c.amountMicros);
export const refundedSince = (h: Harness, mark: number): number[] => h.fakes.payments.refunds.slice(mark).map((r) => r.amountMicros);

export interface PaymentRead {
  amount: Money;
  fee: Money;
  refunded: Money;
  refundable: Money;
  status: string;
}
export async function paymentRead(h: Harness, id: string, subAccount = 'Acme'): Promise<PaymentRead> {
  return ok<PaymentRead>(await owner(h, subAccount).call('payments.payments.get', { id }), 'reading the payment back');
}
export async function invoiceRead(h: Harness, id: string, subAccount = 'Acme'): Promise<Invoice> {
  const found = ok<{ invoices: Invoice[] }>(await owner(h, subAccount).call('payments.invoices.list', { limit: 200 }), 'listing invoices').invoices.find((i) => i.id === id);
  if (!found) throw new Error(`invoice ${id} is not listed`);
  return found;
}

export async function feeColumns(h: Harness, paymentId: string): Promise<{ amount: number; fee: number; feeRefunded: number; refunded: number }> {
  const { rows } = await h.pools.admin.query<{ amount_micros: string; fee_micros: string; fee_refunded_micros: string; refunded_micros: string }>(
    'SELECT amount_micros, fee_micros, fee_refunded_micros, refunded_micros FROM payments.payments WHERE id = $1',
    [paymentId],
  );
  const r = rows[0];
  return { amount: Number(r?.amount_micros ?? -1), fee: Number(r?.fee_micros ?? -1), feeRefunded: Number(r?.fee_refunded_micros ?? -1), refunded: Number(r?.refunded_micros ?? -1) };
}

export async function paymentsOfInvoice(h: Harness, invoiceId: string): Promise<{ status: string; amount: number; fee: number }[]> {
  const { rows } = await h.pools.admin.query<{ status: string; amount_micros: string; fee_micros: string }>('SELECT status, amount_micros, fee_micros FROM payments.payments WHERE invoice_id = $1 ORDER BY created_at, id', [invoiceId]);
  return rows.map((r) => ({ status: r.status, amount: Number(r.amount_micros), fee: Number(r.fee_micros) }));
}
