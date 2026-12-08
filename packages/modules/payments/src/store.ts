// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { placeCurrency, type Place } from '@mados/record-core';
import { ToolError, type RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import { type AccountRow, type Clock, type PageLinks, canTakePayments, day, iso, num, one, rows, settingsOf, today } from './common.ts';
import { type StoredDiscount, type StoredLateFee, type StoredPart, type StoredTips, discountOut, lateFeeOut, nextPartDue, partsOut, tipsOut } from './invoice-terms.ts';
import { invoicingOut } from './invoicing.ts';
import { money } from './money.ts';
import type { PayerCheck, PaymentMethodKind } from './providers.ts';
import { productShared } from './records.ts';

type Out<T> = T;

export function accountOut(row: AccountRow) {
  return {
    id: row.id,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    subAccountId: row.sub_account_id,
    status: row.status,
    canTakePayments: canTakePayments(row),
    requirements: row.requirements,
    lossesCarriedBy: row.losses_carried_by,
    isDefault: row.is_default,
    createdAt: iso(row.created_at) ?? '',
  };
}

export interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  options: { option: string; values: string[] }[];
  allow_backorders: boolean;
  created_at: Date;
  trashed_at: Date | null;
  details?: ProductDetails;
}

export interface ProductDetails {
  imageUrl?: string;
  collection?: string;
  taxCode?: string;
  seo?: { title?: string; description?: string; handle?: string };
}

export interface PriceRow {
  id: string;
  product_id: string;
  amount_micros: string;
  currency: string;
  interval: 'day' | 'week' | 'month' | 'year' | null;
  every: number | null;
  active: boolean;
  position: number;
}

export interface VariantRow {
  id: string;
  product_id: string;
  options: Record<string, string>;
  sku: string;
  stock: number | null;
  price_micros: string | null;
  currency: string | null;
}

export function priceOut(p: PriceRow) {
  return { id: p.id, amount: money(p.amount_micros, p.currency), recurring: p.interval === null ? null : { interval: p.interval, every: p.every ?? 1 }, active: p.active };
}

export function variantUnit(price: Pick<PriceRow, 'amount_micros' | 'currency'>, variant: Pick<VariantRow, 'price_micros' | 'currency'> | null | undefined): number {
  return variant && variant.price_micros !== null && variant.currency === price.currency ? Number(variant.price_micros) : Number(price.amount_micros);
}

export function variantOut(v: VariantRow) {
  return { id: v.id, options: v.options, sku: v.sku, stock: v.stock, price: v.price_micros === null || v.currency === null ? null : money(v.price_micros, v.currency) };
}

export async function productOut(db: ClientBase, place: Place, row: ProductRow, visibility: RecordVisibility | null = null) {
  const prices = await rows<PriceRow>(db, 'SELECT * FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL ORDER BY position, created_at, id', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  const variants = await rows<VariantRow>(
    db,
    'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND product_id = $3 AND deleted_at IS NULL ORDER BY created_at, id',
    [place.subAccountId, place.accountId, row.id],
  );
  const shared = (await productShared(db, place, [row.id], visibility)).get(row.id);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    imageUrl: row.details?.imageUrl ?? null,
    collection: row.details?.collection ?? null,
    taxCode: row.details?.taxCode ?? null,
    seo: { title: row.details?.seo?.title ?? null, description: row.details?.seo?.description ?? null, handle: row.details?.seo?.handle ?? null },
    prices: prices.map(priceOut),
    options: row.options,
    variants: variants.map(variantOut),
    allowBackorders: row.allow_backorders,
    tags: shared?.tags ?? [],
    fields: shared?.fields ?? {},
    deletedAt: iso(row.trashed_at),
    createdAt: iso(row.created_at) ?? '',
  };
}

