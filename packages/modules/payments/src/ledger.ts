// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, uuidv7, type ToolContext } from '@mados/tools';
import { json, lockKey, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { type AccountRow, type Deps, contactInfo, dbOf, invalid, logRow, num, one, providerOf, rows, sendToContact, snap } from './common.ts';
import { format } from './money.ts';
import { orderReceipt } from './order-receipt.ts';
import { refundFeeShare } from './processing-fees.ts';
import { receiptReviewLine } from './product-reviews.ts';
import { askProvider, type ChargeRequest, type FoundCharge, type FoundRefund, IDEMPOTENCY_WINDOW_MS, type PayerCheck, type PaymentMethodKind, type PaymentProvider } from './providers.ts';
import { type PaymentRow, type RefundRow, invoiceRow, paymentRow, unanswered } from './store.ts';

export type ChargedPayment = PaymentRow & { check: PayerCheck | null; held: boolean; again?: true };

const CARD_METHODS: readonly string[] = ['card', 'apple-pay', 'google-pay'];

export interface ChargeInput {
  place: Place;
  account: AccountRow;
  amountMicros: number;
  currency: string;
  method: PaymentMethodKind;
  card?: string;
  savedToken?: string;
  keepCard?: { setupId: string };
  contactId: string | null;
  customer: string;
  description: string;
  invoiceId?: string | null;
  orderId?: string | null;
  subscriptionId?: string | null;
  checkoutId?: string | null;
  taxMicros?: number;
  tipMicros?: number;
  feeMicros?: number;
  path: string;
  key?: string;
  idempotencyKey?: string;
}

export function providerUnknown(cause: unknown): ToolError {
  return new ToolError({
    code: 'operation_in_progress',
    message: `The payment provider has not answered yet${cause instanceof Error ? ` (${cause.message})` : ''}. Retry with the same operation_id: it answers the same payment or refund, never a second one.`,
    retryAfterSeconds: 60,
  });
}

export async function lockProviderKey(db: ClientBase, paymentAccountId: string, key: string): Promise<void> {
  await lockKey(db, 'payments.provider-key', paymentAccountId, key);
}

export async function keyedPayment(db: ClientBase, place: Place, paymentAccountId: string, key: string): Promise<PaymentRow | null> {
  return (
    (await one<PaymentRow>(
      db,
      'SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_key = $4 AND deleted_at IS NULL FOR UPDATE',
      [place.subAccountId, place.accountId, paymentAccountId, key],
    )) ?? null
  );
}

export async function charge(context: ToolContext, deps: Deps, input: ChargeInput): Promise<ChargedPayment> {
  const db = dbOf(context);
  const provider = providerOf(deps, input.account.provider);
  const key = input.idempotencyKey ?? `${context.operationId ?? uuidv7()}:${input.key ?? 'charge'}`;
  const request: ChargeRequest = {
    providerAccountId: input.account.provider_account_id,
    amountMicros: input.amountMicros,
    currency: input.currency,
    method: input.method,
    ...(input.card === undefined ? {} : { card: input.card }),
    ...(input.savedToken === undefined ? {} : { savedToken: input.savedToken }),
    ...(input.keepCard === undefined || input.card === undefined ? {} : { keepCard: input.keepCard }),
    customer: input.customer,
    description: input.description,
    subAccountId: input.place.subAccountId,
    idempotencyKey: key,
  };
  await lockProviderKey(db, input.account.id, key);
  const earlier = await keyedPayment(db, input.place, input.account.id, key);
  if (earlier) return chargedBefore(context, input, earlier, provider, request);
  await context.costs({ amountMicros: input.amountMicros, currency: input.currency, description: input.description });
  const answer = await askProvider(() => provider.charge(request));
  if (answer.outcome === 'declined') throw invalid(input.path, `The payment was refused: ${answer.refusal.message}`);
  const row = await record(context, {
    place: input.place,
    providerPaymentId: answer.outcome === 'done' ? answer.value.id : null,
    providerKey: key,
    paymentAccountId: input.account.id,
    amountMicros: input.amountMicros,
    currency: input.currency,
    method: input.method,
    status: answer.outcome === 'done' && answer.value.status !== 'action_required' ? answer.value.status : 'processing',
    contactId: input.contactId,
    invoiceId: input.invoiceId ?? null,
    orderId: input.orderId ?? null,
    subscriptionId: input.subscriptionId ?? null,
    checkoutId: input.checkoutId ?? null,
    note: null,
    taxMicros: input.taxMicros ?? 0,
    tipMicros: input.tipMicros ?? 0,
    feeMicros: input.feeMicros ?? 0,
  });
  const check = answer.outcome === 'done' && answer.value.status === 'action_required' ? answer.value.check : null;
  if (check !== null && input.savedToken !== undefined) await askPayer(context, db, input.place, row, check, input.description);
  return { ...row, check, held: check !== null };
}

async function askPayer(context: ToolContext, db: ClientBase, place: Place, payment: PaymentRow, check: PayerCheck, what: string): Promise<void> {
  if (payment.contact_id === null) return;
  const contact = await contactInfo(db, place, payment.contact_id);
  if (!contact?.email) return;
  const amount = format(num(payment.amount_micros), payment.currency);
  try {
    await sendToContact(context, {
      contactId: contact.id,
      channel: 'email',
      to: contact.email,
      subject: `Confirm your payment of ${amount}`,
      body: `Your bank asks you to confirm a payment of ${amount} (${what}) before it goes through. Nothing has been taken yet. Confirm it here: ${check.url}`,
      action: { label: 'Confirm the payment', url: check.url },
      key: `check-${payment.id}`,
    });
  } catch {
  }
}

function foundWord(found: FoundCharge): { id: string; status: 'processing' | 'succeeded' | 'failed'; reason: string | null } {
  if (found.status === 'failed') return { id: found.id, status: 'failed', reason: found.reason };
  return { id: found.id, status: found.status === 'succeeded' ? 'succeeded' : 'processing', reason: null };
}

export async function providerWord(provider: PaymentProvider, account: AccountRow, payment: PaymentRow, by: 'id' | 'key' = 'id'): Promise<FoundCharge | null> {
  if (!provider.findCharge || payment.provider_key === null || (by === 'id' && payment.provider_payment_id === null)) return null;
  return provider.findCharge({ providerAccountId: account.provider_account_id, idempotencyKey: payment.provider_key, ...(by === 'id' && payment.provider_payment_id !== null ? { paymentId: payment.provider_payment_id } : {}) });
}

export async function callOff(context: ToolContext, deps: Deps, place: Place, account: AccountRow, payment: PaymentRow, reason: string): Promise<PaymentRow | null> {
  const provider = providerOf(deps, account.provider);
  if (!provider.cancelCharge || payment.provider_payment_id === null || payment.status !== 'processing') return null;
  const found = await provider.cancelCharge({ providerAccountId: account.provider_account_id, paymentId: payment.provider_payment_id }).catch(() => null);
  if (found === null || found.status === 'processing' || found.status === 'action_required') return null;
  return settleCharge(context, place, payment, found.id, found.status, found.status === 'failed' ? reason : null);
}

async function chargedBefore(context: ToolContext, input: ChargeInput, earlier: PaymentRow, provider: PaymentProvider, request: ChargeRequest): Promise<ChargedPayment> {
  const same =
    earlier.invoice_id === (input.invoiceId ?? null) &&
    earlier.checkout_id === (input.checkoutId ?? null) &&
    earlier.contact_id === input.contactId &&
    num(earlier.amount_micros) === input.amountMicros &&
    earlier.currency === input.currency;
  if (input.idempotencyKey === undefined && !same) throw new ToolError({ code: 'operation_conflict', message: 'That operation id was already used for another payment. Send a new one.' });
  if (earlier.status === 'failed') throw invalid(input.path, `The payment was refused: ${earlier.failure ?? 'the provider refused it'}`);
  if (earlier.duplicate) throw invalid(input.path, 'The payment the provider took for this was refunded, because nothing it paid for was recorded. Pay again.');
  const as = (row: PaymentRow, check: PayerCheck | null = null, held = false): ChargedPayment => ({ ...row, check, held, again: true });
  if (earlier.status !== 'processing' || earlier.checkout_id !== null) return as(earlier);
  if (!unanswered(earlier)) {
    if (!CARD_METHODS.includes(earlier.method)) return as(earlier);
    const found = await providerWord(provider, input.account, earlier).catch(() => null);
    if (found === null || found.status === 'action_required') return as(earlier, found?.check ?? null, true);
    const word = foundWord(found);
    const settled = await settleCharge(context, input.place, earlier, word.id, word.status, word.reason);
    if (settled.status === 'failed') throw invalid(input.path, `The payment was refused: ${settled.failure ?? 'the provider refused it'}`);
    return as(settled);
  }
  const answer = await askProvider(() => provider.charge({ ...request, amountMicros: num(earlier.amount_micros), currency: earlier.currency }));
  if (answer.outcome === 'unknown') return as(earlier);
  if (answer.outcome === 'declined') {
    await settleCharge(context, input.place, earlier, null, 'failed', answer.refusal.message);
    throw invalid(input.path, `The payment was refused: ${answer.refusal.message}`);
  }
  if (answer.value.status === 'action_required') return as(await settleCharge(context, input.place, earlier, answer.value.id, 'processing', null), answer.value.check, true);
  return as(await settleCharge(context, input.place, earlier, answer.value.id, answer.value.status, null));
}

export async function settleCharge(
  context: ToolContext,
  place: Place,
  payment: PaymentRow,
  providerPaymentId: string | null,
  status: 'processing' | 'succeeded' | 'failed',
  reason: string | null,
): Promise<PaymentRow> {
  const db = dbOf(context);
  const failure = status === 'failed' ? (reason ?? 'The payment failed.') : null;
  const before = await snap(db, 'payment', place, payment.id);
  await db.query(
    'UPDATE payments.payments SET provider_payment_id = COALESCE(provider_payment_id, $4), status = $5, failure = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
    [place.subAccountId, place.accountId, payment.id, providerPaymentId, status, failure],
  );
  await logRow(context, 'payment', place, payment.id, before);
  const after = await paymentRow(db, place, payment.id);
  if (!after) throw new Error('the payment vanished');
  if (status === 'processing') return after;
  settledEvent(context, place, after, status, failure);
  if (status === 'succeeded') await succeededEvent(context, place, after);
  const amount = format(num(payment.amount_micros), payment.currency);
  const part = invoiceShare(payment);
  if (payment.invoice_id && !payment.duplicate) await applyToInvoice(context, place, payment.invoice_id, status === 'succeeded' ? { processing: -part, paid: part } : { processing: -part });
  if (status === 'failed') {
    context.activity.event({
      type: 'payments.needs-attention',
      schemaVersion: 1,
      subAccountId: place.subAccountId,
      data: { paymentId: payment.id, message: `A payment of ${amount} failed: ${sentenceEnd(reason ?? 'the provider gave no reason')}` },
    });
  }
  return after;
}

const sentenceEnd = (reason: string): string => (/[.!?]$/.test(reason.trim()) ? reason.trim() : `${reason.trim()}.`);

export function settledEvent(context: ToolContext, place: Place, payment: PaymentRow, status: 'succeeded' | 'failed', reason: string | null): void {
  context.activity.event({
    type: 'payments.payment.settled',
    schemaVersion: 1,
    subAccountId: place.subAccountId,
    recordKind: 'payment',
    recordId: payment.id,
    data: { paymentId: payment.id, contactId: payment.contact_id, status, reason },
  });
}

export interface RecordInput {
  place: Place;
  providerPaymentId: string | null;
  providerKey?: string | null;
  paymentAccountId: string | null;
  amountMicros: number;
  currency: string;
  method: string;
  status: 'processing' | 'succeeded' | 'failed';
  contactId: string | null;
  invoiceId: string | null;
  orderId: string | null;
  subscriptionId: string | null;
  checkoutId: string | null;
  note: string | null;
  giftCardId?: string | null;
  duplicate?: boolean;
  taxMicros?: number;
  paidAt?: Date;
  tipMicros?: number;
  feeMicros?: number;
}

export async function record(context: ToolContext, input: RecordInput): Promise<PaymentRow> {
  const db = dbOf(context);
  const id = uuidv7();
  await db.query(
    `INSERT INTO payments.payments (sub_account_id, account_id, id, provider_payment_id, payment_account_id, amount_micros, currency, method, status, note,
       contact_id, invoice_id, order_id, subscription_id, checkout_id, gift_card_id, duplicate, created_at, provider_key, tax_micros, tip_micros, fee_micros)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
       -- A payment of a subscription's own invoice (a proration, payments 0080) is that subscription's, whoever pays it and how.
       coalesce($14::uuid, (SELECT i.subscription_id FROM payments.invoices i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $12::uuid)),
       $15, $16, $17, $18, $19, $20, $21, $22)`,
    [
      input.place.subAccountId,
      input.place.accountId,
      id,
      input.providerPaymentId,
      input.paymentAccountId,
      input.amountMicros,
      input.currency,
      input.method,
      input.status,
      input.note,
      input.contactId,
      input.invoiceId,
      input.orderId,
      input.subscriptionId,
      input.checkoutId,
      input.giftCardId ?? null,
      input.duplicate ?? false,
      input.paidAt ?? new Date(context.now()),
      input.providerKey ?? null,
      input.taxMicros ?? 0,
      input.tipMicros ?? 0,
      input.feeMicros ?? 0,
    ],
  );
  await logRow(context, 'payment', input.place, id, null);
  const row = await paymentRow(db, input.place, id);
  if (!row) throw new Error('the payment vanished');
  if (row.status === 'succeeded') await succeededEvent(context, input.place, row);
  return row;
}

export async function succeededEvent(context: ToolContext, place: Place, payment: PaymentRow): Promise<void> {
  const invoice =
    payment.invoice_id === null
      ? undefined
      : await one<{ opportunity_id: string | null }>(dbOf(context), 'SELECT opportunity_id FROM payments.invoices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, payment.invoice_id]);
  context.activity.event({
    type: 'payments.payment.succeeded',
    schemaVersion: 1,
    subAccountId: place.subAccountId,
    recordKind: 'payment',
    recordId: payment.id,
    data: { paymentId: payment.id, contactId: payment.contact_id, amountMicros: Number(payment.amount_micros), currency: payment.currency, paidAt: payment.created_at.toISOString(), opportunityId: invoice?.opportunity_id ?? null },
  });
}

export async function applyToInvoice(
  context: ToolContext,
  place: Place,
  invoiceId: string,
  change: { paid?: number; processing?: number; refunded?: number },
): Promise<void> {
  const db = dbOf(context);
  const before = await snap(db, 'invoice', place, invoiceId, { lock: true });
  if (!before) return;
  await db.query(
    `UPDATE payments.invoices SET paid_micros = paid_micros + $4, processing_micros = processing_micros + $5, refunded_micros = refunded_micros + $6, version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, invoiceId, change.paid ?? 0, change.processing ?? 0, change.refunded ?? 0],
  );
  const after = await logRow(context, 'invoice', place, invoiceId, before);
  const paidOf = (v: Record<string, unknown>) => Number(v['paid_micros'] ?? 0) >= Number(v['total_micros'] ?? 0) && Number(v['total_micros'] ?? 0) > 0;
  const paidNow = Number(after.value['paid_micros'] ?? 0) - Number(before.value['paid_micros'] ?? 0);
  if (paidNow > 0 && !paidOf(after.value)) await invoiceEvent(context, place, 'payments.invoice.partly-paid', invoiceId, after.value, { amountPaid: paidNow });
  if (!paidOf(before.value) && paidOf(after.value)) {
    const lines = Array.isArray(after.value['lines']) ? (after.value['lines'] as { priceId?: unknown }[]) : [];
    const productIds = await productsOfPrices(db, place, lines.flatMap((l) => (typeof l.priceId === 'string' ? [l.priceId] : [])));
    context.activity.event({
      type: 'payments.invoice.paid',
      schemaVersion: 1,
      recordKind: 'invoice',
      recordId: invoiceId,
      data: json({ invoiceId, contactId: after.value['contact_id'] ?? null, amount: Number(after.value['total_micros']), currency: after.value['currency'] ?? null, productIds, productId: productIds }),
    });
  }
}

export async function invoiceEvent(
  context: ToolContext,
  place: Place,
  type: 'payments.invoice.sent' | 'payments.invoice.partly-paid' | 'payments.invoice.overdue' | 'payments.invoice.voided' | 'payments.invoice.viewed',
  invoiceId: string,
  value: Record<string, unknown>,
  extra: Record<string, string | number | null> = {},
): Promise<void> {
  const total = Number(value['total_micros'] ?? 0);
  const due = Math.max(0, total - Number(value['paid_micros'] ?? 0) - Number(value['processing_micros'] ?? 0));
  const lines = Array.isArray(value['lines']) ? (value['lines'] as { priceId?: unknown }[]) : [];
  const productIds = await productsOfPrices(dbOf(context), place, lines.flatMap((l) => (typeof l.priceId === 'string' ? [l.priceId] : [])));
  context.activity.event({
    type,
    schemaVersion: 1,
    recordKind: 'invoice',
    recordId: invoiceId,
    data: json({ invoiceId, contactId: value['contact_id'] ?? null, amount: total, amountDue: due, currency: value['currency'] ?? null, productIds, ...extra }),
  });
}

export async function productsOfPrices(db: ClientBase, place: Place, priceIds: readonly string[]): Promise<string[]> {
  if (priceIds.length === 0) return [];
  const found = await rows<{ product_id: string }>(db, 'SELECT DISTINCT product_id FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY product_id', [
    place.subAccountId,
    place.accountId,
    [...new Set(priceIds)],
  ]);
  return found.map((r) => r.product_id);
}

async function backOnGiftCard(context: ToolContext, place: Place, payment: PaymentRow, amountMicros: number): Promise<void> {
  const db = dbOf(context);
  const card = payment.gift_card_id
    ? await one<{ id: string; currency: string }>(db, 'SELECT id, currency FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        payment.gift_card_id,
      ])
    : undefined;
  if (!card || card.currency !== payment.currency) throw invalid('paymentId', 'This payment came off a gift card that is no longer here, so there is nowhere to put the refund back.');
  const before = await snap(db, 'gift-card', place, card.id);
  await db.query('UPDATE payments.gift_cards SET balance_micros = balance_micros + $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    card.id,
    amountMicros,
  ]);
  await logRow(context, 'gift-card', place, card.id, before);
}

export function invoiceShare(payment: Pick<PaymentRow, 'amount_micros' | 'tip_micros'> & Partial<Pick<PaymentRow, 'fee_micros'>>): number {
  return Math.max(0, num(payment.amount_micros) - num(payment.tip_micros) - num(payment.fee_micros ?? 0));
}

export function invoiceRefunded(payment: Pick<PaymentRow, 'amount_micros' | 'tip_micros'> & Partial<Pick<PaymentRow, 'fee_micros'>>, refundedMicros: number): number {
  return Math.min(Math.max(0, refundedMicros), invoiceShare(payment));
}

export function refundableMicros(payment: Pick<PaymentRow, 'status' | 'amount_micros' | 'refunded_micros'> & Partial<Pick<PaymentRow, 'fee_micros' | 'fee_refunded_micros'>>, lostMicros = 0): number {
  const fee = num(payment.fee_micros ?? 0);
  const besides = num(payment.refunded_micros) - num(payment.fee_refunded_micros ?? 0);
  return payment.status === 'succeeded' ? Math.max(0, num(payment.amount_micros) - fee - besides - Math.max(0, lostMicros)) : 0;
}

export const disputesOf = (subAccountId: string, accountId: string, paymentId: string): string =>
  `SELECT CASE WHEN bool_or(d.stage = 'lost') THEN 'lost' WHEN bool_or(d.stage = 'created') THEN 'created' WHEN count(*) > 0 THEN 'won' END AS stage,
          coalesce(sum(d.amount_micros) FILTER (WHERE d.stage = 'lost'), sum(d.amount_micros) FILTER (WHERE d.stage = 'created'), sum(d.amount_micros)) AS amount_micros
     FROM payments.payment_disputes d WHERE d.sub_account_id = ${subAccountId} AND d.account_id = ${accountId} AND d.payment_id = ${paymentId}`;

export async function lostToDispute(db: ClientBase, place: Place, paymentId: string): Promise<number> {
  const lost = await one<{ amount_micros: string }>(db, `SELECT x.amount_micros FROM (${disputesOf('$1', '$2', '$3')}) x WHERE x.stage = 'lost'`, [place.subAccountId, place.accountId, paymentId]);
  return lost ? num(lost.amount_micros) : 0;
}

export async function tookPayment(db: ClientBase, place: Place, paymentAccountId: string): Promise<AccountRow | null> {
  return (await one<AccountRow>(db, 'SELECT * FROM payments.accounts WHERE account_id = $1 AND id = $2', [place.accountId, paymentAccountId])) ?? null;
}

function refundRequest(account: AccountRow, providerPaymentId: string, amountMicros: number, key: string): { providerAccountId: string; paymentId: string; amountMicros: number; idempotencyKey: string } {
  return { providerAccountId: account.provider_account_id, paymentId: providerPaymentId, amountMicros, idempotencyKey: key };
}

export async function refund(
  context: ToolContext,
  deps: Deps,
  place: Place,
  payment: PaymentRow,
  partMicros: number,
  reason: string | null,
): Promise<{ refundId: string; payment: PaymentRow; amountMicros: number }> {
  const db = dbOf(context);
  const held = (await paymentRow(db, place, payment.id)) ?? payment;
  const feeMicros = refundFeeShare(held, partMicros);
  const amountMicros = partMicros + feeMicros;
  await context.costs({ amountMicros, currency: payment.currency, description: 'Money refunded' });
  const account = payment.payment_account_id ? await tookPayment(db, place, payment.payment_account_id) : null;
  let providerRefundId: string | null = null;
  let providerKey: string | null = null;
  if (payment.method === 'gift-card') {
    await backOnGiftCard(context, place, payment, amountMicros);
  } else if (account && payment.provider_payment_id) {
    const provider = providerOf(deps, account.provider);
    providerKey = `${context.operationId ?? uuidv7()}:refund:${payment.id}`;
    const request = refundRequest(account, payment.provider_payment_id, amountMicros, providerKey);
    await lockProviderKey(db, account.id, providerKey);
    const earlier = await one<RefundRow>(db, 'SELECT * FROM payments.refunds WHERE sub_account_id = $1 AND account_id = $2 AND payment_account_id = $3 AND provider_key = $4 AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      account.id,
      providerKey,
    ]);
    if (earlier) {
      const now = await paymentRow(db, place, payment.id);
      if (!now) throw new Error('the payment vanished');
      return { refundId: earlier.id, payment: now, amountMicros: num(earlier.amount_micros) };
    }
    const answer = await askProvider(() => provider.refund(request));
    if (answer.outcome === 'declined') throw invalid('amount', `The provider refused the refund: ${answer.refusal.message}`);
    providerRefundId = answer.outcome === 'done' ? answer.value.id : null;
  }
  const id = await recordRefund(context, place, payment, {
    providerRefundId,
    paymentAccountId: payment.payment_account_id,
    amountMicros,
    feeMicros,
    status: providerKey ? 'pending' : 'succeeded',
    reason,
    providerKey,
  });
  const after = await paymentRow(db, place, payment.id);
  if (!after) throw new Error('the payment vanished');
  return { refundId: id, payment: after, amountMicros };
}

export async function recordRefund(
  context: ToolContext,
  place: Place,
  payment: PaymentRow,
  refund: {
    providerRefundId: string | null;
    paymentAccountId: string | null;
    amountMicros: number;
    feeMicros?: number;
    status: 'pending' | 'succeeded';
    reason: string | null;
    providerKey: string | null;
  },
): Promise<string> {
  const db = dbOf(context);
  const id = uuidv7();
  const fee = refund.feeMicros ?? 0;
  await db.query(
    `INSERT INTO payments.refunds (sub_account_id, account_id, id, payment_id, provider_refund_id, payment_account_id, amount_micros, currency, status, reason, created_at, provider_key, fee_micros)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [place.subAccountId, place.accountId, id, payment.id, refund.providerRefundId, refund.paymentAccountId, refund.amountMicros, payment.currency, refund.status, refund.reason, new Date(context.now()), refund.providerKey, fee],
  );
  await logRow(context, 'refund', place, id, null);
  context.activity.event({
    type: 'payments.refund.made',
    schemaVersion: 1,
    recordKind: 'refund',
    recordId: id,
    data: json({ refundId: id, paymentId: payment.id, contactId: payment.contact_id, invoiceId: payment.invoice_id, amount: refund.amountMicros, currency: payment.currency }),
  });
  const before = await snap(db, 'payment', place, payment.id, { lock: true });
  await db.query('UPDATE payments.payments SET refunded_micros = refunded_micros + $4, fee_refunded_micros = fee_refunded_micros + $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    payment.id,
    refund.amountMicros,
    fee,
  ]);
  await logRow(context, 'payment', place, payment.id, before);
  const was = num(before?.value['refunded_micros']) - num(before?.value['fee_refunded_micros']);
  const offInvoice = invoiceRefunded(payment, was + refund.amountMicros - fee) - invoiceRefunded(payment, was);
  if (payment.invoice_id && !payment.duplicate && offInvoice !== 0) await applyToInvoice(context, place, payment.invoice_id, { refunded: offInvoice });
  return id;
}

export async function settleRefund(
  context: ToolContext,
  place: Place,
  payment: PaymentRow,
  refunded: RefundRow,
  status: 'pending' | 'succeeded' | 'failed',
  providerRefundId: string | null,
  reason: string | null,
): Promise<boolean> {
  const db = dbOf(context);
  if (status === 'pending') {
    if (refunded.status !== 'pending' || providerRefundId === null || refunded.provider_refund_id !== null) return false;
    const before = await snap(db, 'refund', place, refunded.id);
    await db.query('UPDATE payments.refunds SET provider_refund_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      refunded.id,
      providerRefundId,
    ]);
    await logRow(context, 'refund', place, refunded.id, before);
    return true;
  }
  const succeeded = status === 'succeeded';
  if (refunded.status !== 'pending' && !(refunded.status === 'succeeded' && !succeeded)) return false;
  const before = await snap(db, 'refund', place, refunded.id);
  await db.query('UPDATE payments.refunds SET status = $4, failure = $5, provider_refund_id = COALESCE(provider_refund_id, $6), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    refunded.id,
    status,
    succeeded ? null : (reason ?? 'The provider could not make the refund.'),
    providerRefundId,
  ]);
  await logRow(context, 'refund', place, refunded.id, before);
  if (!succeeded) {
    const back = num(refunded.amount_micros);
    const feeBack = num(refunded.fee_micros ?? 0);
    const pBefore = await snap(db, 'payment', place, payment.id);
    await db.query('UPDATE payments.payments SET refunded_micros = refunded_micros - $4, fee_refunded_micros = fee_refunded_micros - $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      payment.id,
      back,
      feeBack,
    ]);
    await logRow(context, 'payment', place, payment.id, pBefore);
    const was = num(pBefore?.value['refunded_micros']) - num(pBefore?.value['fee_refunded_micros']);
    const onInvoice = invoiceRefunded(payment, was - (back - feeBack)) - invoiceRefunded(payment, was);
    if (payment.invoice_id && !payment.duplicate && onInvoice !== 0) await applyToInvoice(context, place, payment.invoice_id, { refunded: onInvoice });
    context.activity.event({
      type: 'payments.needs-attention',
      schemaVersion: 1,
      subAccountId: place.subAccountId,
      data: { paymentId: payment.id, refundId: refunded.id, message: `A refund of ${format(num(refunded.amount_micros), refunded.currency)} failed: ${sentenceEnd(reason ?? 'the provider gave no reason')}` },
    });
  }
  return true;
}

