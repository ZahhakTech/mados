// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents } from '@mados/engine';
import { fixPage, kept, ToolError, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { Place } from '@mados/record-core';
import type { RecordUndoTarget } from '@mados/record-core';
import type { ClientBase } from 'pg';
import {
  type Deps,
  accountOf,
  canTakePayments,
  contactInfo,
  day,
  dbOf,
  invalid,
  lockUnder,
  logRow,
  methodsOf,
  notFound,
  num,
  one,
  pageLinks,
  payTool,
  placeOf,
  providerOf,
  rows,
  rowUndoTarget,
  SEND_MESSAGE,
  sendToContact,
  settingsOf,
  snap,
  takeReferenced,
  today,
  dueUnder,
} from '../common.ts';
import { couponCovers, couponFits, couponFor, couponOff, redeemCoupon } from '../coupons.ts';
import { type ChargedPayment, callOff, charge, providerWord, refund, settleCharge } from '../ledger.ts';
import { format, share, times } from '../money.ts';
import { IDEMPOTENCY_WINDOW_MS } from '../providers.ts';
import { DAY_MS, RENEW_EVENT, RENEW_TOOL, anchorOf, keepRenewal, periodAfter, periodEndAfter, periodStart, renewKey, type Cycle } from '../renewals.ts';
import { totals } from '../pricing.ts';
import { type LineTax, type TaxBasis, basisTax, chargeBasis, startBasis, taxBook, withTax } from '../tax.ts';
import { EXAMPLE_ID, Id, Instant, Invoice, LocalDate, Money, Payment, Recurring, SavedCard, Subscription, z } from '../schemas.ts';
import { type CardRow, type CouponRow, type InvoiceRow, type PaymentRow, type PriceRow, type SubscriptionRow, cardOut, invoiceOut, invoiceRow, paymentOut, INVOICE_REFUNDING_SQL, REFUNDING_SQL, subscriptionCharge, subscriptionOut, subscriptionRow, unanswered } from '../store.ts';
import { makeCardLink, type SubscriptionChange } from '../card-link-store.ts';
import { insertInvoice, payInvoiceRow, sendInvoice, visibleContactOrMissing } from './invoices.ts';

const SETTING = { kind: 'keys-permissions-payments' } as const;
const CANCEL_NOW = 'payments.subscriptions.cancel-now';
const CALL_OFF = 'payments.subscriptions.call-off';

async function subscriptionCoupon(context: ToolContext, place: Place, code: string | null | undefined, contactId: string, price: PriceRow, subscriptionId: string): Promise<string | null> {
  const coupon = await couponFor(dbOf(context), place, code, { lock: true, customer: { email: null, contactId }, now: context.now() });
  if (!coupon) return null;
  if (!couponFits(coupon, price.currency)) throw invalid('couponCode', `The code ${coupon.code} takes an amount off in ${coupon.currency ?? 'another currency'}, and this price is in ${price.currency}.`);
  await redeemCoupon(context, place, coupon, { subscriptionId, contactId, productIds: [price.product_id] });
  return coupon.code;
}

async function recurringPrice(context: ToolContext, place: Place, id: string): Promise<PriceRow & { product_name: string }> {
  const price = await one<PriceRow & { product_name: string }>(
    dbOf(context),
    `SELECT p.*, pr.name AS product_name FROM payments.prices p JOIN payments.products pr ON pr.sub_account_id = p.sub_account_id AND pr.account_id = p.account_id AND pr.id = p.product_id
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 AND p.deleted_at IS NULL AND pr.deleted_at IS NULL AND pr.trashed_at IS NULL`,
    [place.subAccountId, place.accountId, id],
  );
  if (!price || price.interval === null || !price.active) throw invalid('priceId', 'That is not a recurring price in the catalogue.');
  return price;
}

async function visibleSubscription(context: ToolContext, place: Place, id: string, options: { nowait?: string } = {}): Promise<SubscriptionRow> {
  const row = await lockUnder(context, place, 'subscription', id, () => subscriptionRow(dbOf(context), place, id, { lock: true, ...(options.nowait === undefined ? {} : { nowait: options.nowait }) }));
  if (!row) throw notFound();
  await visibleContactOrMissing(context, place, row.contact_id, 'contact');
  return row;
}

async function change(context: ToolContext, place: Place, id: string, set: string, values: unknown[], options: { cardLink?: boolean } = {}): Promise<SubscriptionRow> {
  const db = dbOf(context);
  const before = await snap(db, 'subscription', place, id);
  await db.query(`UPDATE payments.subscriptions SET ${set}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, ...values]);
  if (options.cardLink === true) await cardLinkOf(db, id);
  await logRow(context, 'subscription', place, id, before);
  const row = await subscriptionRow(db, place, id);
  if (!row) throw notFound();
  await keepDue(context, place, row);
  return row;
}

const resumeAt = (row: Pick<SubscriptionRow, 'resumes_on'>): number | null => (row.resumes_on === null ? null : Date.parse(`${day(row.resumes_on)}T00:00:00Z`));

function dueOf(row: SubscriptionRow, retryDays: readonly number[]): number | null {
  if (row.status === 'active' || row.status === 'moving') return new Date(row.current_period_end).getTime();
  if (row.status === 'paused') return resumeAt(row);
  if (row.status === 'past-due') {
    const after = retryDays[row.retry_count];
    return row.failed_at === null || after === undefined ? null : new Date(row.failed_at).getTime() + after * DAY_MS;
  }
  return null;
}

async function keepDue(context: ToolContext, place: Place, row: SubscriptionRow): Promise<void> {
  const db = dbOf(context);
  const at = dueOf(row, (await settingsOf(db, place)).retry_days);
  if (at === null || (row.retrying && pastAsking(context, at))) await cancelEvents(db, renewKey(row.id));
  else await keepRenewal(context, row.id, at);
}

const tryOf = (row: Pick<SubscriptionRow, 'status' | 'retry_count'>): number => (row.status === 'past-due' ? row.retry_count + 1 : 0);

const renewalKey = (row: Pick<SubscriptionRow, 'id' | 'current_period_end' | 'status' | 'retry_count'>): string =>
  `renewal:${row.id}:${new Date(row.current_period_end).toISOString()}:${tryOf(row)}`;

const ASK_AGAIN_MS = 60_000;
const CHECK_ASK_MS = 15 * 60_000;
const CHECK_WAIT_MS = 3 * 24 * 3_600_000;

const pastAsking = (context: ToolContext, at: number): boolean => context.now() - at >= IDEMPOTENCY_WINDOW_MS;

async function pendingCharge(db: ClientBase, place: Place, subscriptionId: string): Promise<PaymentRow | null> {
  return (
    (await one<PaymentRow>(
      db,
      `SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND subscription_id = $3 AND checkout_id IS NULL AND invoice_id IS NULL AND status = 'processing'
          AND (provider_payment_id IS NULL OR method IN ('card', 'apple-pay', 'google-pay')) AND provider_key IS NOT NULL AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [place.subAccountId, place.accountId, subscriptionId],
    )) ?? null
  );
}

async function boughtWithPending(db: ClientBase, place: Place, row: Pick<SubscriptionRow, 'id' | 'checkout_id'>): Promise<boolean> {
  if (row.checkout_id === null) return false;
  const found = await one<{ id: string }>(
    db,
    `SELECT p.id FROM payments.payments p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.checkout_id = $3 AND p.status = 'processing' AND p.deleted_at IS NULL
        AND (p.subscription_id = $4 OR p.id = (SELECT c.payment_id FROM payments.checkouts c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = $3)) LIMIT 1`,
    [place.subAccountId, place.accountId, row.checkout_id, row.id],
  );
  return found !== undefined;
}

async function awaitAnswer(context: ToolContext, place: Place, row: SubscriptionRow, held = false): Promise<SubscriptionRow> {
  const marked = row.retrying ? row : await change(context, place, row.id, 'retrying = true', []);
  await keepRenewal(context, row.id, context.now() + (held ? CHECK_ASK_MS : ASK_AGAIN_MS));
  return marked;
}