export async function productRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean; trashed?: boolean } = {}): Promise<ProductRow | null> {
  return (
    (await one<ProductRow>(
      db,
      `SELECT * FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${options.trashed ? '' : ' AND trashed_at IS NULL'}${options.lock ? ' FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export async function sellingPrice(db: ClientBase, place: Place, id: string): Promise<(PriceRow & { product_name: string; product_trashed: Date | null }) | null> {
  return (
    (await one<PriceRow & { product_name: string; product_trashed: Date | null }>(
      db,
      `SELECT p.*, pr.name AS product_name, pr.trashed_at AS product_trashed FROM payments.prices p
         JOIN payments.products pr ON pr.sub_account_id = p.sub_account_id AND pr.account_id = p.account_id AND pr.id = p.product_id
        WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 AND p.deleted_at IS NULL AND p.active AND pr.deleted_at IS NULL`,
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export interface TaxRateRow {
  id: string;
  label: string;
  rate_bps: number;
  country: string | null;
  city: string | null;
  region: string | null;
  product_ids: string[];
}

export function taxRateOut(r: TaxRateRow) {
  return { id: r.id, label: r.label, rateBps: r.rate_bps, region: r.country === null ? null : { country: r.country, city: r.city, region: r.region }, productIds: r.product_ids };
}

export async function taxRates(db: ClientBase, place: Place): Promise<(TaxRateRow & { created_at: Date })[]> {
  return rows<TaxRateRow & { created_at: Date }>(db, 'SELECT * FROM payments.tax_rates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [
    place.subAccountId,
    place.accountId,
  ]);
}

export async function settingsOut(db: ClientBase, place: Place) {
  const settings = await settingsOf(db, place);
  return {
    currency: await placeCurrency(db, place),
    pricesIncludeTax: settings.prices_include_tax,
    automaticTax: settings.automatic_tax,
    taxRates: (await taxRates(db, place)).map(taxRateOut),
    reminderDays: settings.reminder_days,
    lateFee: settings.late_fee_micros === null ? null : { amount: { amountMicros: Number(settings.late_fee_micros), currency: settings.late_fee_currency ?? 'USD' }, afterDays: settings.late_fee_after_days ?? 0 },
    retries: { afterDays: settings.retry_days, thenCancel: settings.retry_then_cancel },
    methods: settings.methods,
    guestCheckout: settings.guest_checkout,
    invoicing: invoicingOut(settings),
  };
}

export interface CouponRow {
  id: string;
  code: string;
  name: string | null;
  percent_off_bps: number | null;
  amount_off_micros: string | null;
  currency: string | null;
  product_ids: string[];
  starts_at: Date | null;
  ends_at: Date | null;
  max_redemptions: number | null;
  per_customer: number | null;
  duration: 'once' | 'repeating' | 'forever';
  cycles: number | null;
  redemptions: number;
  active: boolean;
  created_at: Date;
}

export function couponOut(c: CouponRow) {
  return {
    id: c.id,
    code: c.code,
    name: c.name ?? null,
    percentOffBps: c.percent_off_bps,
    amountOff: c.amount_off_micros === null ? null : money(c.amount_off_micros, c.currency ?? 'USD'),
    productIds: c.product_ids,
    startsAt: iso(c.starts_at),
    endsAt: iso(c.ends_at),
    maxRedemptions: c.max_redemptions,
    perCustomer: c.per_customer,
    duration: c.duration,
    cycles: c.cycles,
    redemptions: c.redemptions,
    active: c.active,
    createdAt: iso(c.created_at) ?? '',
  };
}

export interface ShippingRow {
  id: string;
  label: string;
  countries: string[];
  kind: 'flat' | 'weight' | 'total' | 'pickup';
  amount_micros: string | null;
  free_above_micros: string | null;
  currency: string;
  active: boolean;
}

export function shippingOut(s: ShippingRow) {
  return {
    id: s.id,
    label: s.label,
    countries: s.countries,
    kind: s.kind,
    amount: s.amount_micros === null ? null : money(s.amount_micros, s.currency),
    freeAbove: s.free_above_micros === null ? null : money(s.free_above_micros, s.currency),
    active: s.active,
  };
}

export interface StoredLine {
  id: string;
  kind: 'item' | 'late-fee';
  productId: string | null;
  priceId: string | null;
  variantId: string | null;
  description: string;
  quantity: number;
  unitMicros: number;
  discountMicros: number | null;
  taxRateBps: number;
  taxMicros: number;
  totalMicros: number;
  optional: boolean;
  chosen?: boolean;
  taxRateId?: string | null;
  partId?: string | null;
  feeNo?: number;
}

export function lineOut(l: StoredLine, currency: string) {
  return {
    id: l.id,
    kind: l.kind,
    productId: l.productId,
    priceId: l.priceId,
    description: l.description,
    quantity: l.quantity,
    unitAmount: money(l.unitMicros, currency),
    discount: l.discountMicros === null ? null : money(l.discountMicros, currency),
    taxRateId: l.taxRateId ?? null,
    taxRateBps: l.taxRateBps,
    tax: money(l.taxMicros, currency),
    total: money(l.totalMicros, currency),
    optional: l.optional,
  };
}

export interface InvoiceRow {
  id: string;
  number: string;
  kind: string;
  contact_id: string;
  company_id: string | null;
  opportunity_id: string | null;
  state: 'draft' | 'sent' | 'void';
  currency: string;
  lines: StoredLine[];
  subtotal_micros: string;
  tax_micros: string;
  total_micros: string;
  paid_micros: string;
  processing_micros: string;
  refunded_micros: string;
  issued_on: Date | string;
  due_on: Date | string;
  allow_partial: boolean;
  methods: PaymentMethodKind[];
  payment_account_id: string | null;
  pay_token: string;
  terms: string | null;
  sent_at: Date | null;
  voided_at: Date | null;
  created_at: Date;
  name: string | null;
  discount: StoredDiscount | null;
  automatic_tax: boolean | null;
  tips: StoredTips | null;
  payment_schedule: StoredPart[] | null;
  late_fee: StoredLateFee | null;
  attachments: { fileId: string; name: string; contentType: string; size: number }[];
  reminded_parts?: Record<string, number[]>;
  reminded_days?: number[];
  refunding_micros?: string;
  subscription_id?: string | null;
}

export function dueOf(row: Pick<InvoiceRow, 'total_micros' | 'paid_micros' | 'processing_micros'>): number {
  return Math.max(0, num(row.total_micros) - num(row.paid_micros) - num(row.processing_micros));
}

export const coveredOf = (row: Pick<InvoiceRow, 'paid_micros' | 'processing_micros'>): number => num(row.paid_micros) + num(row.processing_micros);

export function nextDueOn(row: Pick<InvoiceRow, 'due_on' | 'payment_schedule' | 'paid_micros' | 'processing_micros'>): string {
  return (row.payment_schedule ? nextPartDue(row.payment_schedule, coveredOf(row)) : null) ?? day(row.due_on);
}

function partsOverdue(row: InvoiceRow, clock: Clock): boolean {
  return row.payment_schedule !== null && row.payment_schedule !== undefined && num(row.paid_micros) < num(row.total_micros) && nextDueOn(row) < today(clock);
}

export function invoiceStatus(row: InvoiceRow, clock: Clock): Out<'draft' | 'sent' | 'processing' | 'partly-paid' | 'paid' | 'refunded' | 'partly-refunded' | 'overdue' | 'void'> {
  if (row.state === 'void') return 'void';
  if (row.state === 'draft') return 'draft';
  const total = num(row.total_micros);
  const paid = num(row.paid_micros);
  const refunded = refundedOf(row);
  if (paid > 0 && refunded >= paid) return 'refunded';
  if (refunded > 0) return 'partly-refunded';
  if (paid >= total && total > 0) return 'paid';
  if (num(row.processing_micros) > 0 && paid + num(row.processing_micros) >= total) return 'processing';
  if (paid > 0 && !partsOverdue(row, clock)) return 'partly-paid';
  if (nextDueOn(row) < today(clock)) return 'overdue';
  if (paid > 0) return 'partly-paid';
  if (num(row.processing_micros) > 0) return 'processing';
  return 'sent';
}

export function invoiceOut(links: PageLinks, row: InvoiceRow, clock: Clock) {
  const c = row.currency;
  const counted = row.lines.filter((l) => !l.optional || l.chosen === true);
  const discounted = counted.reduce((sum, l) => sum + (l.discountMicros ?? 0), 0);
  return {
    id: row.id,
    number: row.number,
    name: row.name ?? null,
    contactId: row.contact_id,
    companyId: row.company_id,
    opportunityId: row.opportunity_id,
    subscriptionId: row.subscription_id ?? null,
    status: invoiceStatus(row, clock),
    currency: c,
    lines: row.lines.map((l) => lineOut(l, c)),
    subtotal: money(num(row.subtotal_micros) + discounted, c),
    tax: money(row.tax_micros, c),
    total: money(row.total_micros, c),
    amountPaid: money(row.paid_micros, c),
    amountRefunded: money(refundedOf(row), c),
    amountRefunding: money(row.refunding_micros ?? 0, c),
    amountDue: money(row.state === 'void' ? 0 : dueOf(row), c),
    issuedOn: day(row.issued_on),
    dueOn: day(row.due_on),
    allowPartial: row.allow_partial,
    methods: row.methods,
    paymentAccountId: row.payment_account_id,
    payUrl: links.invoice(row.pay_token),
    sentAt: iso(row.sent_at),
    voidedAt: iso(row.voided_at),
    createdAt: iso(row.created_at) ?? '',
    terms: row.terms,
    discount: discountOut(row.discount ?? null, c),
    discountTotal: money(discounted, c),
    automaticTax: row.automatic_tax ?? null,
    tips: tipsOut(row.tips ?? null, c),
    paymentSchedule: row.payment_schedule ? partsOut(row.payment_schedule, coveredOf(row), c, today(clock), row.state === 'sent') : null,
    nextDueOn: nextDueOn(row),
    lateFee: lateFeeOut(row.late_fee ?? null, c),
    attachments: row.attachments ?? [],
  };
}

export async function invoiceRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<InvoiceRow | null> {
  return (
    (await one<InvoiceRow>(
      db,
      `SELECT i.*, ${INVOICE_REFUNDING_SQL} AS refunding_micros FROM payments.invoices i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.id = $3 AND i.deleted_at IS NULL${options.lock ? ' FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export interface PaymentRow {
  id: string;
  provider_payment_id: string | null;
  payment_account_id: string | null;
  amount_micros: string;
  currency: string;
  refunded_micros: string;
  method: string;
  status: 'processing' | 'succeeded' | 'failed';
  note: string | null;
  failure: string | null;
  contact_id: string | null;
  invoice_id: string | null;
  order_id: string | null;
  subscription_id: string | null;
  checkout_id: string | null;
  gift_card_id: string | null;
  duplicate: boolean;
  imported: boolean;
  provider_key: string | null;
  tax_micros: string;
  tip_micros: string;
  fee_micros: string;
  fee_refunded_micros: string;
  refunding_micros?: string;
  created_at: Date;
}

export const REFUNDING_SQL = `(SELECT coalesce(sum(r.amount_micros), 0) FROM payments.refunds r
   WHERE r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.payment_id = p.id AND r.status = 'pending' AND r.provider_refund_id IS NULL AND r.deleted_at IS NULL)`;

const REFUNDING_PART_SQL = `(SELECT coalesce(sum(r.amount_micros - r.fee_micros), 0) FROM payments.refunds r
   WHERE r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.payment_id = p.id AND r.status = 'pending' AND r.provider_refund_id IS NULL AND r.deleted_at IS NULL)`;

export const INVOICE_REFUNDING_SQL = `(SELECT coalesce(sum(LEAST(p.refunded_micros - p.fee_refunded_micros, p.amount_micros - p.tip_micros - p.fee_micros) - LEAST(GREATEST(p.refunded_micros - p.fee_refunded_micros - ${REFUNDING_PART_SQL}, 0), p.amount_micros - p.tip_micros - p.fee_micros)), 0)
   FROM payments.payments p WHERE p.sub_account_id = i.sub_account_id AND p.account_id = i.account_id AND p.invoice_id = i.id AND NOT p.duplicate AND p.deleted_at IS NULL)`;

export const refundedOf = (row: { refunded_micros: string; refunding_micros?: string | undefined }): number => Math.max(0, num(row.refunded_micros) - num(row.refunding_micros ?? 0));

export const subscriptionCharge = (p: Pick<PaymentRow, 'subscription_id' | 'checkout_id' | 'invoice_id'>): boolean => p.subscription_id !== null && p.checkout_id === null && p.invoice_id === null;

export const unanswered = (p: Pick<PaymentRow, 'status' | 'provider_payment_id' | 'provider_key'>): boolean => p.status === 'processing' && p.provider_payment_id === null && p.provider_key !== null;

export function paymentOut(p: PaymentRow & { check?: PayerCheck | null }) {
  return {
    ...(p.check ? { check: { url: p.check.url } } : {}),
    id: p.id,
    providerPaymentId: p.provider_payment_id,
    paymentAccountId: p.payment_account_id,
    amount: money(p.amount_micros, p.currency),
    tax: money(p.tax_micros, p.currency),
    tip: money(p.tip_micros ?? 0, p.currency),
    fee: money(p.fee_micros ?? 0, p.currency),
    refunded: money(refundedOf(p), p.currency),
    refunding: money(p.refunding_micros ?? 0, p.currency),
    method: p.method as 'card',
    status: p.status,
    note: p.note,
    contactId: p.contact_id,
    invoiceId: p.invoice_id,
    orderId: p.order_id,
    subscriptionId: p.subscription_id,
    imported: p.imported,
    createdAt: iso(p.created_at) ?? '',
  };
}

export async function paymentRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<PaymentRow | null> {
  return (
    (await one<PaymentRow>(
      db,
      `SELECT p.*, ${REFUNDING_SQL} AS refunding_micros FROM payments.payments p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = $3 AND p.deleted_at IS NULL${options.lock ? ' FOR UPDATE OF p' : ''}`,
      [place.subAccountId, place.accountId, id],
    )) ?? null
  );
}

export interface RefundRow {
  id: string;
  payment_id: string;
  fee_micros?: string;
  provider_refund_id: string | null;
  payment_account_id: string | null;
  amount_micros: string;
  currency: string;
  status: 'pending' | 'succeeded' | 'failed';
  reason: string | null;
  failure: string | null;
  provider_key: string | null;
  created_at: Date;
}

export function refundOut(r: RefundRow) {
  return { id: r.id, paymentId: r.payment_id, amount: money(r.amount_micros, r.currency), fee: money(r.fee_micros ?? 0, r.currency), status: r.status, paymentAccountId: r.payment_account_id, reason: r.reason, failure: r.failure };
}

export interface OrderLineStored {
  id: string;
  productId: string | null;
  priceId: string | null;
  variantId: string | null;
  description: string;
  quantity: number;
  fulfilled: number;
  unitMicros: number;
  totalMicros: number;
  stockTaken?: number;
  stockReleased?: number;
  tax?: { label: string; rateBps: number; amountMicros: number };
}

export function orderLineOut(l: OrderLineStored, currency: string) {
  return {
    id: l.id,
    productId: l.productId,
    priceId: l.priceId,
    variantId: l.variantId,
    description: l.description,
    quantity: l.quantity,
    fulfilled: l.fulfilled,
    unitAmount: money(l.unitMicros, currency),
    total: money(l.totalMicros, currency),
  };
}

export interface OrderRow {
  id: string;
  number: string;
  contact_id: string | null;
  lines: OrderLineStored[];
  currency: string;
  shipping_micros: string | null;
  pickup: boolean;
  tax_micros: string;
  discount_micros: string;
  total_micros: string;
  coupon_code: string | null;
  tracking: { carrier: string | null; number: string } | null;
  payment_account_id: string | null;
  subscription_id: string | null;
  imported: boolean;
  source: string | null;
  created_at: Date;
}

interface OrderPay {
  id: string;
  order_id: string;
  amount_micros: string;
  refunded_micros: string;
  status: string;
}

export async function ordersOut(db: ClientBase, place: Place, orders: readonly OrderRow[]) {
  const pays =
    orders.length === 0
      ? []
      : await rows<OrderPay>(
          db,
          `SELECT id, order_id, amount_micros, refunded_micros, status FROM payments.payments
            WHERE sub_account_id = $1 AND account_id = $2 AND order_id = ANY ($3::uuid[]) AND deleted_at IS NULL AND NOT duplicate ORDER BY created_at, id`,
          [place.subAccountId, place.accountId, orders.map((o) => o.id)],
        );
  const byOrder = new Map<string, OrderPay[]>();
  for (const p of pays) byOrder.set(p.order_id, [...(byOrder.get(p.order_id) ?? []), p]);
  return orders.map((o) => orderWith(o, byOrder.get(o.id) ?? []));
}

export async function orderOut(db: ClientBase, place: Place, o: OrderRow) {
  const [out] = await ordersOut(db, place, [o]);
  if (!out) throw new Error('the order vanished');
  return out;
}

function orderWith(o: OrderRow, pays: readonly OrderPay[]) {
  const paid = pays.filter((p) => p.status === 'succeeded').reduce((sum, p) => sum + num(p.amount_micros), 0);
  const refunded = pays.reduce((sum, p) => sum + num(p.refunded_micros), 0);
  const total = num(o.total_micros);
  const status = paid === 0 && total > 0 ? 'unpaid' : refunded === 0 ? (paid >= total ? 'paid' : 'unpaid') : refunded >= paid ? 'refunded' : 'partly-refunded';
  const done = o.lines.every((l) => l.fulfilled >= l.quantity);
  const any = o.lines.some((l) => l.fulfilled > 0);
  const c = o.currency;
  return {
    id: o.id,
    number: o.number,
    contactId: o.contact_id,
    status: status as 'paid',
    fulfilment: done ? ('fulfilled' as const) : any ? ('partial' as const) : ('unfulfilled' as const),
    lines: o.lines.map((l) => orderLineOut(l, c)),
    shipping: o.shipping_micros === null ? null : money(o.shipping_micros, c),
    pickup: o.pickup,
    tax: money(o.tax_micros, c),
    discount: money(o.discount_micros, c),
    total: money(o.total_micros, c),
    couponCode: o.coupon_code,
    tracking: o.tracking,
    paymentIds: pays.map((p) => p.id),
    paymentAccountId: o.payment_account_id,
    subscriptionId: o.subscription_id,
    imported: o.imported,
    source: o.source,
    createdAt: iso(o.created_at) ?? '',
  };
}

export interface SubscriptionRow {
  id: string;
  contact_id: string;
  price_id: string;
  quantity: number;
  status: 'active' | 'paused' | 'past-due' | 'cancelled' | 'moving';
  payment_account_id: string;
  payment_method_id: string | null;
  current_period_end: Date;
  cancel_at_period_end: boolean;
  resumes_on: Date | string | null;
  coupon_code: string | null;
  moved_to_id: string | null;
  move_token: string | null;
  retrying: boolean;
  renewals: number;
  retry_count: number;
  failed_at: Date | null;
  card_token: string | null;
  period_anchor: Date | null;
  checkout_id: string | null;
  coupon_from: number;
  scheduled_price_id: string | null;
  scheduled_quantity: number | null;
  tax_basis: unknown;
  created_at: Date;
  paid_up?: { periodEnd: string; amountMicros: number } | null;
  starts_at?: Date | null;
  unit_amount_micros?: string | null;
  coupon_off_micros?: string | null;
}

export function subscriptionOut(s: SubscriptionRow) {
  return {
    id: s.id,
    contactId: s.contact_id,
    priceId: s.price_id,
    quantity: s.quantity,
    status: s.status,
    paymentAccountId: s.payment_account_id,
    paymentMethodId: s.payment_method_id,
    currentPeriodEnd: iso(s.current_period_end) ?? '',
    cancelAtPeriodEnd: s.cancel_at_period_end,
    resumesOn: s.resumes_on === null ? null : day(s.resumes_on),
    couponCode: s.coupon_code,
    movedToId: s.moved_to_id,
    scheduledChange: s.scheduled_price_id === null ? null : { priceId: s.scheduled_price_id, quantity: s.scheduled_quantity ?? s.quantity, at: iso(s.current_period_end) ?? '' },
    createdAt: iso(s.created_at) ?? '',
    startsAt: iso(s.starts_at ?? null),
  };
}

export async function subscriptionRow(db: ClientBase, place: Place, id: string, options: { lock?: boolean; nowait?: string } = {}): Promise<SubscriptionRow | null> {
  const lock = options.lock ? (options.nowait === undefined ? ' FOR UPDATE' : ' FOR UPDATE NOWAIT') : '';
  try {
    return (
      (await one<SubscriptionRow>(
        db,
        `SELECT * FROM payments.subscriptions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${lock}`,
        [place.subAccountId, place.accountId, id],
      )) ?? null
    );
  } catch (error) {
    if (options.nowait !== undefined && (error as { code?: unknown }).code === '55P03') throw new ToolError({ code: 'invalid_input', message: options.nowait, fields: [{ path: 'id', message: options.nowait }] });
    throw error;
  }
}

export interface CardRow {
  id: string;
  contact_id: string;
  payment_account_id: string;
  provider_token: string;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
  agreement_text: string;
  agreement_at: Date;
  removed_at: Date | null;
}

export function cardOut(c: CardRow) {
  return {
    id: c.id,
    contactId: c.contact_id,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.exp_month,
    expYear: c.exp_year,
    paymentAccountId: c.payment_account_id,
    agreement: { text: c.agreement_text, at: iso(c.agreement_at) ?? '' },
    removedAt: iso(c.removed_at),
  };
}

export async function contactCardRow(db: ClientBase, place: Place, contactId: string): Promise<CardRow | null> {
  return (
    (await one<CardRow>(
      db,
      'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND deleted_at IS NULL AND removed_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1',
      [place.subAccountId, place.accountId, contactId],
    )) ?? null
  );
}

export async function cardRow(db: ClientBase, place: Place, id: string): Promise<CardRow | null> {
  return (
    (await one<CardRow>(db, 'SELECT * FROM payments.cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, id])) ??
    null
  );
}