export async function refundWord(provider: PaymentProvider, account: AccountRow, payment: PaymentRow, refunded: RefundRow): Promise<FoundRefund | null> {
  if (!provider.findRefund || payment.provider_payment_id === null || refunded.provider_key === null) return null;
  return provider.findRefund({ providerAccountId: account.provider_account_id, paymentId: payment.provider_payment_id, idempotencyKey: refunded.provider_key });
}

export async function askRefundAgain(
  context: ToolContext,
  provider: PaymentProvider,
  place: Place,
  account: AccountRow,
  payment: PaymentRow,
  refunded: RefundRow,
): Promise<'succeeded' | 'failed' | null> {
  const providerPaymentId = payment.provider_payment_id;
  const key = refunded.provider_key;
  if (refunded.status !== 'pending' || key === null || providerPaymentId === null) return null;
  if (context.now() - refunded.created_at.getTime() >= IDEMPOTENCY_WINDOW_MS) return null;
  const answer = await askProvider(() => provider.refund(refundRequest(account, providerPaymentId, num(refunded.amount_micros), key)));
  if (answer.outcome === 'unknown') return null;
  if (answer.outcome === 'declined') {
    await settleRefund(context, place, payment, refunded, 'failed', null, `The provider refused the refund: ${answer.refusal.message}`);
    return 'failed';
  }
  await settleRefund(context, place, payment, refunded, 'succeeded', answer.value.id, null);
  return 'succeeded';
}