export async function subscriptionPaymentSettled(context: ToolContext, deps: Deps, place: Place, payment: PaymentRow, outcome: 'succeeded' | 'failed'): Promise<void> {
  if (payment.subscription_id === null || !subscriptionCharge(payment)) return;
  const db = dbOf(context);
  const row = await subscriptionRow(db, place, payment.subscription_id, { lock: true });
  if (!row) return;
  if (row.status === 'cancelled') {
    if (outcome === 'succeeded') await returnTry(context, deps, place, payment);
    return;
  }
  if (row.retrying) {
    if (outcome !== 'succeeded') {
      if (row.status === 'paused') await change(context, place, row.id, 'retrying = false', []);
      return;
    }
    const price = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
    if (!price) return;
    const renewed = await paid(context, place, row, price);
    const card = await moveCard(db, place, renewed);
    if (card !== null) await moveWhenFree(context, place, renewed, card);
    return;
  }
  if (outcome !== 'failed' || row.renewals > 0) return;
  const first = await one<{ id: string }>(db, 'SELECT id FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND subscription_id = $3 AND invoice_id IS NULL AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  if (first?.id === payment.id) await change(context, place, row.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false", []);
}

async function returnTry(context: ToolContext, deps: Deps, place: Place, payment: PaymentRow): Promise<void> {
  const left = num(payment.amount_micros) - num(payment.refunded_micros);
  if (left <= 0 || payment.duplicate) return;
  const needsAttention = (why: string) =>
    context.activity.event({
      type: 'payments.needs-attention',
      schemaVersion: 1,
      subAccountId: place.subAccountId,
      data: { paymentId: payment.id, message: `A subscription payment of ${format(left, payment.currency)} went through after the subscription was cancelled, and ${why}: refund it in the Payment account.` },
    });
  if (payment.provider_payment_id === null) return needsAttention('the payment provider did not name it');
  try {
    await refund(context, deps, place, payment, left, 'The subscription was cancelled before this payment went through.');
  } catch (error) {
    if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
    needsAttention(`the provider refused its refund (${error.body.message})`);
  }
}

function endedForUndo(row: Pick<SubscriptionRow, 'status' | 'cancel_at_period_end' | 'current_period_end'>, now: number): string | null {
  const end = new Date(row.current_period_end);
  const on = end.toISOString().slice(0, 10);
  if (row.status === 'cancelled') return `The subscription has ended (its paid period ran to ${on}), so undo cannot renew it again: start a new subscription instead.`;
  if (row.cancel_at_period_end && end.getTime() <= now) return `The subscription's paid period ended on ${on}, when it was set to end, so undo cannot renew it again: start a new subscription instead.`;
  return null;
}

export const subscriptionUndoTarget: RecordUndoTarget = {
  ...rowUndoTarget('subscription'),
  async mayUndo(context, place, recordId) {
    const row = await subscriptionRow(dbOf(context), place, recordId);
    const why = row === null ? null : endedForUndo(row, context.now());
    if (why !== null) throw invalid('entryId', why);
  },
  async afterUndo(context, place, items) {
    for (const { recordId } of items) {
      const row = await subscriptionRow(dbOf(context), place, recordId);
      if (row) await keepDue(context, place, row);
      else await cancelEvents(dbOf(context), renewKey(recordId));
    }
  },
};

const cycleOf = (price: Pick<PriceRow, 'interval' | 'every'>): Cycle => ({ interval: price.interval, every: price.every });

async function resume(context: ToolContext, place: Place, row: SubscriptionRow, at: number): Promise<SubscriptionRow> {
  if (row.failed_at !== null) return change(context, place, row.id, "status = 'past-due', resumes_on = NULL", []);
  const price = await one<PriceRow>(dbOf(context), 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
  if (!price) throw notFound();
  const end = new Date(row.current_period_end).getTime();
  const next = end >= at ? end : periodEndAfter(anchorOf(row), cycleOf(price), at, { orAt: true });
  return change(context, place, row.id, "status = 'active', resumes_on = NULL, current_period_end = $4", [new Date(next)]);
}

async function cardLinkOf(db: ClientBase, id: string): Promise<string | null> {
  return (await one<{ token: string | null }>(db, 'SELECT payments.subscription_card_token($1) AS token', [id]))?.token ?? null;
}

const failedKey = (id: string): string => `subscription-failed:${id}`;
const movingKey = (id: string): string => `subscription-moving:${id}`;

async function paid(context: ToolContext, place: Place, row: SubscriptionRow, price: PriceRow, basis?: TaxBasis): Promise<SubscriptionRow> {
  const owed = periodEndAfter(anchorOf(row), cycleOf(price), new Date(row.current_period_end).getTime());
  const late = owed <= context.now() && row.status !== 'paused' && row.status !== 'moving';
  const next = late ? periodAfter(context.now(), price.interval, price.every) : owed;
  const changed = await change(
    context,
    place,
    row.id,
    "status = CASE WHEN status IN ('moving', 'paused') THEN status ELSE 'active' END, current_period_end = $4, renewals = renewals + 1, retry_count = 0, failed_at = NULL, retrying = false, tax_basis = coalesce($5::jsonb, tax_basis), period_anchor = coalesce($6::timestamptz, period_anchor)",
    [new Date(next), basis === undefined ? null : JSON.stringify(basis), late ? new Date(context.now()) : null],
  );
  if (row.status === 'past-due' || row.retrying) {
    context.activity.event({ type: 'payments.subscription.recovered', schemaVersion: 1, recordKind: 'subscription', recordId: row.id, data: { subscriptionId: row.id, contactId: row.contact_id, attentionResolved: failedKey(row.id) } });
  }
  return changed;
}

async function chargeAmount(context: ToolContext, place: Place, row: Pick<SubscriptionRow, 'quantity' | 'coupon_code' | 'coupon_from' | 'price_id' | 'unit_amount_micros' | 'coupon_off_micros'>, price: PriceRow, n: number): Promise<number> {
  const unit = price.id === row.price_id && row.unit_amount_micros !== null && row.unit_amount_micros !== undefined ? num(row.unit_amount_micros) : num(price.amount_micros);
  const full = times({ amountMicros: unit, currency: price.currency }, row.quantity, 'quantity').amountMicros;
  if (row.coupon_code === null) return full;
  const coupon = await one<CouponRow>(dbOf(context), 'SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND upper(code) = upper($3) AND deleted_at IS NULL', [
    place.subAccountId,
    place.accountId,
    row.coupon_code,
  ]);
  const nth = n - row.coupon_from;
  if (!coupon || !couponFits(coupon, price.currency) || nth < 0 || !couponCovers(coupon, nth)) return full;
  if (coupon.product_ids.length > 0 && !coupon.product_ids.includes(price.product_id)) return full;
  const part = coupon.amount_off_micros === null ? null : (row.coupon_off_micros ?? null);
  return full - (part === null ? couponOff(coupon, full, price.currency) : Math.min(num(part), full));
}

const COUPON_SET = 'coupon_off_micros = CASE WHEN coupon_code IS NOT DISTINCT FROM $6 THEN coupon_off_micros END, coupon_code = $6, coupon_from = $7';

interface Due {
  listed: number;
  tax: LineTax;
  total: number;
  basis: TaxBasis;
}

async function chargeDue(
  context: ToolContext,
  deps: Deps,
  place: Place,
  row: Pick<SubscriptionRow, 'contact_id' | 'checkout_id' | 'tax_basis' | 'quantity' | 'coupon_code' | 'coupon_from' | 'payment_account_id' | 'price_id' | 'unit_amount_micros' | 'coupon_off_micros'>,
  price: PriceRow,
  n: number,
): Promise<Due> {
  const db = dbOf(context);
  const listed = await chargeAmount(context, place, row, price, n);
  const book = await taxBook(db, place, { deps, paymentAccountId: row.payment_account_id });
  const basis = await chargeBasis(db, place, book, row, { productId: price.product_id, currency: price.currency });
  const tax = basisTax(basis, listed, price.currency);
  return { listed, tax, total: withTax(listed, tax, price.currency, 'quantity'), basis };
}

const nextCharge = (row: Pick<SubscriptionRow, 'renewals'>): number => row.renewals + 1;

export async function tryOut(db: ClientBase, place: Place, row: Pick<SubscriptionRow, 'id' | 'retrying'>): Promise<boolean> {
  return row.retrying || (await pendingCharge(db, place, row.id)) !== null;
}

export async function tryRunner(db: ClientBase, place: Place, payment: Pick<PaymentRow, 'subscription_id' | 'checkout_id' | 'invoice_id'>): Promise<'timers' | 'none' | null> {
  if (payment.subscription_id === null || !subscriptionCharge(payment)) return null;
  const row = await subscriptionRow(db, place, payment.subscription_id);
  if (!row) return null;
  if (row.status === 'cancelled' || row.status === 'paused') return 'none';
  return row.retrying ? 'timers' : null;
}

async function callOffTry(context: ToolContext, deps: Deps, place: Place, subscriptionId: string): Promise<PaymentRow | null> {
  const db = dbOf(context);
  const out = await pendingCharge(db, place, subscriptionId);
  if (!out || out.payment_account_id === null) return out;
  const account = await accountOf(db, context.tenant, out.payment_account_id);
  if (!account) return out;
  let held: PaymentRow = out;
  if (out.provider_payment_id === null) {
    const found = await providerWord(providerOf(deps, account.provider), account, out, 'key').catch(() => null);
    if (found === null) return out;
    const status = found.status === 'succeeded' || found.status === 'failed' ? found.status : 'processing';
    held = await settleCharge(context, place, out, found.id, status, found.status === 'failed' ? found.reason : null);
  }
  const settled = held.status === 'processing' ? await callOff(context, deps, place, account, held, 'The subscription was paused or cancelled before this payment was confirmed.') : held;
  if (settled === null) return held;
  await subscriptionPaymentSettled(context, deps, place, settled, settled.status === 'succeeded' ? 'succeeded' : 'failed');
  return settled;
}

async function moveCard(db: ClientBase, place: Place, row: Pick<SubscriptionRow, 'id' | 'moved_to_id' | 'status'>): Promise<{ cardId: string; paymentAccountId: string } | null> {
  if (row.moved_to_id !== null || row.status === 'cancelled') return null;
  const link = await one<{ card_id: string; payment_account_id: string }>(
    db,
    `SELECT card_id, payment_account_id FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND subscription_id = $3 AND subscription_change = 'move'
        AND card_id IS NOT NULL AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, row.id],
  );
  return link ? { cardId: link.card_id, paymentAccountId: link.payment_account_id } : null;
}

async function moveWhenFree(context: ToolContext, place: Place, row: SubscriptionRow, card: { cardId: string; paymentAccountId: string }, declined = false): Promise<boolean> {
  const db = dbOf(context);
  if (row.moved_to_id !== null || row.status === 'cancelled') return false;
  if (!declined && (await tryOut(db, place, row))) return false;
  const id = uuidv7();
  await db.query(
    `INSERT INTO payments.subscriptions (sub_account_id, account_id, id, contact_id, price_id, quantity, status, payment_account_id, payment_method_id, current_period_end, period_anchor, coupon_code, coupon_from, renewals,
       scheduled_price_id, scheduled_quantity, tax_basis, unit_amount_micros, coupon_off_micros, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, clock_timestamp())`,
    [
      place.subAccountId,
      place.accountId,
      id,
      row.contact_id,
      row.price_id,
      row.quantity,
      card.paymentAccountId,
      card.cardId,
      row.current_period_end,
      new Date(anchorOf(row)),
      row.coupon_code,
      row.coupon_from,
      row.renewals,
      row.scheduled_price_id,
      row.scheduled_quantity,
      row.tax_basis === null ? null : JSON.stringify(row.tax_basis),
      row.unit_amount_micros ?? null,
      row.coupon_off_micros ?? null,
    ],
  );
  await logRow(context, 'subscription', place, id, null);
  await keepRenewal(context, id, new Date(row.current_period_end).getTime());
  const unpaid = declined || row.status === 'past-due';
  if (unpaid) {
    await change(context, place, row.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false, moved_to_id = $4, move_token = NULL", [id]);
    context.activity.event({ type: 'payments.subscription.moved-unpaid', schemaVersion: 1, recordKind: 'subscription', recordId: row.id, data: { subscriptionId: row.id, movedToId: id, attentionResolved: failedKey(row.id) } });
  } else {
    await change(context, place, row.id, "status = CASE WHEN status = 'moving' THEN 'active' ELSE status END, cancel_at_period_end = true, moved_to_id = $4, move_token = NULL", [id]);
  }
  context.activity.event({ type: 'payments.subscription.moved', schemaVersion: 1, recordKind: 'subscription', recordId: row.id, data: { subscriptionId: row.id, contactId: row.contact_id, movedToId: id, attentionResolved: movingKey(row.id) } });
  return true;
}

export async function subscriptionCardSaved(
  context: ToolContext,
  deps: Deps,
  place: Place,
  link: { subscriptionId: string; change: SubscriptionChange; paymentAccountId: string },
  cardId: string,
): Promise<void> {
  const db = dbOf(context);
  const row = await subscriptionRow(db, place, link.subscriptionId, { lock: true });
  if (!row || row.status === 'cancelled') return;
  if (link.change === 'move') {
    await moveWhenFree(context, place, row, { cardId, paymentAccountId: link.paymentAccountId });
    return;
  }
  const others =
    row.checkout_id === null
      ? []
      : await rows<SubscriptionRow>(
          db,
          `SELECT * FROM payments.subscriptions WHERE sub_account_id = $1 AND account_id = $2 AND checkout_id = $3 AND id <> $4 AND deleted_at IS NULL
              AND status <> 'cancelled' AND payment_method_id IS NULL AND contact_id = $5 AND payment_account_id = $6 ORDER BY id FOR UPDATE`,
          [place.subAccountId, place.accountId, row.checkout_id, row.id, row.contact_id, row.payment_account_id],
        );
  for (const sub of [row, ...others]) await takeCard(context, deps, place, sub, cardId);
}

async function takeCard(context: ToolContext, deps: Deps, place: Place, row: SubscriptionRow, cardId: string): Promise<void> {
  const db = dbOf(context);
  const changed = await change(context, place, row.id, 'payment_method_id = $4', [cardId], { cardLink: true });
  if (row.status !== 'past-due' || (await tryOut(db, place, row))) return;
  const price = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
  const card = await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, cardId]);
  const account = await accountOf(db, context.tenant, row.payment_account_id);
  if (!price || !card || !account || !canTakePayments(account)) return;
  const due = await chargeDue(context, deps, place, changed, price, nextCharge(changed));
  try {
    if (due.total > 0) {
      const payment = await charge(context, deps, {
        place,
        account,
        amountMicros: due.total,
        taxMicros: due.tax.amountMicros,
        currency: price.currency,
        method: 'card',
        savedToken: card.provider_token,
        contactId: row.contact_id,
        customer: row.contact_id,
        description: 'Subscription renewal',
        subscriptionId: row.id,
        path: 'id',
        idempotencyKey: `${renewalKey(changed)}:card:${cardId}`,
      });
      if (payment.status !== 'succeeded') {
        await awaitAnswer(context, place, changed, !unanswered(payment));
        return;
      }
    }
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'invalid_input') return;
    throw error;
  }
  await paid(context, place, changed, price, due.basis);
}

async function switchScheduled(context: ToolContext, place: Place, row: SubscriptionRow): Promise<SubscriptionRow> {
  const db = dbOf(context);
  const prices = await rows<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY($3::uuid[])', [place.subAccountId, place.accountId, [row.price_id, row.scheduled_price_id]]);
  const from = prices.find((p) => p.id === row.price_id);
  const to = prices.find((p) => p.id === row.scheduled_price_id);
  const set = 'scheduled_price_id = NULL, scheduled_quantity = NULL';
  if (!to) return change(context, place, row.id, set, []);
  const sameCycle = from !== undefined && from.interval === to.interval && (from.every ?? 1) === (to.every ?? 1);
  return change(context, place, row.id, `unit_amount_micros = CASE WHEN price_id = $4 THEN unit_amount_micros END, price_id = $4, quantity = $5, ${set}${sameCycle ? '' : ', period_anchor = current_period_end'}`, [
    to.id,
    row.scheduled_quantity ?? row.quantity,
  ]);
}

export async function endUnpaidCheckout(context: ToolContext, place: Place, checkoutId: string): Promise<void> {
  const db = dbOf(context);
  const started = await rows<{ id: string }>(
    db,
    "SELECT id FROM payments.subscriptions WHERE sub_account_id = $1 AND account_id = $2 AND checkout_id = $3 AND status <> 'cancelled' AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    [place.subAccountId, place.accountId, checkoutId],
  );
  for (const sub of started) await change(context, place, sub.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false", []);
}

export const SUBSCRIPTION_CREATED = 'payments.subscription.created';

export async function subscriptionCreated(context: ToolContext, place: Place, id: string): Promise<void> {
  const { rows: told } = await dbOf(context).query<{ contact_id: string | null; price_id: string }>(
    `UPDATE payments.subscriptions SET created_told_at = clock_timestamp()
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND created_told_at IS NULL AND deleted_at IS NULL
      RETURNING contact_id, price_id`,
    [place.subAccountId, place.accountId, id],
  );
  const sub = told[0];
  if (!sub || sub.contact_id === null) return;
  context.activity.event({
    type: SUBSCRIPTION_CREATED,
    schemaVersion: 1,
    recordKind: 'subscription',
    recordId: id,
    data: { subscriptionId: id, contactId: sub.contact_id, priceId: sub.price_id },
  });
}

export async function endUnpaidSubscription(context: ToolContext, place: Place, subscriptionId: string): Promise<void> {
  const row = await subscriptionRow(dbOf(context), place, subscriptionId, { lock: true });
  if (!row || row.status === 'cancelled') return;
  await change(context, place, row.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false", []);
}

export async function providerSubscriptionEvent(context: ToolContext, place: Place, paymentAccountId: string, type: string, data: Record<string, unknown>): Promise<boolean> {
  const db = dbOf(context);
  const id = typeof data['subscriptionId'] === 'string' ? data['subscriptionId'] : null;
  const row = id === null ? null : await subscriptionRow(db, place, id, { lock: true });
  if (!row || row.payment_account_id !== paymentAccountId) return false;
  if (type === 'subscription.renewed') {
    const price = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
    if (!price || row.status === 'cancelled') return false;
    await paid(context, place, row, price);
    return true;
  }
  const status = data['status'];
  if (status !== 'active' && status !== 'paused' && status !== 'past-due' && status !== 'cancelled') return false;
  if (status === row.status) return false;
  await change(context, place, row.id, 'status = $4', [status]);
  return true;
}

const SubscriptionRead = Subscription.extend({
  productId: Id.nullable(),
  productName: z.string().nullable(),
  unitAmount: Money.nullable(),
  recurring: Recurring.nullable(),
  card: SavedCard.nullable(),
  nextCharge: z.object({ at: Instant, listed: Money, tax: Money, total: Money }).nullable(),
  payments: z.array(Payment),
  invoices: z.array(Invoice),
});

export function subscriptionTools(deps: Deps): AnyTool[] {
  const create = payTool({
    name: 'payments.subscriptions.create',
    title: 'Start a subscription',
    description:
      "Starts a Contact's subscription to a recurring price, charged now and each period on their saved card, on the Payment account that holds the card. With a bill start date (startsOn, a day after today, UTC) nothing is charged now: it is active at once, its first charge is taken at the start of that day and its periods count from then (a change of its price before then is not prorated). One subscription is one price: for several prices, start one for each.",
    input: z.object({ contactId: Id, priceId: Id, quantity: wholeNumber({ min: 1 }).default(1), paymentMethodId: Id, couponCode: z.string().optional(), startsOn: LocalDate.optional() }),
    output: z.object({ subscription: Subscription, payment: Payment.nullable() }),
    tables: ['payments.subscriptions', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    examples: [{ contactId: EXAMPLE_ID, priceId: EXAMPLE_ID, paymentMethodId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await takeReferenced(context, place, [input.contactId]);
      await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const price = await recurringPrice(context, place, input.priceId);
      const card = await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
        input.paymentMethodId,
      ]);
      if (!card || card.contact_id !== input.contactId || card.removed_at !== null) throw invalid('paymentMethodId', "That is not this Contact's saved card.");
      const account = await accountOf(db, context.tenant, card.payment_account_id);
      if (!account || !canTakePayments(account)) throw invalid('paymentMethodId', 'The Payment account holding that card cannot take payments.');
      const id = uuidv7();
      const couponCode = await subscriptionCoupon(context, place, input.couponCode, input.contactId, price, id);
      const starts = input.startsOn === undefined ? null : Date.parse(`${input.startsOn}T00:00:00Z`);
      if (starts !== null && starts <= context.now()) throw invalid('startsOn', `The bill start date ${input.startsOn} is not after today; leave it out to start now.`);
      const anchor = starts ?? context.now();
      const periodEnd = starts ?? periodEndAfter(anchor, cycleOf(price), anchor);
      const basis = await startBasis(db, place, await taxBook(db, place, { deps, paymentAccountId: account.id }), { contactId: input.contactId, productId: price.product_id, currency: price.currency });
      await db.query(
        `INSERT INTO payments.subscriptions (sub_account_id, account_id, id, contact_id, price_id, quantity, status, payment_account_id, payment_method_id, current_period_end,
           period_anchor, coupon_code, tax_basis, coupon_from, starts_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12::jsonb, $13, $14, clock_timestamp())`,
        [place.subAccountId, place.accountId, id, input.contactId, price.id, input.quantity, account.id, card.id, new Date(periodEnd), new Date(anchor), couponCode, JSON.stringify(basis), starts === null ? 0 : 1, starts === null ? null : new Date(starts)],
      );
      await keepRenewal(context, id, periodEnd);
      await logRow(context, 'subscription', place, id, null);
      const due = await chargeDue(context, deps, place, { contact_id: input.contactId, checkout_id: null, tax_basis: basis, quantity: input.quantity, coupon_code: couponCode, coupon_from: 0, payment_account_id: account.id, price_id: price.id }, price, 0);
      const payment =
        due.total > 0 && starts === null
          ? await charge(context, deps, {
              place,
              account,
              amountMicros: due.total,
              taxMicros: due.tax.amountMicros,
              currency: price.currency,
              method: 'card',
              savedToken: card.provider_token,
              contactId: input.contactId,
              customer: input.contactId,
              description: `Subscription to ${price.product_name}`,
              subscriptionId: id,
              path: 'paymentMethodId',
              key: `charge:${context.tenant.principal.kind}:${context.tenant.principal.id}`,
            })
          : null;
      if (payment?.again === true) throw new ToolError({ code: 'operation_conflict', message: 'That operation id already started a subscription. Send a new one.' });
      const row = await subscriptionRow(db, place, id);
      if (!row) throw notFound();
      await subscriptionCreated(context, place, id);
      return { subscription: subscriptionOut(row), payment: payment === null ? null : paymentOut(payment) };
    },
  });

  const get = payTool({
    name: 'payments.subscriptions.get',
    title: 'Read a subscription',
    description:
      "One subscription by its id: its status and period, the product and price it was sold at, its saved card, what its next charge comes to (its price for its quantity less its coupon, with its tax) and when, its charges newest first, and the invoices its changes of price made. A subscription of a Contact a Role limited to assigned Records may not see is not found.",
    input: z.object({ id: Id }),
    output: SubscriptionRead,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await subscriptionRow(db, place, input.id);
      if (!row) throw notFound();
      await visibleContactOrMissing(context, place, row.contact_id, 'contact', { erased: true });
      const price = await one<PriceRow & { product_name: string | null }>(
        db,
        `SELECT p.*, pr.name AS product_name FROM payments.prices p
           LEFT JOIN payments.products pr ON pr.sub_account_id = p.sub_account_id AND pr.account_id = p.account_id AND pr.id = p.product_id
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3`,
        [place.subAccountId, place.accountId, row.price_id],
      );
      const card = row.payment_method_id === null ? null : await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, row.payment_method_id]);
      const payments = await rows<PaymentRow>(db, `SELECT p.*, ${REFUNDING_SQL} AS refunding_micros FROM payments.payments p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.subscription_id = $3 AND p.deleted_at IS NULL ORDER BY p.created_at DESC, p.id DESC LIMIT 200`, [place.subAccountId, place.accountId, row.id]);
      const invoices = await rows<InvoiceRow>(
        db,
        `SELECT i.*, ${INVOICE_REFUNDING_SQL} AS refunding_micros FROM payments.invoices i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.deleted_at IS NULL AND i.subscription_id = $3
          ORDER BY i.created_at DESC, i.id DESC LIMIT 200`,
        [place.subAccountId, place.accountId, row.id],
      );
      const renews = price !== undefined && (row.status === 'active' || row.status === 'past-due') && !row.cancel_at_period_end;
      const due = renews ? await chargeDue(context, deps, place, row, row.scheduled_price_id === null ? price : ((await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.scheduled_price_id])) ?? price), nextCharge(row)).catch(() => null) : null;
      const settings = await settingsOf(db, place);
      const at = dueOf(row, settings.retry_days);
      const c = price?.currency ?? 'USD';
      const links = await pageLinks(deps, place);
      return {
        ...subscriptionOut(row),
        productId: price?.product_id ?? null,
        productName: price?.product_name ?? null,
        unitAmount: price ? { amountMicros: num(row.unit_amount_micros ?? price.amount_micros), currency: price.currency } : null,
        recurring: price && price.interval !== null ? { interval: price.interval, every: price.every ?? 1 } : null,
        card: card ? cardOut(card) : null,
        nextCharge: due === null || at === null ? null : { at: new Date(at).toISOString(), listed: { amountMicros: due.listed, currency: c }, tax: { amountMicros: due.tax.amountMicros, currency: c }, total: { amountMicros: due.total, currency: c } },
        payments: payments.map((p) => paymentOut(p)),
        invoices: invoices.map((i) => invoiceOut(links, i, context)),
      };
    },
  });

  const update = payTool({
    name: 'payments.subscriptions.update',
    title: 'Change a subscription',
    description:
      "Changes the price, quantity or coupon of a running subscription. At once (the default), a dearer price is prorated: an invoice charges the difference for the rest of the period. At the period's end (at: 'period-end'), nothing is charged now: the subscription shows the switch as scheduled and renews on the new price and quantity when its period ends; asking at the period's end for its current price and quantity calls the switch off, as does a change made at once.",
    input: z.object({
      id: Id,
      priceId: Id.optional(),
      quantity: wholeNumber({ min: 1 }).optional(),
      couponCode: z.string().nullable().optional(),
      at: z.enum(['now', 'period-end']).optional(),
    }),
    output: z.object({ subscription: Subscription, proration: Invoice.nullable() }),
    tables: ['payments.subscriptions', 'payments.invoices', 'payments.sequences', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    includes: [SEND_MESSAGE],
    examples: [{ id: EXAMPLE_ID, quantity: 2 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await visibleSubscription(context, place, input.id);
      if (row.status === 'cancelled') throw invalid('id', 'This subscription is cancelled: start a new subscription instead.');
      const oldPrice = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
      const newPrice = input.priceId ? await recurringPrice(context, place, input.priceId) : oldPrice;
      if (!oldPrice || !newPrice) throw notFound();
      if (newPrice.currency !== oldPrice.currency) throw invalid('priceId', `This subscription is in ${oldPrice.currency}, and that price is in ${newPrice.currency}: cancel it and start a new one at that price instead.`);
      const quantity = input.quantity ?? row.quantity;
      const coupon =
        input.couponCode === undefined
          ? row.coupon_code
          : input.couponCode === null || input.couponCode === row.coupon_code
            ? input.couponCode
            : await subscriptionCoupon(context, place, input.couponCode, row.contact_id, newPrice, row.id);
      const couponFrom = coupon !== null && coupon !== row.coupon_code ? row.renewals + 1 : row.coupon_from;
      if (input.at === 'period-end') {
        const staying = newPrice.id === row.price_id && quantity === row.quantity;
        const scheduled: [string | null, number | null] = staying ? [null, null] : [newPrice.id, quantity];
        if (scheduled[0] === row.scheduled_price_id && scheduled[1] === row.scheduled_quantity && coupon === row.coupon_code) return kept(context, { subscription: subscriptionOut(row), proration: null });
        const changed = await change(context, place, row.id, `scheduled_price_id = $4, scheduled_quantity = $5, ${COUPON_SET}`, [...scheduled, coupon, couponFrom]);
        return { subscription: subscriptionOut(changed), proration: null };
      }
      if (newPrice.id === row.price_id && quantity === row.quantity && coupon === row.coupon_code) return kept(context, { subscription: subscriptionOut(row), proration: null });
      let proration = null;
      let paidLevel: { periodEnd: string; amountMicros: number } | null = null;
      const end = new Date(row.current_period_end).getTime();
      const sameCycle = oldPrice.interval === newPrice.interval && (oldPrice.every ?? 1) === (newPrice.every ?? 1);
      const unbilled = row.starts_at !== null && row.starts_at !== undefined && new Date(row.starts_at).getTime() > context.now();
      if (newPrice.currency === oldPrice.currency && !unbilled) {
        const current = { coupon_code: row.coupon_code, coupon_from: row.coupon_from, price_id: row.price_id, unit_amount_micros: row.unit_amount_micros ?? null, coupon_off_micros: row.coupon_off_micros ?? null };
        const before = await chargeAmount(context, place, { ...current, quantity: row.quantity }, oldPrice, row.renewals);
        const after = await chargeAmount(context, place, { ...current, quantity }, newPrice, row.renewals);
        const oldLength = end - periodStart(anchorOf(row), cycleOf(oldPrice), end);
        const newLength = sameCycle ? oldLength : end - periodStart(end, cycleOf(newPrice), end);
        const left = Math.max(0, Math.min(oldLength, end - context.now()));
        const paidUp = row.paid_up && new Date(row.paid_up.periodEnd).getTime() === end ? Math.max(before, row.paid_up.amountMicros) : before;
        const amount = sameCycle
          ? share(Math.max(0, after - paidUp), left, oldLength, newPrice.currency)
          : Math.max(0, share(after, left, newLength, newPrice.currency) - share(paidUp, left, oldLength, newPrice.currency));
        if (amount > 0) paidLevel = { periodEnd: new Date(end).toISOString(), amountMicros: Math.max(after, paidUp) };
        if (amount > 0) {
          const account = await accountOf(db, context.tenant, row.payment_account_id);
          const settings = await settingsOf(db, place);
          const issuedOn = today(context);
          const book = await taxBook(db, place, { settings, deps, paymentAccountId: row.payment_account_id });
          const tax = basisTax(await chargeBasis(db, place, book, row, { productId: newPrice.product_id, currency: newPrice.currency }), amount, newPrice.currency);
          const invoice = await insertInvoice(context, place, {
            contactId: row.contact_id,
            priced: totals(
              [
                {
                  id: uuidv7(),
                  kind: 'item',
                  productId: newPrice.product_id,
                  priceId: newPrice.id,
                  variantId: null,
                  description: 'The difference for the rest of the period',
                  quantity: 1,
                  unitMicros: amount,
                  discountMicros: null,
                  taxRateBps: tax.rateBps,
                  taxMicros: tax.amountMicros,
                  totalMicros: withTax(amount, tax, newPrice.currency),
                  optional: false,
                },
              ],
              newPrice.currency,
            ),
            issuedOn,
            dueOn: issuedOn,
            allowPartial: false,
            methods: settings.methods.invoices.filter((m) => methodsOf(deps, account).includes(m)),
            account,
            kind: 'proration',
            state: 'sent',
            subscriptionId: row.id,
          });
          const links = await pageLinks(deps, place);
          let charged = false;
          if (row.payment_method_id !== null) {
            try {
              const held = await invoiceRow(db, place, invoice.id, { lock: true });
              if (held) {
                await payInvoiceRow(context, deps, place, held, { method: 'card', paymentMethodId: row.payment_method_id });
                charged = true;
              }
            } catch (error) {
              if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
            }
          }
          if (!charged) {
            const contact = await contactInfo(db, place, row.contact_id);
            await sendInvoice(context, place, links, { row: invoice, name: contact?.name ?? '', email: contact?.email ?? null, phone: contact?.phone ?? null, takes: null }, ['email']);
          }
          proration = invoiceOut(links, (await invoiceRow(db, place, invoice.id)) ?? invoice, context);
        }
      }
      const set =
        `unit_amount_micros = CASE WHEN price_id = $4 THEN unit_amount_micros END, price_id = $4, quantity = $5, ${COUPON_SET}, scheduled_price_id = NULL, scheduled_quantity = NULL, paid_up = coalesce($8::jsonb, paid_up)`;
      const values = [newPrice.id, quantity, coupon, couponFrom, paidLevel === null ? null : JSON.stringify(paidLevel)];
      const changed = sameCycle ? await change(context, place, row.id, set, values) : await change(context, place, row.id, `${set}, period_anchor = current_period_end`, values);
      return { subscription: subscriptionOut(changed), proration };
    },
  });

  const pause = payTool({
    name: 'payments.subscriptions.pause',
    title: 'Pause or resume a subscription',
    description:
      "Pauses a subscription, optionally until a date: no renewal is charged while it is paused, and the periods that end meanwhile are not charged; a renewal payment still out (waiting for the payer's bank check) is called off, and a pause that called one off can only be corrected. Resuming (by hand, or on that date) charges nothing by itself; renewals start again at its next period end.",
    input: z.object({ id: Id, action: z.enum(['pause', 'resume']), resumesOn: LocalDate.optional() }),
    output: Subscription,
    tables: ['payments.subscriptions'],
    actionClass: 'reversible',
    action: 'edit',
    includes: [CALL_OFF],
    examples: [{ id: EXAMPLE_ID, action: 'pause' }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleSubscription(context, place, input.id);
      if (row.status === 'cancelled') throw invalid('id', 'This subscription is cancelled, so it cannot be paused or resumed: start a new subscription instead.');
      if (input.action === 'pause') {
        if (row.status === 'paused') return kept(context, subscriptionOut(row));
        const out = await pendingCharge(dbOf(context), place, row.id);
        const paused = await change(context, place, row.id, `status = 'paused', resumes_on = $4${out === null ? ', retrying = false' : ''}`, [input.resumesOn ?? null]);
        if (out === null) return subscriptionOut(paused);
        const off = await context.tools.call(CALL_OFF, { id: row.id });
        if (!off.ok) throw new ToolError(off.error);
        return subscriptionOut((await subscriptionRow(dbOf(context), place, row.id)) ?? paused);
      }
      if (row.status !== 'paused') return kept(context, subscriptionOut(row));
      return subscriptionOut(await resume(context, place, row, context.now()));
    },
  });

  const cancelNow = payTool({
    name: CANCEL_NOW,
    title: 'Cancel a subscription at once',
    description: "From inside payments.subscriptions.cancel only: ends a subscription at once, so it renews no more. It can only be corrected: start a new subscription.",
    input: z.object({ id: Id }),
    output: Subscription,
    tables: ['payments.subscriptions'],
    actionClass: 'compensatable',
    undo: { none: 'A subscription cancelled at once renews no more: start a new subscription instead.' },
    action: 'edit',
    includes: [CALL_OFF],
    nestedIn: ['payments.subscriptions.cancel'],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleSubscription(context, place, input.id);
      if (row.status === 'cancelled') return kept(context, subscriptionOut(row));
      const ended = await change(context, place, row.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false", []);
      if ((await pendingCharge(dbOf(context), place, row.id)) === null) return subscriptionOut(ended);
      const off = await context.tools.call(CALL_OFF, { id: row.id });
      if (!off.ok) throw new ToolError(off.error);
      return subscriptionOut(ended);
    },
  });

  const callOffTool = payTool({
    name: CALL_OFF,
    title: "Call off a subscription's payment still out",
    description:
      "From inside payments.subscriptions.pause and payments.subscriptions.cancel-now only: calls off at the payment provider a renewal payment of the subscription that is still out (held for the payer's bank check, or not answered), so nothing is taken for it. When the payer passed the check first, a cancelled subscription's payment is refunded and a paused one's pays its period. It can only be corrected.",
    input: z.object({ id: Id }),
    output: z.object({ payment: Payment.nullable() }),
    tables: ['payments.payments', 'payments.subscriptions', 'payments.refunds'],
    actionClass: 'compensatable',
    undo: { none: "A payment called off at the payment provider stays called off: charge the Contact again or refund them instead." },
    action: 'edit',
    nestedIn: ['payments.subscriptions.pause', CANCEL_NOW],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleSubscription(context, place, input.id);
      const settled = await callOffTry(context, deps, place, row.id);
      const out = { payment: settled === null ? null : paymentOut(settled) };
      return context.activity.recorded ? out : kept(context, out);
    },
  });

  const cancel = payTool({
    name: 'payments.subscriptions.cancel',
    title: 'Cancel a subscription',
    description:
      "Cancels a subscription now, or at the end of the period it is paid for (the default: it stays active until then and is not renewed). A cancel at the period's end can be undone until that end, which renews it again as before; a cancel now, or one whose period has ended, can only be corrected by starting a new subscription. A cancel now calls off a renewal payment still out (waiting for the payer's bank check), and refunds it if the payer passed the check first.",
    input: z.object({ id: Id, at: z.enum(['now', 'period-end']).default('period-end') }),
    output: Subscription,
    tables: ['payments.subscriptions'],
    actionClass: 'reversible',
    action: 'edit',
    includes: [CANCEL_NOW],
    examples: [{ id: EXAMPLE_ID, at: 'now' }, { id: EXAMPLE_ID, at: 'period-end' }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleSubscription(context, place, input.id);
      if (row.status === 'cancelled') return kept(context, subscriptionOut(row));
      if (input.at === 'now') {
        const ended = await context.tools.call(CANCEL_NOW, { id: row.id });
        if (!ended.ok) throw new ToolError(ended.error);
        return ended.data as z.output<typeof Subscription>;
      }
      if (row.cancel_at_period_end) return kept(context, subscriptionOut(row));
      return subscriptionOut(await change(context, place, row.id, 'cancel_at_period_end = true', []));
    },
  });

  const move = payTool({
    name: 'payments.subscriptions.move',
    title: 'Move a subscription to another Payment account',
    description:
      'Moves a subscription to another Payment account of the Sub-account: the Contact is sent a link to save a card on the new account, where the new subscription starts at the period end once the provider confirms the card, and the old one ends then; until then it renews on its account.',
    input: z.object({ id: Id, toPaymentAccountId: Id }),
    output: z.object({ subscription: Subscription, cardUrl: z.string() }),
    tables: ['payments.subscriptions', 'payments.card_links'],
    actionClass: 'compensatable',
    action: 'manage-settings',
    includes: [SEND_MESSAGE],
    sensitive: SETTING,
    examples: [{ id: EXAMPLE_ID, toPaymentAccountId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await visibleSubscription(context, place, input.id);
      if (row.status === 'cancelled') throw invalid('id', 'This subscription is cancelled.');
      if (row.payment_account_id === input.toPaymentAccountId) throw invalid('toPaymentAccountId', 'The subscription already runs on that Payment account.');
      const to = await accountOf(db, context.tenant, input.toPaymentAccountId);
      if (!to) throw notFound();
      if (!canTakePayments(to)) throw invalid('toPaymentAccountId', 'That Payment account cannot take payments yet.');
      const link = await makeCardLink(context, deps, place, { contactId: row.contact_id, account: to, agreement: null, subscription: { id: row.id, change: 'move' } });
      const cardUrl = link.url;
      const moved = await change(context, place, row.id, "status = 'moving', move_token = $4", [link.token]);
      const contact = await visibleContactOrMissing(context, place, row.contact_id, 'contact');
      if (contact.email) {
        await sendToContact(context, {
          contactId: row.contact_id,
          channel: 'email',
          to: contact.email,
          subject: 'Please add your card again',
          body: `Your subscription moves to a new payment account. Add your card here to keep it running: ${cardUrl}`,
          action: { label: 'Add your card', url: cardUrl },
          key: 'move',
        });
      }
      return { subscription: subscriptionOut(moved), cardUrl };
    },
  });

  const retry = payTool({
    name: 'payments.subscriptions.retry',
    title: 'Retry a failed renewal',
    description: 'Charges a past-due subscription again by hand, on its saved card.',
    input: z.object({ id: Id }),
    output: z.object({ subscription: Subscription, payment: Payment.nullable() }),
    tables: ['payments.subscriptions', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await visibleSubscription(context, place, input.id, { nowait: 'A retry is already running for this subscription.' });
      const outstanding = row.retrying && (row.status === 'active' || row.status === 'moving');
      if (row.status !== 'past-due' && !outstanding) throw invalid('id', 'This subscription is not past due, so there is nothing to retry.');
      const price = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
      const card = row.payment_method_id
        ? await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.payment_method_id])
        : undefined;
      const account = await accountOf(db, context.tenant, row.payment_account_id);
      if (!price) throw notFound();
      const owed = await chargeDue(context, deps, place, row, price, nextCharge(row));
      const due = dueOf(row, (await settingsOf(db, place)).retry_days);
      const pending = row.retrying && !pastAsking(context, due ?? context.now());
      const out = await pendingCharge(db, place, row.id);
      let payment: ChargedPayment | null = null;
      if (owed.total > 0 || out) {
        if (!card || card.removed_at !== null || !account) throw invalid('id', 'This subscription has no saved card to charge.');
        payment = await charge(context, deps, {
          place,
          account,
          amountMicros: owed.total,
          taxMicros: owed.tax.amountMicros,
          currency: price.currency,
          method: 'card',
          savedToken: card.provider_token,
          contactId: row.contact_id,
          customer: row.contact_id,
          description: 'Subscription renewal',
          subscriptionId: row.id,
          path: 'id',
          ...(out?.provider_key ? { idempotencyKey: out.provider_key } : pending ? { idempotencyKey: renewalKey(row) } : {}),
        });
        if (payment.status !== 'succeeded') return { subscription: subscriptionOut(await awaitAnswer(context, place, row, !unanswered(payment))), payment: paymentOut(payment) };
      }
      const changed = await paid(context, place, row, price, owed.basis);
      return { subscription: subscriptionOut(changed), payment: payment === null ? null : paymentOut(payment) };
    },
  });

  const renew = payTool({
    name: RENEW_TOOL,
    title: 'Renew a subscription',
    description:
      "For the engine's timers only: when a subscription's period ends, charges its saved card on the Payment account that holds it, and retries a failed renewal on the Sub-account's retry days; after the last retry it is cancelled or left unpaid, as the payment settings say. The Contact is told each time a payment fails, with a link to update their card, and when the subscription is cancelled; staff see a failed payment in Needs attention until it is paid.",
    input: DueEvent,
    output: z.object({ outcome: z.enum(['renewed', 'failed', 'cancelled', 'ended', 'waiting']), subscription: Subscription.nullable() }),
    tables: ['payments.subscriptions', 'payments.payments'],
    actionClass: 'compensatable',
    action: 'edit',
    principals: ['system'],
    platformCalls: ['conversations.send'],
    examples: [{ eventId: EXAMPLE_ID, type: RENEW_EVENT, recordKind: 'subscription', recordId: EXAMPLE_ID, data: { subscriptionId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const id = typeof input.data['subscriptionId'] === 'string' ? input.data['subscriptionId'] : null;
      const { due: isDue, row: found } = await dueUnder(context, place, input.eventId, 'subscription', id, (sid) => subscriptionRow(db, place, sid, { lock: true }));
      if (!isDue) return kept(context, { outcome: 'waiting' as const, subscription: null });
      if (!found || found.status === 'cancelled') return kept(context, { outcome: 'ended' as const, subscription: found ? subscriptionOut(found) : null });
      const now = context.now();
      let row = found;
      if (row.status === 'paused') {
        const at = resumeAt(row);
        if (at === null) return kept(context, { outcome: 'waiting' as const, subscription: subscriptionOut(row) });
        if (at > now) {
          await keepRenewal(context, row.id, at);
          return kept(context, { outcome: 'waiting' as const, subscription: subscriptionOut(row) });
        }
        row = await resume(context, place, row, at);
      }
      const settings = await settingsOf(db, place);
      const days = settings.retry_days;
      const waiting = (r: SubscriptionRow) => {
        const out = { outcome: 'waiting' as const, subscription: subscriptionOut(r) };
        return context.activity.recorded ? out : kept(context, out);
      };
      const endsNow = (r: SubscriptionRow) => r.cancel_at_period_end || r.moved_to_id !== null;
      const finish = async (r: SubscriptionRow) => {
        const ended = await change(context, place, r.id, "status = 'cancelled', cancel_at_period_end = false, retrying = false", []);
        context.activity.event({ type: 'payments.subscription.ended', schemaVersion: 1, recordKind: 'subscription', recordId: r.id, data: { subscriptionId: r.id, contactId: r.contact_id, movedToId: r.moved_to_id, attentionResolved: movingKey(r.id) } });
        return { outcome: 'ended' as const, subscription: subscriptionOut(ended) };
      };
      const notAnswered = async (r: SubscriptionRow, owed: string, product: string, askedAt: number) => {
        const marked = r.retrying ? r : await change(context, place, r.id, 'retrying = true', []);
        if (!pastAsking(context, askedAt)) {
          await keepRenewal(context, r.id, now + ASK_AGAIN_MS);
          return waiting(marked);
        }
        await cancelEvents(db, renewKey(r.id));
        context.activity.event({
          type: 'payments.subscription.payment-unknown',
          schemaVersion: 1,
          recordKind: 'subscription',
          recordId: r.id,
          data: {
            subscriptionId: r.id,
            attention: {
              key: failedKey(r.id),
              kind: 'subscription-payment-unknown',
              title: `The payment provider has not said whether a subscription payment of ${owed} for ${product} went through`,
              detail: 'It was asked again for a day with no answer, and asking again now could charge twice. Check the payment in the Payment account; if it was not taken, retry the payment.',
              about: { kind: 'subscription', id: r.id },
              fix: { label: 'Retry the payment', tool: 'payments.subscriptions.retry', input: { id: r.id }, url: null },
              deadline: null,
              right: { module: 'payments', action: 'edit' },
            },
          },
        });
        return { outcome: 'waiting' as const, subscription: subscriptionOut(marked) };
      };
      const out = await pendingCharge(db, place, row.id);
      if (out === null && row.status === 'past-due') {
        const after = days[row.retry_count];
        if (row.failed_at === null || after === undefined) return waiting(row);
        const due = new Date(row.failed_at).getTime() + after * DAY_MS;
        if (due > now) {
          await keepRenewal(context, row.id, due);
          return waiting(row);
        }
      } else if (out === null) {
        const end = new Date(row.current_period_end).getTime();
        if (end > now) {
          await keepRenewal(context, row.id, end);
          return waiting(row);
        }
        if (await boughtWithPending(db, place, row)) {
          await keepRenewal(context, row.id, now + CHECK_ASK_MS);
          return waiting(row);
        }
        if (endsNow(row) && !row.retrying) return finish(row);
        if (row.scheduled_price_id !== null) row = await switchScheduled(context, place, row);
      }
      const price = await one<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.price_id]);
      if (!price) throw new Error(`the subscription ${row.id} has no price`);
      const name = (await one<{ name: string }>(db, 'SELECT name FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, price.product_id]))?.name ?? 'your subscription';
      const card = row.payment_method_id
        ? await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.payment_method_id])
        : undefined;
      const account = await accountOf(db, context.tenant, row.payment_account_id);
      const due = await chargeDue(context, deps, place, row, price, nextCharge(row));
      const amount = due.total;
      let settled = amount === 0 && out === null;
      let reason: string | null = null;
      if (!settled && (!card || card.removed_at !== null || !account || !canTakePayments(account))) reason = 'There is no saved card to charge.';
      if (!settled && reason === null && card && account) {
        try {
          const payment = await charge(context, deps, {
            place,
            account,
            amountMicros: amount,
            taxMicros: due.tax.amountMicros,
            currency: price.currency,
            method: 'card',
            savedToken: card.provider_token,
            contactId: row.contact_id,
            customer: row.contact_id,
            description: `Subscription renewal: ${name}`,
            subscriptionId: row.id,
            path: 'id',
            idempotencyKey: out?.provider_key ?? renewalKey(row),
          });
          if (unanswered(payment)) return notAnswered(row, format(num(payment.amount_micros), payment.currency), name, out ? new Date(out.created_at).getTime() : (dueOf(row, days) ?? now));
          if (payment.status === 'succeeded') settled = true;
          else if (now - new Date(payment.created_at).getTime() < CHECK_WAIT_MS) return waiting(await awaitAnswer(context, place, row, true));
          else {
            const off = await callOff(context, deps, place, account, payment, 'Your bank asked you to confirm this payment, and it was not confirmed in time.');
            if (off === null) return waiting(await awaitAnswer(context, place, row, true));
            if (off.status === 'succeeded') settled = true;
            else reason = off.failure ?? 'The payment was not confirmed with the bank in time.';
          }
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          if (error.body.code !== 'invalid_input') throw error;
          if (row.retrying && row.status !== 'past-due' && endsNow(row)) return finish(row);
          reason = error.body.message;
        }
      }
      if (settled) {
        const renewed = await paid(context, place, row, price, due.basis);
        const card = await moveCard(db, place, renewed);
        if (card !== null && (await moveWhenFree(context, place, renewed, card))) return { outcome: 'renewed' as const, subscription: subscriptionOut((await subscriptionRow(db, place, row.id)) ?? renewed) };
        if (row.status === 'moving') {
          context.activity.event({
            type: 'payments.subscription.move-waiting',
            schemaVersion: 1,
            recordKind: 'subscription',
            recordId: row.id,
            data: {
              subscriptionId: row.id,
              attention: {
                key: movingKey(row.id),
                kind: 'subscription-moving',
                title: `The move of a subscription to ${name} is not finished`,
                detail: 'Its Contact has not added a card on the new Payment account yet, so it renewed on the old one. It moves once they add one.',
                about: { kind: 'subscription', id: row.id },
                fix: { label: 'Send the card link again', tool: 'payments.subscriptions.move', input: { id: row.id }, url: fixPage(context.tenant.subAccountId, 'settings/payment-accounts') },
                deadline: null,
                right: { module: 'payments', action: 'manage-settings' },
              },
            },
          });
        }
        return { outcome: 'renewed' as const, subscription: subscriptionOut(renewed) };
      }
      const why = reason ?? 'The payment was refused.';
      const waitingMove = await moveCard(db, place, row);
      if (waitingMove !== null && (await moveWhenFree(context, place, row, waitingMove, true))) {
        const ended = (await subscriptionRow(db, place, row.id)) ?? row;
        return { outcome: 'ended' as const, subscription: subscriptionOut(ended) };
      }
      const tries = row.status === 'past-due' ? row.retry_count + 1 : 0;
      const failedAt = row.status === 'past-due' && row.failed_at !== null ? new Date(row.failed_at).getTime() : now;
      const nextAfter = days[tries];
      if ((await cardLinkOf(db, row.id)) === null && account !== null && canTakePayments(account)) {
        await makeCardLink(context, deps, place, { contactId: row.contact_id, account, agreement: null, subscription: { id: row.id, change: 'card' } });
      }
      const cardUrlOf = async (changed: SubscriptionRow) => (changed.card_token === null ? null : (await pageLinks(deps, place)).card(changed.card_token));
      if (nextAfter === undefined && (row.status === 'past-due' || days.length === 0) && settings.retry_then_cancel) {
        const cancelled = await change(context, place, row.id, "status = 'cancelled', retry_count = $4, retrying = false", [tries], { cardLink: true });
        const cardUrl = await cardUrlOf(cancelled);
        context.activity.event({ type: 'payments.subscription.cancelled-unpaid', schemaVersion: 1, recordKind: 'subscription', recordId: row.id, data: { subscriptionId: row.id, contactId: row.contact_id, attentionResolved: failedKey(row.id) } });
        await sendToContact(context, {
          contactId: row.contact_id,
          channel: 'email',
          to: null,
          subject: 'Your subscription is cancelled',
          body: `Your subscription to ${name} is cancelled, because its payment did not go through after ${tries + 1} tries. ${cardUrl === null ? 'Reply to this email to start it again.' : `To start it again, add your card here: ${cardUrl}`}`,
          ...(cardUrl === null ? {} : { action: { label: 'Add your card', url: cardUrl } }),
          key: `cancelled-${row.id}`,
        });
        return { outcome: 'cancelled' as const, subscription: subscriptionOut(cancelled) };
      }
      const failed = await change(context, place, row.id, "status = 'past-due', retry_count = $4, failed_at = $5, retrying = false", [tries, new Date(failedAt)], { cardLink: true });
      const cardUrl = await cardUrlOf(failed);
      const owed = format(amount, price.currency);
      const retryOn = nextAfter === undefined ? null : new Date(failedAt + nextAfter * DAY_MS).toISOString().slice(0, 10);
      context.activity.event({
        type: 'payments.subscription.payment-failed',
        schemaVersion: 1,
        recordKind: 'subscription',
        recordId: row.id,
        data: {
          subscriptionId: row.id,
          contactId: row.contact_id,
          reason: why,
          attention: {
            key: failedKey(row.id),
            kind: 'subscription-payment-failed',
            title: `A subscription payment of ${owed} for ${name} failed`,
            detail: `${why} ${retryOn === null ? 'No retry is left: the subscription stays unpaid until it is paid.' : `It is tried again on ${retryOn}.`}`,
            about: { kind: 'subscription', id: row.id },
            fix: { label: 'Retry the payment', tool: 'payments.subscriptions.retry', input: { id: row.id }, url: null },
            deadline: null,
            right: { module: 'payments', action: 'edit' },
          },
        },
      });
      await sendToContact(context, {
        contactId: row.contact_id,
        channel: 'email',
        to: null,
        subject: 'Your payment did not go through',
        body: `We could not take the payment of ${owed} for your subscription to ${name}. ${why} ${cardUrl === null ? 'Reply to this email to update your card.' : `Update your card here and we will try again: ${cardUrl}`}`,
        ...(cardUrl === null ? {} : { action: { label: 'Update your card', url: cardUrl } }),
        key: `failed-${row.id}-${tries}`,
      });
      return { outcome: 'failed' as const, subscription: subscriptionOut(failed) };
    },
  });

  return [create, get, update, pause, cancel, cancelNow, callOffTool, move, retry, renew];
}