export const RECEIPT_DUE = 'payments.receipt.due';

const RECEIPT_LATER: readonly string[] = ['visitor', 'provider'];

export const RECEIPT_KINDS = ['payment', 'order', 'refund'] as const;

export interface ReceiptAbout {
  kind: (typeof RECEIPT_KINDS)[number];
  id: string;
}

export function receiptWords(what: string, amountMicros: number, currency: string, refund?: { why: string; pending?: boolean }, feeMicros = 0): { subject: string; body: string } {
  const amount = format(amountMicros, currency);
  const fee = feeMicros > 0 ? `\n\nProcessing fee${refund ? ' refunded' : ''}: ${format(feeMicros, currency)}, included in ${amount}.` : '';
  return refund
    ? { subject: `Refund of ${amount} for ${what}`, body: `${`${refund.pending === true ? `A refund of ${amount} for ${what} is on its way: it is yours once the payment provider confirms it.` : `We refunded ${amount} for ${what}.`} ${refund.why}`.trim()}${fee}` }
    : { subject: `Your receipt: ${what}`, body: `Thank you. We received ${amount} for ${what}.${fee}` };
}

const plainOrder = (totalMicros: number, currency: string) => receiptWords('your order', totalMicros, currency);

export async function receipt(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  about: ReceiptAbout,
  contactId: string | null,
  what: string,
  amountMicros: number,
  currency: string,
  refund?: { why: string },
  deps?: Deps,
): Promise<void> {
  if (contactId === null) return;
  if (RECEIPT_LATER.includes(context.tenant.principal.kind)) {
    context.activity.event({ type: RECEIPT_DUE, schemaVersion: 1, recordKind: about.kind, recordId: about.id, data: { [`${about.kind}Id`]: about.id } });
    return;
  }
  let words = receiptWords(what, amountMicros, currency, refund);
  if (about.kind === 'payment') {
    const paid = await paymentRow(db, place, about.id);
    if (paid && num(paid.fee_micros) > 0) words = receiptWords(what, amountMicros, currency, refund, num(paid.fee_micros));
  }
  if (about.kind === 'order') {
    const itemised = await orderReceipt(db, place, about.id, plainOrder);
    if (typeof itemised !== 'string') words = { subject: itemised.subject, body: itemised.body };
    const review = deps === undefined ? null : await receiptReviewLine(deps, context, place, about.id);
    if (review !== null) words = { ...words, body: `${words.body}\n\n${review}` };
  }
  if (about.kind === 'refund') {
    const read = await receiptFor(db, place, about);
    if (typeof read !== 'string') words = { subject: read.subject, body: read.body };
  }
  const contact = await contactInfo(db, place, contactId);
  if (!contact?.email) return;
  try {
    await sendToContact(context, { contactId: contact.id, channel: 'email', to: contact.email, ...words, key: 'receipt' });
  } catch {
  }
}

async function paidFor(db: ClientBase, place: Place, payment: PaymentRow): Promise<string> {
  const invoice = payment.invoice_id === null ? null : await invoiceRow(db, place, payment.invoice_id);
  if (invoice) return `invoice ${invoice.number}`;
  return payment.order_id !== null || payment.checkout_id !== null ? 'your order' : 'your payment';
}

export async function receiptFor(db: ClientBase, place: Place, about: ReceiptAbout): Promise<{ contactId: string; subject: string; body: string } | string> {
  const where = 'sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL';
  const args = [place.subAccountId, place.accountId, about.id];
  if (about.kind === 'order') return orderReceipt(db, place, about.id, plainOrder);
  if (about.kind === 'refund') {
    const refunded = await one<RefundRow>(db, `SELECT * FROM payments.refunds WHERE ${where}`, args);
    if (!refunded || refunded.status === 'failed') return 'No refund was made.';
    const payment = await paymentRow(db, place, refunded.payment_id);
    if (!payment?.contact_id) return 'The refund names no Contact.';
    return {
      contactId: payment.contact_id,
      ...receiptWords(await paidFor(db, place, payment), Number(refunded.amount_micros), refunded.currency, { why: refunded.reason ?? '', pending: refunded.status === 'pending' && refunded.provider_refund_id === null }, Number(refunded.fee_micros ?? 0)),
    };
  }
  const payment = await paymentRow(db, place, about.id);
  if (!payment || payment.status !== 'succeeded') return 'No payment was received.';
  if (payment.contact_id === null) return 'The payment names no Contact.';
  return { contactId: payment.contact_id, ...receiptWords(await paidFor(db, place, payment), Number(payment.amount_micros), payment.currency, undefined, num(payment.fee_micros)) };
}
