// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import { DueEvent } from '@mados/engine';
import { normalisePhone } from '@mados/shared/phone';
import { PRINCIPALS, actingUser, addOwnedFile, canSee, exportOwner, findRecords, mayDo, hiddenKeys, holdsJson, json, loadFields, phoneCountry, readHolds, recordsWith, toCsv, type FileOwner, type Filter as FilterShape, type Place } from '@mados/record-core';
import { kept, queryBoolean, sameValue, ToolError, uuidv7, wholeNumber, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import {
  type AccountRow,
  type Deps,
  type PageLinks,
  KIND_TABLES,
  MODULE,
  STAFF_AND_VISITORS,
  accountOf,
  canTakePayments,
  dbOf,
  invalid,
  iso,
  logRow,
  maskedGiftCode,
  nextNumber,
  notFound,
  num,
  one,
  pageExpiry,
  pageLinks,
  payTool,
  placeOf,
  providerOf,
  rows,
  salesAccount,
  SEND_MESSAGE,
  settingsOf,
  snap,
  payableOn,
  lockUnder,
  retakeUnder,
  gaveWay,
  stillLive,
  takeReferenced,
  toPayer,
} from '../common.ts';
import { checkoutTheme } from '../checkout-theme.ts';
import { type CouponCustomer, couponFits, couponFor, couponOff, redeemCoupon, releaseCoupon } from '../coupons.ts';
import { type ChargedPayment, charge, disputesOf, providerWord, receipt, record, refund, refundableMicros } from '../ledger.ts';
import { CHECKOUT_FEE_METHODS, confirmedFee, feeShown, payerFee, payerOnPage } from '../processing-fees.ts';
import { ListInput, type SortFields, contactWords, holdsWords, pageOf, sorted } from '../listing.ts';
import { CHECKOUT_STATUS_SQL, ManualMethodKind, awaitsByHand, isManualMethod, keepRelease, manualMethods, offeredManualMethods, releaseAt, releaseDaysIn } from '../manual-methods.ts';
import { type Money as Amount, add, allot, format, isWholeMinor, subtract, sum, times } from '../money.ts';
import { type ModuleCharge, type Reported, REPORT_TOOLS, reportPaid, reportTakes } from '../references.ts';
import { type Buyer, type TaxBook, buyerAt, saleTax, startBasis, taxBook } from '../tax.ts';
import { businessName, confirmCardSetup, makeCardLink } from '../card-link-store.ts';
import { keepRenewal, periodAfter } from '../renewals.ts';
import { endUnpaidCheckout, endUnpaidSubscription, subscriptionCreated } from './subscriptions.ts';
import {
  BankCheck,
  Checkout,
  CheckoutPage,
  CheckoutStatus,
  Customer,
  EXAMPLE_ID,
  ExportJob,
  Filter,
  Id,
  LinkItem,
  Money,
  MoneyInput,
  Order,
  PageInput,
  PaymentLink,
  Payment,
  PostalAddress,
  Transaction,
  TransactionSource,
  jsonParam,
  listParam,
  page,
  z,
} from '../schemas.ts';
import {
  type CouponRow,
  type OrderLineStored,
  type OrderRow,
  type PaymentRow,
  type ShippingRow,
  type VariantRow,
  cardRow,
  orderLineOut,
  orderOut,
  ordersOut,
  paymentOut,
  paymentRow,
  sellingPrice,
  shippingOut,
  variantUnit,
  REFUNDING_SQL,
  refundedOf,
} from '../store.ts';

async function buyerContact(context: ToolContext, customer: { email?: string | undefined; phone?: string | undefined; firstName?: string | undefined; lastName?: string | undefined }): Promise<{ id: string | null; refused?: string }> {
  const email = customer.email?.trim() || undefined;
  const phone = customer.phone?.trim() || undefined;
  if (email === undefined && phone === undefined) return { id: null };
  const upsert = await context.tools.call('contacts.upsert', {
    ...(customer.firstName ? { firstName: customer.firstName } : {}),
    ...(customer.lastName ? { lastName: customer.lastName } : {}),
    ...(email === undefined ? {} : { email }),
    ...(phone === undefined ? {} : { phone }),
    fillBlankName: true,
  });
  if (!upsert.ok) return upsert.error.code === 'invalid_input' ? { id: null, refused: upsert.error.fields?.[0]?.message ?? upsert.error.message } : { id: null };
  return { id: (upsert.data as { contact?: { id?: string } }).contact?.id ?? null };
}

export { pageOf };

export function checkRange(from: string | undefined, to: string | undefined): void {
  if (from !== undefined && to !== undefined && to < from) throw invalid('to', `The range ends (${to}) before it starts (${from}).`);
}

export interface LinkRow {
  id: string;
  name: string | null;
  token: string;
  active: boolean;
  items: { priceId: string; quantity: number; adjustable: { min: number; max: number } | null }[];
  payment_account_id: string | null;
  created_at: Date;
}

export function linkOut(links: PageLinks, l: LinkRow) {
  return { id: l.id, name: l.name ?? null, url: links.paymentLink(l.token), active: l.active, items: l.items, paymentAccountId: l.payment_account_id, createdAt: iso(l.created_at) ?? '' };
}

async function linkRow(db: ClientBase, place: Place, where: { id?: string; token?: string }, lock = false): Promise<LinkRow | null> {
  return (
    (await one<LinkRow>(
      db,
      `SELECT * FROM payments.links WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ${where.id ? 'id = $3::uuid' : 'token = $3'}${lock ? ' FOR UPDATE' : ''}`,
      [place.subAccountId, place.accountId, where.id ?? where.token],
    )) ?? null
  );
}

async function checkLinkItems(db: ClientBase, place: Place, items: z.output<typeof LinkItem>[]): Promise<void> {
  let currency: string | null = null;
  for (const [i, item] of items.entries()) {
    const price = await sellingPrice(db, place, item.priceId);
    if (!price || price.product_trashed !== null) throw notFound();
    if (currency !== null && price.currency !== currency) throw invalid(`items.${i}.priceId`, `Every item of one payment link is in one currency; this price is in ${price.currency}, the others in ${currency}.`);
    currency = price.currency;
    if (item.adjustable && item.adjustable.min > item.adjustable.max) throw invalid(`items.${i}.adjustable`, 'The least is more than the most.');
  }
}

interface CheckoutItem {
  lineId: string;
  priceId: string | null;
  variantId: string | null;
  quantity: number;
  seenMicros: number | null;
  charge?: ModuleCharge;
}

function chargeItem(context: ToolContext, item: { amount: { amountMicros: number; currency: string }; name: string; reference: { kind: string; id: string }; quantity: number }, n: number): CheckoutItem {
  ownReference(context, item.reference, 'prices a line it sells');
  if (item.amount.amountMicros <= 0 || !isWholeMinor(item.amount.amountMicros, item.amount.currency)) throw invalid(`items.${n}.amount`, 'Charge a positive amount in whole minor units, such as cents.');
  return {
    lineId: uuidv7(),
    priceId: null,
    variantId: null,
    quantity: item.quantity,
    seenMicros: null,
    charge: { name: item.name, amountMicros: item.amount.amountMicros, currency: item.amount.currency, reference: item.reference },
  };
}

function ownReference(context: ToolContext, reference: { kind: string; id: string }, what: string): void {
  const caller = context.via?.at(-1) ?? '';
  const module = reference.kind.split('.')[0] ?? '';
  if (module === '' || !caller.startsWith(`${module}.`)) {
    throw new ToolError({ code: 'forbidden', message: `Only ${module || 'the module it names'} ${what}, inside its own call; sell a price from the catalogue instead.` });
  }
}

function cardAgreement(business: string, recurring: number, upsells: boolean): string | null {
  const renewals = recurring > 0 ? `${recurring > 1 ? "these subscriptions'" : "this subscription's"} renewals until I cancel` : null;
  const offers = upsells ? 'an offer I accept after paying' : null;
  if (renewals === null && offers === null) return null;
  return `I agree that ${business || 'this business'} may charge this card for ${[renewals, offers].filter((x) => x !== null).join(', and for ')}.`;
}

interface Quote {
  lines: OrderLineStored[];
  meta: { productId: string; recurring: { interval: string; every: number } | null; variant: VariantRow | null; untaxed?: true }[];
  items: CheckoutItem[];
  changes: { lineId: string | null; kind: 'price' | 'sold-out' | 'removed'; message: string }[];
  currency: string;
  subtotal: number;
  discount: number;
  shipping: number | null;
  tax: number;
  total: number;
  options: ShippingRow[];
  coupon: CouponRow | null;
  off: number[];
  buyer: Buyer;
  book: TaxBook;
}

async function quote(
  db: ClientBase,
  place: Place,
  items: CheckoutItem[],
  options: {
    couponCode: string | null;
    customer: CouponCustomer;
    address: z.output<typeof Customer>['address'] | null;
    shippingRateId?: string | null;
    pickup?: boolean;
    lockStock?: boolean;
    lockCoupon?: boolean;
    now: number;
    tax: { deps: Deps; paymentAccountId: string | null };
  },
): Promise<Quote> {
  const settings = await settingsOf(db, place);
  const lines: OrderLineStored[] = [];
  const meta: Quote['meta'] = [];
  const kept: CheckoutItem[] = [];
  const changes: Quote['changes'] = [];
  let currency: string | null = null;
  const variantIds = [...new Set(items.flatMap((i) => (i.variantId ? [i.variantId] : [])))].sort();
  const unnamed = [...new Set(items.flatMap((i) => (i.variantId || i.priceId === null ? [] : [i.priceId])))].sort();
  const variants = new Map<string, VariantRow>();
  const ofProduct = new Map<string, VariantRow[]>();
  if (variantIds.length || unnamed.length) {
    for (const v of await rows<VariantRow>(
      db,
      `SELECT v.* FROM payments.variants v WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.deleted_at IS NULL
          AND (v.id = ANY ($3::uuid[]) OR v.product_id IN (SELECT p.product_id FROM payments.prices p WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = ANY ($4::uuid[])))
        ORDER BY v.id${options.lockStock ? ' FOR UPDATE OF v' : ''}`,
      [place.subAccountId, place.accountId, variantIds, unnamed],
    )) {
      variants.set(v.id, v);
      ofProduct.set(v.product_id, [...(ofProduct.get(v.product_id) ?? []), v]);
    }
  }
  const taken = new Map<string, number>();
  for (const item of items) {
    if (item.charge) {
      const c = item.charge;
      if (currency !== null && c.currency !== currency) throw invalid('items', 'Every item of one checkout is in one currency.');
      currency = c.currency;
      kept.push(item);
      lines.push({ id: item.lineId, productId: null, priceId: null, variantId: null, description: c.name, quantity: item.quantity, fulfilled: 0, unitMicros: c.amountMicros, totalMicros: times({ amountMicros: c.amountMicros, currency: c.currency }, item.quantity, 'items').amountMicros });
      meta.push({ productId: '', recurring: null, variant: null, untaxed: true });
      continue;
    }
    if (item.priceId === null) continue;
    const price = await sellingPrice(db, place, item.priceId);
    if (!price || price.product_trashed !== null || !price.active) {
      changes.push({ lineId: item.lineId, kind: 'removed', message: `${price?.product_name ?? 'An item'} is no longer sold, so it was removed.` });
      continue;
    }
    const product = await one<{ allow_backorders: boolean }>(db, 'SELECT allow_backorders FROM payments.products WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      price.product_id,
    ]);
    let variant: VariantRow | null;
    let unit = Number(price.amount_micros);
    let description = price.product_name;
    if (!item.variantId) {
      const own = ofProduct.get(price.product_id) ?? [];
      const single = own.length === 1 && own[0] && Object.keys(own[0].options).length === 0 ? own[0] : null;
      if (single === null && own.length > 0 && own.some((v) => v.stock !== null)) {
        changes.push({ lineId: item.lineId, kind: 'removed', message: `${description} comes in several options, each with its own stock: choose one. It was removed.` });
        continue;
      }
      variant = single;
    } else {
      variant = variants.get(item.variantId) ?? null;
      if (!variant || variant.product_id !== price.product_id) throw notFound();
    }
    if (variant) {
      unit = variantUnit(price, variant);
      if (Object.keys(variant.options).length > 0) description = `${description} (${Object.values(variant.options).join(', ')})`;
      const left = (variant.stock ?? Number.POSITIVE_INFINITY) - (taken.get(variant.id) ?? 0);
      if (variant.stock !== null && !product?.allow_backorders && left < item.quantity) {
        changes.push({ lineId: item.lineId, kind: 'sold-out', message: `${description} is sold out, so it was removed.` });
        continue;
      }
      taken.set(variant.id, (taken.get(variant.id) ?? 0) + item.quantity);
    }
    if (currency !== null && price.currency !== currency) throw invalid('items', 'Every item of one checkout is in one currency.');
    currency = price.currency;
    if (item.seenMicros !== null && item.seenMicros !== unit) {
      changes.push({ lineId: item.lineId, kind: 'price', message: `${description} now costs ${format(unit, price.currency)} (it was ${format(item.seenMicros, price.currency)}).` });
    }
    kept.push(item);
    const lineTotal = times({ amountMicros: unit, currency: price.currency }, item.quantity, 'items').amountMicros;
    lines.push({ id: item.lineId, productId: price.product_id, priceId: price.id, variantId: variant?.id ?? null, description, quantity: item.quantity, fulfilled: 0, unitMicros: unit, totalMicros: lineTotal });
    meta.push({ productId: price.product_id, recurring: price.interval === null ? null : { interval: price.interval, every: price.every ?? 1 }, variant });
  }
  const c = currency ?? 'USD';
  const amount = (micros: number, inCurrency = c): Amount => ({ amountMicros: micros, currency: inCurrency });
  const subtotal = sum(c, lines.map((l) => amount(l.totalMicros)), 'items').amountMicros;
  const found = await couponFor(db, place, options.couponCode, { ...(options.lockCoupon ? { lock: true } : {}), customer: options.customer, now: options.now });
  const coupon = found && couponFits(found, c) ? found : null;
  const couponed = (i: number): boolean => coupon !== null && (coupon.product_ids.length === 0 || coupon.product_ids.includes(meta[i]?.productId ?? ''));
  const couponBase = sum(c, lines.filter((_, i) => couponed(i)).map((l) => amount(l.totalMicros)), 'couponCode').amountMicros;
  const discount = coupon ? couponOff(coupon, couponBase, c) : 0;
  const all = await rows<ShippingRow>(db, 'SELECT * FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND active AND deleted_at IS NULL ORDER BY created_at, id', [
    place.subAccountId,
    place.accountId,
  ]);
  const country = options.address?.country ?? null;
  const fitting = all.filter(
    (r) => r.currency === c && (r.kind === 'pickup' || (country !== null ? r.countries.length === 0 || r.countries.includes(country) : r.countries.length === 0)),
  );
  let shipping: number | null = null;
  if (!options.pickup && options.shippingRateId) {
    const rate = fitting.find((r) => r.id === options.shippingRateId);
    if (!rate) {
      const other = all.find((r) => r.id === options.shippingRateId && r.currency !== c);
      throw invalid('shippingRateId', other ? `That shipping rate is in ${other.currency}, and this order is in ${c}.` : `That shipping rate does not ship to ${country ?? 'this address'}.`);
    }
    const free = rate.free_above_micros !== null && subtotal - discount >= num(rate.free_above_micros);
    shipping = free ? 0 : add(amount(0), amount(num(rate.amount_micros), rate.currency), 'shippingRateId').amountMicros;
  }
  const book = await taxBook(db, place, { settings, ...options.tax });
  const buyer = buyerAt(options.address);
  let tax = 0;
  const off = allot(discount, lines.map((l, i) => (couponed(i) ? l.totalMicros : 0)), c);
  for (const [i, l] of lines.entries()) {
    if (meta[i]?.untaxed) continue;
    const base = l.totalMicros - (off[i] ?? 0);
    const lineTax = await saleTax(book, { productId: meta[i]?.productId ?? null, amountMicros: base, currency: c }, buyer);
    if (lineTax.rateBps === 0) continue;
    l.tax = { label: lineTax.label, rateBps: lineTax.rateBps, amountMicros: lineTax.amountMicros };
    tax += lineTax.amountMicros;
  }
  const total = sum(c, [subtract(amount(subtotal), amount(discount)), amount(shipping ?? 0), amount(book.inclusive ? 0 : tax)], 'items').amountMicros;
  return { lines, meta, items: kept, changes, currency: c, subtotal, discount, shipping, tax, total, options: fitting, coupon, off, buyer, book };
}

interface CheckoutRow {
  id: string;
  status: Exclude<z.output<typeof CheckoutStatus>, 'awaiting-payment'>;
  shown_status?: z.output<typeof CheckoutStatus>;
  email: string | null;
  phone: string | null;
  contact_id: string | null;
  customer: z.output<typeof Customer>;
  items: CheckoutItem[];
  coupon_code: string | null;
  link_id: string | null;
  cart_id: string | null;
  payment_account_id: string | null;
  order_id: string | null;
  subscription_id: string | null;
  payment_id: string | null;
  shown_total_micros: string | null;
  reference: { kind: string; id: string } | null;
  ships: boolean;
  upsell_price_ids: string[];
  card_link_id: string | null;
  return_url: string | null;
  created_at: Date;
}

function customerOf(row: CheckoutRow): CouponCustomer {
  return { email: row.email, contactId: row.contact_id };
}

function upsellQuote(db: ClientBase, place: Place, deps: Deps, row: CheckoutRow, priceId: string, paymentAccountId: string, now: number, lockStock = false): Promise<Quote> {
  return quote(db, place, [{ lineId: uuidv7(), priceId, variantId: null, quantity: 1, seenMicros: null }], { couponCode: null, customer: customerOf(row), address: row.customer.address ?? null, now, tax: { deps, paymentAccountId }, lockStock });
}

async function needsShipping(db: ClientBase, place: Place, row: Pick<CheckoutRow, 'ships' | 'items' | 'link_id' | 'cart_id'>, currency: string): Promise<boolean> {
  if ((row.link_id === null && row.cart_id === null) || !row.ships || !row.items.some((i) => i.priceId !== null && i.charge === undefined)) return false;
  const rate = await one(db, "SELECT 1 FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND currency = $3 AND kind <> 'pickup' AND active AND deleted_at IS NULL LIMIT 1", [
    place.subAccountId,
    place.accountId,
    currency,
  ]);
  return rate !== undefined;
}

type ShippingChoice = { address?: z.output<typeof PostalAddress>; shippingRateId?: string; pickup?: boolean };

async function takeStock(context: ToolContext, place: Place, lines: OrderLineStored[]): Promise<void> {
  const db = dbOf(context);
  const sold = new Map<string, number>();
  lines.forEach((l) => {
    if (l.variantId) sold.set(l.variantId, (sold.get(l.variantId) ?? 0) + l.quantity);
  });
  const taken = new Map<string, number>();
  for (const [variantId, n] of [...sold].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const before = await snap(db, 'variant', place, variantId, { lock: true });
    const stock = before?.value['stock'];
    taken.set(variantId, typeof stock === 'number' ? Math.min(Math.max(stock, 0), n) : 0);
    await db.query('UPDATE payments.variants SET stock = CASE WHEN stock IS NULL THEN NULL ELSE GREATEST(stock - $4, 0) END, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      variantId,
      n,
    ]);
    await logRow(context, 'variant', place, variantId, before);
  }
  for (const line of lines) {
    if (!line.variantId) continue;
    const left = taken.get(line.variantId) ?? 0;
    line.stockTaken = Math.min(left, line.quantity);
    taken.set(line.variantId, left - line.stockTaken);
  }
}

export async function checkoutOut(db: ClientBase, deps: Deps, place: Place, row: CheckoutRow, now: number, links: PageLinks, q?: Quote, choice: ShippingChoice = {}) {
  let priced: Pick<Quote, 'lines' | 'currency' | 'subtotal' | 'discount' | 'shipping' | 'tax' | 'total' | 'options' | 'changes'> | undefined = q;
  const placedOrder = row.order_id !== null && (row.shown_status === 'awaiting-payment' || row.status === 'paid' || row.status === 'recovered');
  if (!priced && placedOrder && row.order_id !== null) {
    const placed = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, row.order_id]);
    if (placed) {
      const c = placed.currency;
      priced = {
        lines: placed.lines,
        currency: c,
        subtotal: sum(c, placed.lines.map((l) => ({ amountMicros: l.totalMicros, currency: c })), 'items').amountMicros,
        discount: num(placed.discount_micros),
        shipping: placed.shipping_micros === null ? null : num(placed.shipping_micros),
        tax: num(placed.tax_micros),
        total: num(placed.total_micros),
        options: [],
        changes: [],
      };
    }
  }
  if (!priced) {
    const tax = { deps, paymentAccountId: row.payment_account_id };
    const shipping = { address: choice.address ?? row.customer.address ?? null, shippingRateId: choice.shippingRateId ?? null, pickup: choice.pickup === true };
    try {
      priced = await quote(db, place, row.items, { couponCode: row.status === 'open' || row.status === 'abandoned' || row.status === 'failed' ? row.coupon_code : null, customer: customerOf(row), now, tax, ...shipping });
    } catch {
      priced = await quote(db, place, row.items, { couponCode: null, customer: customerOf(row), now, tax, ...shipping });
    }
  }
  const c = priced.currency;
  return {
    id: row.id,
    status: row.shown_status ?? row.status,
    email: row.email,
    phone: row.phone,
    contactId: row.contact_id,
    lines: priced.lines.map((l) => orderLineOut(l, c)),
    subtotal: { amountMicros: priced.subtotal, currency: c },
    discount: { amountMicros: priced.discount, currency: c },
    shipping: priced.shipping === null ? null : { amountMicros: priced.shipping, currency: c },
    tax: { amountMicros: priced.tax, currency: c },
    total: { amountMicros: priced.total, currency: c },
    couponCode: row.coupon_code,
    shippingOptions: priced.options.map(shippingOut),
    changes: priced.changes,
    orderId: row.order_id,
    subscriptionId: row.subscription_id,
    payUrl: links.checkout(row.id),
    createdAt: iso(row.created_at) ?? '',
  };
}

export async function reportedCheckout(db: ClientBase, place: Place, by: { checkoutId?: string | null; orderId?: string | null }): Promise<Reported | null> {
  if (!by.checkoutId && !by.orderId) return null;
  return (
    (await one<{ items: CheckoutItem[]; reference: { kind: string; id: string } | null }>(
      db,
      `SELECT c.items, c.reference FROM payments.checkouts c WHERE c.sub_account_id = $1 AND c.account_id = $2
          AND (c.id = $3::uuid OR c.id = (SELECT o.checkout_id FROM payments.orders o WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = $4::uuid))`,
      [place.subAccountId, place.accountId, by.checkoutId ?? null, by.orderId ?? null],
    )) ?? null
  );
}

export async function checkoutRow(db: ClientBase, place: Place, id: string, lock = false): Promise<CheckoutRow | null> {
  return (
    (await one<CheckoutRow>(db, `SELECT c.*, ${CHECKOUT_STATUS_SQL} AS shown_status FROM payments.checkouts c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = $3 AND c.deleted_at IS NULL${lock ? ' FOR UPDATE OF c' : ''}`, [
      place.subAccountId,
      place.accountId,
      id,
    ])) ?? null
  );
}

export const CLOSE_TOOL = 'payments.checkouts.close';
export const CLOSE_FOUND_TOOL = 'payments.checkouts.close-found';

const CLOSED = 'This checkout was closed: what it was for was cancelled, so it can no longer be paid.';

export const UPSELL_TOOL = 'payments.upsells.accept';

export const ABANDON_TOOL = 'payments.checkouts.abandon';
const ABANDON_BATCH = 200;

const CHECKOUT_FIELDS: Record<string, keyof CheckoutRow> = { status: 'status', email: 'email', phone: 'phone', contactId: 'contact_id', couponCode: 'coupon_code' };

function filterFields(filter: FilterShape, path = 'filter'): void {
  if ('all' in filter) filter.all.forEach((f, i) => filterFields(f, `${path}.all.${i}`));
  else if ('any' in filter) filter.any.forEach((f, i) => filterFields(f, `${path}.any.${i}`));
  else if (!(filter.field in CHECKOUT_FIELDS)) throw invalid(`${path}.field`, `There is no field "${filter.field}" on checkouts; filter by ${Object.keys(CHECKOUT_FIELDS).join(', ')}.`);
}

function matches(row: CheckoutRow, filter: FilterShape): boolean {
  if ('all' in filter) return filter.all.every((f) => matches(row, f));
  if ('any' in filter) return filter.any.some((f) => matches(row, f));
  const raw = filter.field === 'status' ? (row.shown_status ?? row.status) : row[CHECKOUT_FIELDS[filter.field] ?? 'id'];
  const value = typeof raw === 'string' ? raw : '';
  const given = typeof filter.value === 'string' || typeof filter.value === 'number' ? String(filter.value) : '';
  switch (filter.op) {
    case 'is':
      return value === given;
    case 'is_not':
      return value !== given;
    case 'empty':
      return value === '';
    case 'not_empty':
      return value !== '';
    case 'contains':
      return value.toLowerCase().includes(given.toLowerCase());
    default:
      return false;
  }
}

export async function seen(context: ToolContext, place: Place, ids: (string | null)[]): Promise<{ has(id: string): boolean }> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  const found = await findRecords(dbOf(context), place, wanted);
  const hidden = new Set([...found.values()].filter((r) => !canSee(context, r)).map((r) => r.id));
  return { has: (id) => !hidden.has(id) };
}

export function buyerRowsSeen(kind: 'checkout' | 'gift-card') {
  return async (context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> => {
    if (ids.length === 0 || !(await mayDo(context, place, MODULE, 'view'))) return new Set();
    const found = await rows<{ id: string; contact_id: string | null }>(
      dbOf(context),
      `SELECT id::text AS id, contact_id::text AS contact_id FROM payments.${KIND_TABLES[kind]} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])`,
      [place.subAccountId, place.accountId, [...ids]],
    );
    const visible = await seen(context, place, found.map((r) => r.contact_id));
    return new Set(found.filter((r) => r.contact_id === null || visible.has(r.contact_id)).map((r) => r.id));
  };
}

type ExportKind = 'checkouts' | 'orders' | 'transactions';

const CheckoutFilters = { status: CheckoutStatus.optional(), filter: jsonParam(Filter).optional() };
const OrderFilters = {
  ids: listParam(Id).optional(),
  contactId: Id.optional(),
  status: Order.shape.status.optional(),
  fulfilment: Order.shape.fulfilment.optional(),
  source: z.string().trim().min(1).max(200).optional(),
};
const TransactionFilters = {
  contactId: Id.optional(),
  invoiceId: Id.optional(),
  subscriptionId: Id.optional(),
  kind: z.enum(['payment', 'refund', 'payout']).optional(),
  status: Transaction.shape.status.optional(),
  method: z.string().trim().min(1).max(40).optional(),
  source: TransactionSource.optional(),
  provider: z.string().trim().min(1).max(60).optional(),
};
const OrderListed = ListInput.omit({ cursor: true, limit: true }).extend(OrderFilters);
const TransactionListed = ListInput.omit({ cursor: true, limit: true }).extend(TransactionFilters);

async function checkoutsListed(context: ToolContext, place: Place, input: { status?: z.output<typeof CheckoutStatus> | undefined; filter?: FilterShape | undefined }): Promise<CheckoutRow[]> {
  if (input.filter) filterFields(input.filter);
  const all = await rows<CheckoutRow>(
    dbOf(context),
    `SELECT c.*, ${CHECKOUT_STATUS_SQL} AS shown_status FROM payments.checkouts c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.deleted_at IS NULL AND ($3::text IS NULL OR ${CHECKOUT_STATUS_SQL} = $3) ORDER BY c.created_at DESC, c.id DESC`,
    [place.subAccountId, place.accountId, input.status ?? null],
  );
  const visible = await seen(context, place, all.map((r) => r.contact_id));
  return all.filter((r) => (r.contact_id === null || visible.has(r.contact_id)) && (!input.filter || matches(r, input.filter)));
}

async function ordersListed(context: ToolContext, place: Place, input: z.output<typeof OrderListed>): Promise<z.output<typeof Order>[]> {
  const db = dbOf(context);
  checkRange(input.from, input.to);
  const found = await rows<OrderRow>(
    db,
    `SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
       AND ($3::uuid[] IS NULL OR id = ANY ($3::uuid[])) AND ($4::uuid IS NULL OR contact_id = $4)
       AND ($5::date IS NULL OR created_at >= $5::date) AND ($6::date IS NULL OR created_at < $6::date + 1)
       AND ($7::text IS NULL OR source = $7)
     ORDER BY created_at DESC, id DESC`,
    [place.subAccountId, place.accountId, input.ids ?? null, input.contactId ?? null, input.from ?? null, input.to ?? null, input.source ?? null],
  );
  const visible = await seen(context, place, found.map((r) => r.contact_id));
  const words = await contactWords(context, place, found.map((r) => r.contact_id), input.query);
  const kept = found.filter((r) => (r.contact_id === null || visible.has(r.contact_id)) && holdsWords(input.query, [r.number, words(r.contact_id), ...r.lines.map((l) => l.description)]));
  const all = (await ordersOut(db, place, kept)).filter((o) => (input.status === undefined || o.status === input.status) && (input.fulfilment === undefined || o.fulfilment === input.fulfilment));
  return sorted(all, input.sort, ORDER_SORT);
}

async function transactionsListed(context: ToolContext, input: z.output<typeof TransactionListed>): Promise<TransactionOut[]> {
  const inAccount = context.tenant.subAccountId === null;
  const read = inAccount ? await accountSalesSold(context, input) : await transactionRows(context, placeOf(context), input);
  const words = inAccount ? () => null : await contactWords(context, placeOf(context), read.map((t) => t.contactId), input.query);
  const all = read.filter(
    (t) =>
      (input.status === undefined || t.status === input.status) &&
      (input.method === undefined || t.method === input.method) &&
      (input.source === undefined || t.source === input.source) &&
      (input.provider === undefined || t.provider === input.provider) &&
      (input.invoiceId === undefined || t.invoiceId === input.invoiceId) &&
      (input.subscriptionId === undefined || t.subscriptionId === input.subscriptionId) &&
      (inAccount || holdsWords(input.query, [words(t.contactId)])),
  );
  return sorted(all, input.sort, TRANSACTION_SORT);
}

export const EXPORT_OWNER = 'payment-export';

export const exportFileOwner: FileOwner = exportOwner({
  right: { module: 'payments', action: 'export' },
  async find(context, place, ownerId) {
    const job = await one<{ created_by_kind: string | null; created_by_id: string | null; created_for: string | null; params: { columns?: unknown; holds?: unknown } }>(
      dbOf(context),
      'SELECT created_by_kind, created_by_id, created_for, params FROM payments.exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
      [place.subAccountId, place.accountId, ownerId],
    );
    if (!job || job.created_by_kind === null) return null;
    const columns = Array.isArray(job.params.columns) ? job.params.columns.filter((c): c is string => typeof c === 'string') : [];
    return { madeBy: { kind: job.created_by_kind, id: job.created_by_id, for: job.created_for }, holds: readHolds(job.params.holds) ?? { fields: { contact: columns } } };
  },
});

export function salesTools(deps: Deps): AnyTool[] {
  const linkCreate = payTool({
    name: 'payments.links.create',
    title: 'Make a payment link',
    description: 'Makes a shareable payment page for catalogue items, optionally letting the buyer choose the quantity between a least and a most, on a Payment account (the default for new sales unless named), with a name staff pick it by.',
    input: z.object({ name: z.string().trim().min(1).max(200).optional(), items: z.array(LinkItem).min(1), paymentAccountId: Id.optional() }),
    output: PaymentLink,
    tables: ['payments.links'],
    actionClass: 'reversible',
    action: 'create',
    examples: [{ name: 'Whitening deposit', items: [{ priceId: EXAMPLE_ID, quantity: 1 }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await checkLinkItems(db, place, input.items);
      let account: AccountRow | null;
      if (input.paymentAccountId) {
        account = await accountOf(db, context.tenant, input.paymentAccountId);
        if (!account) throw notFound();
        payableOn(account);
      } else {
        account = payableOn(await salesAccount(db, place));
      }
      const id = uuidv7();
      const linkToken = await addPublicToken(db, { kind: 'payments.link' });
      await db.query('INSERT INTO payments.links (sub_account_id, account_id, id, token, items, payment_account_id, name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())', [
        place.subAccountId,
        place.accountId,
        id,
        linkToken,
        JSON.stringify(input.items.map((i) => ({ priceId: i.priceId, quantity: i.quantity, adjustable: i.adjustable ?? null }))),
        account?.id ?? null,
        input.name ?? null,
      ]);
      await logRow(context, 'payment-link', place, id, null);
      const row = await linkRow(db, place, { id });
      if (!row) throw notFound();
      return linkOut(await pageLinks(deps, place), row);
    },
  });

  const linkUpdate = payTool({
    name: 'payments.links.update',
    title: 'Change a payment link',
    description: 'Switches a payment link off or on, renames it, or changes its items. A link switched off says it no longer works; name null takes its name away.',
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).nullable().optional(), active: z.boolean().optional(), items: z.array(LinkItem).min(1).optional() }),
    output: PaymentLink,
    tables: ['payments.links'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, active: false }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await linkRow(db, place, { id: input.id }, true);
      if (!row) throw notFound();
      if (input.items) await checkLinkItems(db, place, input.items);
      const items = input.items ? input.items.map((i) => ({ priceId: i.priceId, quantity: i.quantity, adjustable: i.adjustable ?? null })) : row.items;
      const active = input.active ?? row.active;
      const name = input.name === undefined ? row.name : input.name;
      if (active === row.active && name === row.name && sameValue(items, row.items)) return kept(context, linkOut(await pageLinks(deps, place), row));
      const before = await snap(db, 'payment-link', place, row.id);
      await db.query('UPDATE payments.links SET active = $4, items = $5, name = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        row.id,
        active,
        JSON.stringify(items),
        name,
      ]);
      await logRow(context, 'payment-link', place, row.id, before);
      const after = await linkRow(db, place, { id: row.id });
      if (!after) throw notFound();
      return linkOut(await pageLinks(deps, place), after);
    },
  });

  const cartUpdate = payTool({
    name: 'payments.carts.update',
    visitor: {
      token: (input) =>
        input.id !== undefined ? { kind: 'payments.cart', value: input.id } : input.items[0] ? { kind: 'payments.price', value: input.items[0].priceId } : null,
    },
    title: 'Fill a store cart',
    description: "A visitor's store cart: with no id it starts one. The items given replace the cart's items, each at the price it has now.",
    input: z.object({ id: Id.optional(), items: z.array(z.object({ priceId: Id, variantId: Id.optional(), quantity: wholeNumber({ min: 1 }) })) }),
    output: z.object({ id: Id, items: z.array(z.object({ priceId: Id, variantId: Id.nullable(), quantity: z.number().int(), unitAmount: Money })), total: Money }),
    tables: ['payments.carts'],
    actionClass: 'reversible',
    action: 'create',
    principals: STAFF_AND_VISITORS,
    examples: [{ items: [] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const items: { priceId: string; variantId: string | null; quantity: number; unitAmount: { amountMicros: number; currency: string } }[] = [];
      for (const item of input.items) {
        const price = await sellingPrice(db, place, item.priceId);
        if (!price || price.product_trashed !== null || !price.active) throw notFound();
        let unit = Number(price.amount_micros);
        if (item.variantId) {
          const v = await one<VariantRow>(db, 'SELECT * FROM payments.variants WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND product_id = $4 AND deleted_at IS NULL', [
            place.subAccountId,
            place.accountId,
            item.variantId,
            price.product_id,
          ]);
          if (!v) throw notFound();
          unit = variantUnit(price, v);
        }
        if (items[0] && items[0].unitAmount.currency !== price.currency) throw invalid('items', 'Every item of one checkout is in one currency.');
        items.push({ priceId: item.priceId, variantId: item.variantId ?? null, quantity: item.quantity, unitAmount: { amountMicros: unit, currency: price.currency } });
      }
      const currency = items[0]?.unitAmount.currency ?? 'USD';
      const total = sum(currency, items.map((i) => times(i.unitAmount, i.quantity, 'items')), 'items');
      const answer = (cartId: string) => ({ id: cartId, items, total });
      let id = input.id;
      if (id === undefined) {
        id = await addPublicToken(db, { kind: 'payments.cart', uuid: true, expiresAt: await pageExpiry(db) });
        await db.query('INSERT INTO payments.carts (sub_account_id, account_id, id, items, created_at) VALUES ($1, $2, $3, $4, clock_timestamp())', [
          place.subAccountId,
          place.accountId,
          id,
          JSON.stringify(items),
        ]);
        await logRow(context, 'cart', place, id, null);
      } else {
        const before = await snap(db, 'cart', place, id, { lock: true });
        if (!before || before.value['deleted_at'] !== null) throw notFound();
        if (sameValue(before.value['items'], items)) return kept(context, answer(id));
        await db.query('UPDATE payments.carts SET items = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          id,
          JSON.stringify(items),
        ]);
        await logRow(context, 'cart', place, id, before);
      }
      return answer(id);
    },
  });

  const checkoutCreate = payTool({
    name: 'payments.checkouts.create',
    visitor: {
      token: (input) =>
        input.linkToken !== undefined
          ? { kind: 'payments.link', value: input.linkToken }
          : input.cartId !== undefined
            ? { kind: 'payments.cart', value: input.cartId }
            : input.items?.[0] && 'priceId' in input.items[0]
              ? { kind: 'payments.price', value: input.items[0].priceId }
              : null,
    },
    title: 'Start a checkout',
    description:
      'A visitor starts a checkout from a payment link (its token), a store cart, or the items an order form sells (bumps are further items), with their details and a coupon code. It shows what changed since the cart was filled. Another module selling its own item (an appointment) starts one nested, with lines it prices itself and the reference Payments reports the payment to.',
    input: z.object({
      linkToken: z.string().optional(),
      cartId: Id.optional(),
      items: z
        .array(
          z.union([
            z.object({ priceId: Id, variantId: Id.optional(), quantity: wholeNumber({ min: 1 }).default(1) }),
            z.object({ amount: MoneyInput, name: z.string().trim().min(1).max(500), reference: z.object({ kind: z.string().regex(/^[a-z-]+\.[a-z-]+$/), id: Id }), quantity: wholeNumber({ min: 1 }).default(1) }),
          ]),
        )
        .optional(),
      customer: Customer.optional(),
      couponCode: z.string().optional(),
      reference: z.object({ kind: z.string().regex(/^[a-z-]+\.[a-z-]+$/), id: Id }).optional(),
      shipping: z.boolean().optional(),
      paymentAccountId: Id.optional(),
      contactId: Id.optional(),
      upsell: z.array(Id).min(1).max(10).optional(),
      returnUrl: z.url({ protocol: /^https$/ }).max(2000).optional(),
    }),
    output: Checkout,
    tables: ['payments.checkouts'],
    actionClass: 'reversible',
    action: 'create',
    principals: STAFF_AND_VISITORS,
    examples: [{ items: [{ priceId: EXAMPLE_ID, quantity: 1 }], customer: { email: 'ada@example.com' } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      let items: CheckoutItem[];
      let linkId: string | null = null;
      let accountId: string | null = null;
      if (input.linkToken !== undefined) {
        const link = await linkRow(db, place, { token: input.linkToken });
        if (!link) throw notFound();
        if (!link.active) throw invalid('linkToken', 'This payment link no longer works.');
        linkId = link.id;
        accountId = link.payment_account_id;
        items = link.items.map((i) => ({ lineId: uuidv7(), priceId: i.priceId, variantId: null, quantity: i.quantity, seenMicros: null }));
        for (const [n, given] of (input.items ?? []).entries()) {
          if (!('priceId' in given)) throw invalid(`items.${n}`, 'A payment link sells only its own items.');
          const at = link.items.findIndex((i) => i.priceId === given.priceId);
          const linked = link.items[at];
          const item = items[at];
          if (!linked || !item) throw invalid(`items.${n}.priceId`, 'That item is not on this link.');
          const most = linked.adjustable?.max ?? linked.quantity;
          const least = linked.adjustable?.min ?? linked.quantity;
          if (given.quantity > most || given.quantity < least) {
            throw invalid(`items.${n}.quantity`, linked.adjustable ? `Choose between ${least} and ${most}: ${most} is the most.` : `This link sells exactly ${linked.quantity}.`);
          }
          item.quantity = given.quantity;
          if (given.variantId) item.variantId = given.variantId;
        }
      } else if (input.cartId !== undefined) {
        const cart = await one<{ items: { priceId: string; variantId: string | null; quantity: number; unitAmount: { amountMicros: number } }[] }>(
          db,
          'SELECT items FROM payments.carts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
          [place.subAccountId, place.accountId, input.cartId],
        );
        if (!cart) throw notFound();
        items = cart.items.map((i) => ({ lineId: uuidv7(), priceId: i.priceId, variantId: i.variantId, quantity: i.quantity, seenMicros: i.unitAmount.amountMicros }));
      } else if (input.items?.length) {
        items = input.items.map((i, n) => ('priceId' in i ? { lineId: uuidv7(), priceId: i.priceId, variantId: i.variantId ?? null, quantity: i.quantity, seenMicros: null } : chargeItem(context, i, n)));
      } else {
        throw invalid('items', 'A checkout needs a payment link, a cart or items.');
      }
      for (const item of items) {
        if (item.priceId === null) continue;
        const price = await sellingPrice(db, place, item.priceId);
        if (!price || price.product_trashed !== null || !price.active) throw notFound();
      }
      const upsell = [...new Set(input.upsell ?? [])];
      if (upsell.length > 0 && context.tenant.principal.kind === 'visitor' && (context.via ?? []).length === 0) {
        throw new ToolError({ code: 'forbidden', message: 'Only the seller offers upsells on a checkout.' });
      }
      for (const [n, priceId] of upsell.entries()) {
        const price = await sellingPrice(db, place, priceId);
        if (!price || price.product_trashed !== null || !price.active) throw invalid(`upsell.${n}`, 'That price is not for sale.');
      }
      if (input.reference !== undefined) ownReference(context, input.reference, 'starts a checkout for what it sells');
      if (input.shipping !== undefined && input.reference === undefined) throw invalid('shipping', 'Only a checkout another module starts for what it sells says whether it ships.');
      if (input.returnUrl !== undefined && input.reference === undefined) throw invalid('returnUrl', 'Only a checkout another module starts for what it sells says where its pay page returns.');
      const own = items.some((i) => i.charge !== undefined) || input.reference !== undefined;
      if (own) {
        const chosen = input.paymentAccountId === undefined ? await salesAccount(db, place) : await accountOf(db, context.tenant, input.paymentAccountId);
        accountId = payableOn(chosen && canTakePayments(chosen) ? chosen : null, input.paymentAccountId === undefined ? 'items' : 'paymentAccountId').id;
      }
      const customer = input.customer ?? {};
      const email = customer.email?.trim().toLowerCase() ?? null;
      const phone = customer.phone?.trim() ? normalisePhone(customer.phone, await phoneCountry(db, place)) : null;
      const matched = async () =>
        (own ? input.contactId : undefined) ??
        (email ? (await recordsWith(db, place, 'contact', 'email', email))[0] : undefined) ??
        (phone ? (await recordsWith(db, place, 'contact', 'phone', phone))[0] : undefined) ??
        null;
      const contactId = await matched();
      await takeReferenced(context, place, [contactId]);
      if (contactId !== null && (await matched()) !== contactId) throw gaveWay();
      const q = await quote(db, place, items, { couponCode: input.couponCode ?? null, customer: { email, contactId }, address: customer.address ?? null, now: context.now(), tax: { deps, paymentAccountId: accountId } });
      const id = await addPublicToken(db, { kind: 'payments.checkout', uuid: true, expiresAt: await pageExpiry(db) });
      await db.query(
        `INSERT INTO payments.checkouts (sub_account_id, account_id, id, status, email, phone, contact_id, customer, items, coupon_code, link_id, cart_id, payment_account_id,
           shown_total_micros, reference, ships, upsell_price_ids, return_url, created_at)
         VALUES ($1, $2, $3, 'open', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, clock_timestamp())`,
        [
          place.subAccountId,
          place.accountId,
          id,
          email,
          customer.phone ?? null,
          contactId,
          JSON.stringify(customer),
          JSON.stringify(q.items),
          input.couponCode ?? null,
          linkId,
          input.cartId ?? null,
          accountId,
          q.total - (q.shipping ?? 0),
          input.reference === undefined ? null : JSON.stringify(input.reference),
          input.shipping !== false,
          upsell,
          input.returnUrl ?? null,
        ],
      );
      await logRow(context, 'checkout', place, id, null);
      const row = await checkoutRow(db, place, id);
      if (!row) throw notFound();
      return checkoutOut(db, deps, place, row, context.now(), await pageLinks(deps, place), q);
    },
  });

  const checkoutComplete = payTool({
    name: 'payments.checkouts.complete',
    visitor: { token: (input) => ({ kind: 'payments.checkout', value: input.id }), mayCall: ['contacts.upsert', ...REPORT_TOOLS] },
    title: 'Pay a checkout',
    description:
      "Checks stock, prices, the coupon, shipping and tax again, then charges the card (or a gift card), makes the order, starts a subscription for a recurring price and sends a receipt. A total that changed since the payer saw it is refused until they confirm it. A payment link's or a cart's checkout that sells what ships, where the store has a shipping rate, needs a shippingRateId and the customer's address, or pickup where a pickup rate is offered. Where the store's Payment account passes on a processing fee for cards, the payer's card on the page (a visitor's call) is charged the fee on top of what it pays (the total less a gift card's part; never more than 10% of it), which the payer confirms (confirmFee) as the page shows it for the card (one lower now is charged as it is now, one higher refused); a manual method and a staff caller bear none, and the order's total never includes it. A repeat of the same checkout charges once. When the card's bank asks the payer for its own check (3D Secure), the payment waits for it: `checks` lists the provider's pages to show the payer in turn (the card kept for renewals first, then the payment), and payments.checkout-pages.checked then settles it on the provider's word. With method (cash, check or bank-transfer, one the Sub-account has switched on) in place of a card, nothing is charged: the order is placed unpaid with a payment that waits, the payer is shown how to pay, and staff mark it paid or call it off (payments.orders.mark-paid, payments.orders.mark-unpaid); a checkout that sells a recurring price or an upsell needs a card. An order that waits that way can still be paid here later, as it was placed (nothing is priced again): with a card at any time, charged for what is left to pay; or, once it gave its stock back after waiting too long, with method again, which holds the stock for the same days anew. Either takes back the stock it gave up first, and is refused naming the item when too few are left.",
    input: z.object({
      id: Id,
      card: z.string().optional(),
      method: ManualMethodKind.optional(),
      giftCardCode: z.string().optional(),
      shippingRateId: Id.optional(),
      pickup: z.boolean().optional(),
      customer: Customer.optional(),
      confirmTotal: MoneyInput.optional(),
      confirmFee: MoneyInput.optional().describe(
        "The processing fee the payer was shown for the card (payments.checkout-pages.get's processingFee), where the store's Payment account passes one on for cards: needed to pay by card when there is one, and refused when the card's fee is now more (it went up since). A fee that went down or was switched off since, or a manual method's (none), is charged as it is now, the lower.",
      ),
    }),
    output: z.object({ checkout: Checkout, order: Order.nullable(), payment: Payment.nullable(), checks: z.array(BankCheck) }),
    tables: ['payments.checkouts', 'payments.orders', 'payments.payments', 'payments.variants', 'payments.gift_cards', 'payments.coupons', 'payments.subscriptions', 'payments.sequences', 'payments.refunds', 'payments.card_links'],
    actionClass: 'compensatable',
    action: 'create',
    includes: [SEND_MESSAGE, ...REPORT_TOOLS],
    principals: STAFF_AND_VISITORS,
    examples: [{ id: EXAMPLE_ID, card: 'tok_fake_visa' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const peek = await checkoutRow(db, place, input.id);
      if (!peek) throw notFound();
      const pays = peek.shown_status !== 'awaiting-payment' && peek.status !== 'paid' && peek.status !== 'recovered';
      const found = pays && peek.contact_id === null ? await buyerContact(context, { ...peek.customer, ...(input.customer ?? {}) }) : null;
      const buyer = found?.id ?? null;
      const [waiting, row] = await retakeUnder(
        context,
        place,
        'checkout',
        input.id,
        async () => [peek.shown_status === 'awaiting-payment' && peek.order_id !== null ? await orderWaiting(db, place, peek.order_id) : null, await checkoutRow(db, place, input.id, true)] as const,
        async () => {
          const named = await reportTakes(context, [peek]);
          return { also: [buyer, ...named.records], changes: named.changes };
        },
      );
      if (!row) throw notFound();
      if (row.shown_status === 'awaiting-payment') {
        if (!waiting?.payment || row.order_id !== waiting.order.id || row.payment_id !== waiting.payment.id) throw invalid('id', 'This checkout changed while it was being paid. Open its page again.');
        return payLater(context, deps, place, row, waiting.order, waiting.payment, input);
      }
      if (row.status === 'paid' || row.status === 'recovered') throw invalid('id', 'This checkout is already paid.');
      if (row.status === 'closed') throw invalid('id', CLOSED);
      if (!pays || row.contact_id !== peek.contact_id || !sameValue(row.customer, peek.customer) || (buyer !== null && !(await stillLive(db, place, buyer)))) throw gaveWay();
      const customer = { ...row.customer, ...(input.customer ?? {}) };
      const address = customer.address ?? null;
      const q = await quote(db, place, row.items, {
        now: context.now(),
        couponCode: row.coupon_code,
        customer: customerOf(row),
        address,
        shippingRateId: input.shippingRateId ?? null,
        pickup: input.pickup === true,
        lockStock: true,
        lockCoupon: true,
        tax: { deps, paymentAccountId: row.payment_account_id },
      });
      const soldOut = q.changes.find((c) => c.kind === 'sold-out' || c.kind === 'removed');
      if (soldOut) throw invalid('items', `${soldOut.message} Check the order again before paying.`);
      if (q.lines.length === 0) throw invalid('items', 'Nothing is left to buy.');
      if (address && row.ships && !input.pickup && input.shippingRateId === undefined) {
        const ships = q.options.filter((r) => r.kind !== 'pickup');
        throw invalid('shippingRateId', ships.length ? 'Choose how to ship the order.' : `We do not ship to ${address.country}; choose pickup if it is offered.`);
      }
      if (await needsShipping(db, place, row, q.currency)) {
        if (input.pickup === true && !q.options.some((r) => r.kind === 'pickup')) throw invalid('pickup', 'Pickup is not offered here: choose how to ship the order.');
        if (input.pickup !== true && !q.options.some((r) => r.id === input.shippingRateId && r.kind !== 'pickup')) throw invalid('shippingRateId', 'Choose how to ship the order, or pickup where it is offered.');
        if (input.pickup !== true && (address === null || !address.lines.some((l) => l.trim() !== '') || address.city.trim() === '')) throw invalid('customer', 'Give the address to ship the order to.');
      }
      if (input.confirmTotal) {
        if (input.confirmTotal.amountMicros !== q.total || input.confirmTotal.currency !== q.currency) {
          throw invalid('confirmTotal', `The total changed: it is now ${format(q.total, q.currency)}. Confirm the new total to pay.`);
        }
      } else if (row.shown_total_micros !== null && num(row.shown_total_micros) !== q.total - (q.shipping ?? 0)) {
        throw invalid('confirmTotal', `The total changed since the checkout started: it is now ${format(q.total, q.currency)}. Confirm the new total to pay.`);
      }
      let account: AccountRow | null = row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : await salesAccount(db, place);
      if (account && !canTakePayments(account)) account = null;
      let giftCard: { id: string; balance: number } | null = null;
      let fromGift = 0;
      if (input.giftCardCode) {
        const g = await one<{ id: string; balance_micros: string; currency: string }>(
          db,
          'SELECT id, balance_micros, currency FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND code = $3 AND deleted_at IS NULL FOR UPDATE',
          [place.subAccountId, place.accountId, input.giftCardCode],
        );
        if (!g || g.currency !== q.currency) throw invalid('giftCardCode', 'That gift card code is not valid here.');
        giftCard = { id: g.id, balance: num(g.balance_micros) };
        fromGift = Math.min(giftCard.balance, q.total);
        if (fromGift < q.total && !input.card && input.method === undefined) {
          throw invalid('giftCardCode', `The gift card has ${format(giftCard.balance, q.currency)} left, not enough for ${format(q.total, q.currency)}: pay the rest another way.`);
        }
      }
      const rest = q.total - fromGift;
      const byHand = input.method !== undefined && rest > 0 ? input.method : null;
      if (byHand !== null) {
        if (input.card !== undefined) throw invalid('method', 'Pay by card or by a manual method, not both.');
        if (!(await offeredManualMethods(db, place)).some((m) => m.method === byHand)) throw invalid('method', 'This way to pay is not offered here.');
        if (q.meta.some((m) => m.recurring !== null) || row.upsell_price_ids.length > 0) throw invalid('method', 'A card is needed for this checkout: it sells something that renews, or an offer charged to the card afterwards.');
      } else {
        if (rest > 0 && !account) throw invalid('card', 'This store cannot take card payments yet.');
        if (rest > 0 && !input.card) throw invalid('card', 'Enter a card in the payment form.');
      }
      const fee = byHand === null && account && payerOnPage(context) ? payerFee(account, rest, q.currency, 'card') : 0;
      confirmedFee(fee, q.currency, input.confirmFee);
      const contactId = row.contact_id ?? buyer;
      if (contactId === null && q.meta.some((m) => m.recurring !== null)) {
        throw invalid('customer', found?.refused ?? 'Give an email or a phone number: this checkout sells something that renews.');
      }
      const orderId = uuidv7();
      const recurring =
        contactId !== null && account
          ? q.lines.flatMap((line, i) => {
              const cycle = q.meta[i]?.recurring;
              const couponOff = q.coupon !== null && q.coupon.amount_off_micros !== null ? (q.off[i] ?? 0) : null;
              return cycle && line.priceId ? [{ id: uuidv7(), priceId: line.priceId, productId: q.meta[i]?.productId ?? '', quantity: line.quantity, unitMicros: line.unitMicros, couponOff, cycle }] : [];
            })
          : [];
      const subscriptionId = recurring[0]?.id ?? null;
      let cardLinkId: string | null = null;
      let keepCard: { setupId: string } | null = null;
      const keepsWithCharge = rest > 0 && account !== null && input.card !== undefined && providerOf(deps, account.provider).chargeKeepsCard === true;
      const checks: { url: string }[] = [];
      const agreement = cardAgreement(await businessName(db, place), recurring.length, row.upsell_price_ids.length > 0);
      if (agreement !== null && contactId && account && input.card !== undefined) {
        const link = await makeCardLink(context, deps, place, {
          contactId,
          account,
          agreement,
          subscription: subscriptionId ? { id: subscriptionId, change: 'card' } : null,
          agreed: true,
        });
        if (keepsWithCharge) keepCard = { setupId: link.setupId };
        else {
          const setup = await confirmCardSetup(deps, account, link.setupId, input.card);
          if (setup.check !== null) checks.push(setup.check);
        }
        cardLinkId = link.id;
      }
      let payment: ChargedPayment | null = null;
      if (byHand !== null) {
        const waiting = await record(context, {
          place,
          providerPaymentId: null,
          paymentAccountId: null,
          amountMicros: rest,
          currency: q.currency,
          method: byHand,
          status: 'processing',
          contactId,
          invoiceId: null,
          orderId,
          subscriptionId: null,
          checkoutId: row.id,
          note: null,
        });
        payment = { ...waiting, check: null, held: false };
        await keepRelease(context, orderId, releaseAt(waiting.created_at, releaseDaysIn(await settingsOf(db, place))));
      } else if (rest > 0 && account) {
        payment = await charge(context, deps, {
          place,
          account,
          amountMicros: rest + fee,
          feeMicros: fee,
          currency: q.currency,
          method: 'card',
          ...(input.card === undefined ? {} : { card: input.card }),
          ...(keepCard === null ? {} : { keepCard }),
          contactId,
          customer: contactId ?? row.email ?? 'guest',
          description: `Order from checkout ${row.id}`,
          orderId,
          subscriptionId,
          checkoutId: row.id,
          path: 'card',
        });
        if (payment.check !== null) checks.push(payment.check);
      }
      if (giftCard && fromGift > 0) {
        const before = await snap(db, 'gift-card', place, giftCard.id);
        await db.query('UPDATE payments.gift_cards SET balance_micros = balance_micros - $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          giftCard.id,
          fromGift,
        ]);
        await logRow(context, 'gift-card', place, giftCard.id, before);
        const paidByGift = await record(context, {
          place,
          providerPaymentId: null,
          paymentAccountId: null,
          amountMicros: fromGift,
          currency: q.currency,
          method: 'gift-card',
          status: 'succeeded',
          contactId,
          invoiceId: null,
          orderId,
          subscriptionId: null,
          checkoutId: row.id,
          note: `Gift card ${maskedGiftCode(input.giftCardCode ?? '')}`,
          giftCardId: giftCard.id,
        });
        payment ??= { ...paidByGift, check: null, held: false };
      }
      await takeStock(context, place, q.lines);
      if (q.coupon) {
        await redeemCoupon(context, place, q.coupon, {
          orderId, contactId, productIds: q.lines.flatMap((line) => typeof line.productId === 'string' ? [line.productId] : []),
          amount: { amountMicros: q.total, currency: q.currency },
        });
      }
      const anchor = context.now();
      for (const sub of recurring) {
        const periodEnd = periodAfter(anchor, sub.cycle.interval, sub.cycle.every);
        const basis = await startBasis(db, place, q.book, { contactId, productId: sub.productId, currency: q.currency, buyer: q.buyer });
        await db.query(
          `INSERT INTO payments.subscriptions (sub_account_id, account_id, id, contact_id, price_id, quantity, status, payment_account_id, current_period_end, period_anchor, coupon_code, checkout_id, tax_basis, unit_amount_micros, coupon_off_micros, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12::jsonb, $13, $14, clock_timestamp())`,
          [place.subAccountId, place.accountId, sub.id, contactId, sub.priceId, sub.quantity, account?.id ?? null, new Date(periodEnd), new Date(anchor), row.coupon_code, row.id, JSON.stringify(basis), sub.unitMicros, sub.couponOff],
        );
        await logRow(context, 'subscription', place, sub.id, null);
        await keepRenewal(context, sub.id, periodEnd);
      }
      await placeOrder(context, place, {
        id: orderId,
        checkoutId: row.id,
        contactId,
        q,
        pickup: input.pickup === true,
        couponCode: row.coupon_code,
        paymentAccountId: account?.id ?? null,
        subscriptionId,
        source: null,
      });
      const before = await snap(db, 'checkout', place, row.id);
      await db.query(
        "UPDATE payments.checkouts SET status = CASE WHEN status = 'abandoned' THEN 'recovered' ELSE 'paid' END, customer = $4, order_id = $5, subscription_id = $6, payment_id = $7, card_link_id = $8, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
        [place.subAccountId, place.accountId, row.id, JSON.stringify(customer), orderId, subscriptionId, payment?.id ?? null, cardLinkId],
      );
      await logRow(context, 'checkout', place, row.id, before);
      if (payment === null || payment.status === 'succeeded') {
        orderPaid(context, { orderId, checkoutId: row.id, contactId, amount: q.total, currency: q.currency, paymentId: payment?.id ?? null });
        for (const sub of recurring) await subscriptionCreated(context, place, sub.id);
        await receipt(context, db, place, { kind: 'order', id: orderId }, contactId, `your order`, q.total, q.currency, undefined, deps);
      }
      const paid = { id: row.id, items: q.items, reference: row.reference, orderId };
      if (payment?.status === 'succeeded') await reportPaid(context, deps, place, paid, payment);
      else if (payment === null && q.total === 0) await reportPaid(context, deps, place, paid, null, { amountMicros: 0, currency: q.currency });
      const after = await checkoutRow(db, place, row.id);
      const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, orderId]);
      if (!after || !order) throw notFound();
      return { checkout: await checkoutOut(db, deps, place, after, context.now(), await pageLinks(deps, place), q), order: await orderOut(db, place, order), payment: payment ? paymentOut(payment) : null, checks };
    },
  });

  const checkoutList = payTool({
    name: 'payments.checkouts.list',
    title: 'List checkouts',
    description: 'Checkouts, newest first: open, awaiting-payment (its order waits to be paid by cash, cheque or bank transfer), paid, failed, abandoned and recovered, with a filter on their fields.',
    input: PageInput.extend(CheckoutFilters),
    output: page('checkouts', Checkout),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ status: 'abandoned' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { rows: shown, cursor } = pageOf(await checkoutsListed(context, place, input), input, 'payments.checkouts', (c) => c.created_at);
      const out = [];
      const links = await pageLinks(deps, place);
      for (const r of shown) out.push(await checkoutOut(db, deps, place, r, context.now(), links));
      return { checkouts: out, cursor };
    },
  });

  const orderList = payTool({
    name: 'payments.orders.list',
    title: 'List orders',
    description:
      "Orders, newest first, with where each came from (source: none for a checkout's own order, upsell, or an import's name), by id, Contact, date (from, to), status, fulfilment, source, or words in the number, an item's description or the Contact's name or email; sort by number, status, fulfilment, total or createdAt. An id from another Sub-account is simply absent, as for one that never existed.",
    input: ListInput.extend(OrderFilters),
    output: page('orders', Order),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const { rows: orders, cursor } = pageOf(await ordersListed(context, placeOf(context), input), input, 'payments.orders', (o) => o.createdAt);
      return { orders, cursor };
    },
  });

  const orderFulfil = payTool({
    name: 'payments.orders.fulfil',
    title: 'Fulfil an order',
    description: 'Marks items of an order fulfilled, with a tracking number, and optionally tells the customer.',
    input: z.object({
      id: Id,
      lines: z.array(z.object({ lineId: Id, quantity: wholeNumber({ min: 1 }) })).min(1),
      tracking: z.object({ carrier: z.string().optional(), number: z.string().min(1) }).optional(),
      notify: z.boolean().default(false),
    }),
    output: Order,
    tables: ['payments.orders'],
    actionClass: 'reversible',
    action: 'edit',
    examples: [{ id: EXAMPLE_ID, lines: [{ lineId: EXAMPLE_ID, quantity: 1 }] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const order = await lockUnder(context, place, 'order', input.id, () =>
        one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, input.id]),
      );
      if (!order) throw notFound();
      if (order.contact_id !== null && !(await seen(context, place, [order.contact_id])).has(order.contact_id)) throw notFound();
      const lines = order.lines.map((l) => ({ ...l }));
      input.lines.forEach((given, i) => {
        const line = lines.find((l) => l.id === given.lineId);
        if (!line) throw invalid(`lines.${i}.lineId`, 'That line is not on this order.');
        if (line.fulfilled + given.quantity > line.quantity) {
          throw invalid(`lines.${i}.quantity`, `Only ${line.quantity} ${line.quantity === 1 ? 'was' : 'were'} ordered${line.fulfilled ? `, and ${line.fulfilled} are fulfilled already` : ''}.`);
        }
        line.fulfilled += given.quantity;
      });
      const tracking = input.tracking ? { carrier: input.tracking.carrier ?? null, number: input.tracking.number } : order.tracking;
      const before = await snap(db, 'order', place, order.id);
      await db.query('UPDATE payments.orders SET lines = $4, tracking = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        order.id,
        JSON.stringify(lines),
        tracking === null ? null : JSON.stringify(tracking),
      ]);
      await logRow(context, 'order', place, order.id, before);
      const whole = (list: readonly { fulfilled: number; quantity: number }[]) => list.every((l) => l.fulfilled >= l.quantity);
      if (whole(lines) && !whole(order.lines)) {
        context.activity.event({ type: 'payments.order.fulfilled', schemaVersion: 1, recordKind: 'order', recordId: order.id, data: json({ orderId: order.id, contactId: order.contact_id }) });
      }
      const after = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, order.id]);
      if (!after) throw notFound();
      return orderOut(db, place, after);
    },
  });

  const transactions = payTool({
    name: 'payments.transactions.list',
    title: 'List transactions',
    description:
      "Payments, refunds and payouts (money paid out of a Payment account, such as an affiliate's commissions, with the module's own payout it pays as its reference) from the payments ledger, newest first, with their Payment account and its provider, method, status, Contact and where each came from (source); a payment also answers what was refunded, what can still be refunded, the tip and the processing fee inside its amount and its dispute; a refund answers the share of a processing fee it gave back. By date (from, to), Contact, invoice, kind, status, method, source, provider, or words in the Contact's name or email; sort by at, amount, status or method. A Role limited to assigned Records shows only its Contacts' transactions. From Account scope, the payments other Accounts made the Account itself (a Snapshot it sold).",
    input: ListInput.extend(TransactionFilters),
    output: page('transactions', Transaction),
    tables: [],
    actionClass: 'read',
    action: 'view',
    scope: 'either',
    examples: [{}, { status: 'succeeded', method: 'card' }],
    async handler(input, context) {
      const { rows: transactions, cursor } = pageOf(await transactionsListed(context, input), input, 'payments.transactions', (t) => t.at);
      return { transactions, cursor };
    },
  });

  function exportTool<G>(name: string, kind: ExportKind, input: z.ZodObject, title: string, description: string, read: (context: ToolContext, place: Place, given: G, hidden: ReadonlySet<string>) => Promise<{ columns: string[]; rows: unknown[][] }>) {
    return payTool({
      name,
      title,
      description,
      input,
      output: ExportJob,
      tables: ['payments.exports', 'owned_files'],
      actionClass: 'irreversible',
      action: 'export',
      sensitive: { kind: 'bulk-export' },
      examples: [{}],
      async handler(given: Record<string, unknown>, context: ToolContext) {
        const place = placeOf(context);
        const db = dbOf(context);
        const hidden = hiddenKeys(await loadFields(db, place, 'contact'), context.visibility);
        const { columns, rows: lines } = await read(context, place, given as G, hidden);
        const csv: unknown[][] = [columns, ...lines];
        const id = uuidv7();
        const content = toCsv(csv);
        const count = csv.length - 1;
        const by = context.tenant.principal;
        const file = deps.files
          ? await addOwnedFile(db, place, deps.files, {
              ownerKind: EXPORT_OWNER,
              ownerId: id,
              name: `${kind}-export-${new Date(context.now()).toISOString().slice(0, 10)}.csv`,
              contentType: 'text/csv',
              content: Buffer.from(content),
              createdBy: { kind: by.kind, id: by.id },
            })
          : null;
        await db.query(
          `INSERT INTO payments.exports (sub_account_id, account_id, id, kind, status, count, params, csv, file_id, created_by_kind, created_by_id, created_for, created_at)
           VALUES ($1, $2, $3, $4, 'finished', $5, $6, $7, $8, $9, $10, $11, clock_timestamp())`,
          [place.subAccountId, place.accountId, id, kind, count, JSON.stringify({ ...given, columns, holds: holdsJson({ fields: { contact: columns.filter((c) => c === 'email' || c === 'phone') } }) }), file ? null : content, file?.id ?? null, by.kind, by.id, actingUser(context.tenant)],
        );
        await logRow(context, 'payment-export', place, id, null);
        return { id, status: 'finished' as const, count, fileId: file?.id ?? null };
      },
    });
  }

  const checkoutExport = exportTool(
    'payments.checkouts.export',
    'checkouts',
    z.object({ status: CheckoutStatus.default('abandoned'), filter: CheckoutFilters.filter }),
    'Export checkouts',
    "Exports to CSV the checkouts payments.checkouts.list shows for the same status (abandoned unless named) and filter. Every bulk export by an agent waits for a person.",
    async (context, place, given: { status: z.output<typeof CheckoutStatus>; filter?: FilterShape | undefined }, hidden) => {
      const columns = ['id', 'status', ...(['email', 'phone'] as const).filter((f) => !hidden.has(f)), 'createdAt'];
      const list = await checkoutsListed(context, place, given);
      return { columns, rows: list.map((c) => columns.map((column) => (column === 'createdAt' ? iso(c.created_at) : column === 'email' ? c.email : column === 'phone' ? c.phone : column === 'status' ? (c.shown_status ?? c.status) : c.id))) };
    },
  );
  const orderExport = exportTool(
    'payments.orders.export',
    'orders',
    OrderListed,
    'Export orders',
    'Exports to CSV the orders payments.orders.list shows for the same filters (ids, Contact, dates, status, fulfilment, source, words) in the same order. Every bulk export by an agent waits for a person.',
    async (context, place, given: z.output<typeof OrderListed>) => ({
      columns: ['id', 'number', 'createdAt', 'contactId', 'totalMicros', 'currency'],
      rows: (await ordersListed(context, place, given)).map((o) => [o.id, o.number, o.createdAt, o.contactId, o.total.amountMicros, o.total.currency]),
    }),
  );
  const transactionExport = exportTool(
    'payments.transactions.export',
    'transactions',
    TransactionListed,
    'Export transactions',
    'Exports to CSV the payments, refunds and payouts payments.transactions.list shows for the same filters (Contact, invoice, subscription, dates, kind, status, method, source, provider, words) in the same order. Every bulk export by an agent waits for a person.',
    async (context, _place, given: z.output<typeof TransactionListed>) => ({
      columns: ['id', 'kind', 'at', 'amountMicros', 'currency', 'method', 'status', 'paymentAccountId', 'contactId', 'invoiceId', 'orderId', 'feeMicros'],
      rows: (await transactionsListed(context, given)).map((t) => [t.id, t.kind, t.at, t.amount.amountMicros, t.amount.currency, t.method, t.status, t.paymentAccountId, t.contactId, t.invoiceId, t.orderId, t.fee?.amountMicros ?? 0]),
    }),
  );

  const checkoutAbandon = payTool({
    name: ABANDON_TOOL,
    title: 'Mark abandoned checkouts',
    description: `For the platform's timers only: marks this Sub-account's checkouts that have an email or a phone and stayed unpaid past their quiet period abandoned, ${ABANDON_BATCH} a run, each once, and raises payments.checkout.abandoned for each. A payment after makes one recovered.`,
    input: DueEvent,
    output: z.object({ abandoned: z.number().int().nonnegative() }),
    tables: ['payments.checkouts'],
    actionClass: 'irreversible',
    undo: { none: 'An abandoned checkout closes as recovered when it is paid.' },
    action: 'edit',
    principals: ['system'],
    examples: [{ eventId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', type: 'payments.checkouts-abandon', recordKind: null, recordId: null, data: {}, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(_input, context) {
      const db = dbOf(context);
      const place = placeOf(context);
      const due = await rows<CheckoutRow>(
        db,
        `SELECT * FROM payments.checkouts WHERE sub_account_id = $1 AND account_id = $2 AND status = 'open' AND deleted_at IS NULL
           AND (email IS NOT NULL OR phone IS NOT NULL) AND created_at < now() - payments.abandon_after()
         ORDER BY created_at LIMIT ${ABANDON_BATCH} FOR UPDATE SKIP LOCKED`,
        [place.subAccountId, place.accountId],
      );
      if (due.length === 0) return kept(context, { abandoned: 0 });
      for (const row of due) {
        const before = await snap(db, 'checkout', place, row.id);
        await db.query("UPDATE payments.checkouts SET status = 'abandoned', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, row.id]);
        await logRow(context, 'checkout', place, row.id, before);
        const shown = await checkoutOut(db, deps, place, row, context.now(), await pageLinks(deps, place));
        context.activity.event({
          type: 'payments.checkout.abandoned',
          schemaVersion: 1,
          recordKind: 'checkout',
          recordId: row.id,
          data: json({ checkoutId: row.id, contactId: row.contact_id, email: row.email, phone: row.phone, amount: shown.total, priceIds: row.items.map((i) => i.priceId) }),
        });
      }
      return { abandoned: due.length };
    },
  });
  const checkoutPage = payTool({
    name: 'payments.checkout-pages.get',
    visitor: { token: (input) => ({ kind: 'payments.checkout', value: input.checkoutId }) },
    title: "Open a checkout's pay page",
    description:
      "What a checkout's hosted pay page shows (its payUrl): who sells, its lines, discount, shipping, tax and total, the payment provider's own card fields while it is unpaid and its store can take cards (the card is typed only there, then paid with payments.checkouts.complete), the words the payer agrees to by paying when the card is kept for its subscriptions' renewals or an upsell (agreement), where the page sends the payer once it is paid, and the bank check its payment still waits for when the provider holds it for the payer (check; then payments.checkout-pages.checked). While a payment link's or a cart's checkout is unpaid and sells what ships where the store has a shipping rate (ships), the payer gives the address and chooses a rate or pickup: sent here (address, shippingRateId, pickup), the checkout is priced with them (its shipping options, shipping, tax and total), the total they then confirm when paying.",
    input: z.object({
      checkoutId: Id,
      address: jsonParam(PostalAddress).optional().describe('Where the payer ships it, which an open checkout is priced at (its shipping options and tax).'),
      shippingRateId: Id.optional().describe("The shipping rate the payer chose (one of the checkout's shippingOptions), priced into an open checkout's total."),
      pickup: queryBoolean().optional().describe('The payer picks it up, where a pickup rate is offered.'),
    }),
    output: CheckoutPage,
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    examples: [{ checkoutId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await checkoutRow(db, place, input.checkoutId);
      if (!row) throw notFound();
      const open = row.status === 'open' || row.status === 'abandoned' || row.status === 'failed';
      const payment = row.payment_id === null ? null : await paymentRow(db, place, row.payment_id);
      const waits = row.shown_status === 'awaiting-payment' && payment !== null && awaitsByHand(payment) && isManualMethod(payment.method);
      const waitingOrder = waits && row.order_id !== null ? await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, row.order_id]) : null;
      const released = waitingOrder !== null && waitingOrder !== undefined && stockWentBack(waitingOrder);
      let account: AccountRow | null = open || waits ? (row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : await salesAccount(db, place)) : null;
      if (account && !canTakePayments(account)) account = null;
      let fieldsUrl: string | null = null;
      if (account) {
        const provider = providerOf(deps, account.provider);
        const { setupId } = await provider.startCardSetup({ providerAccountId: account.provider_account_id, customer: row.contact_id ?? row.email ?? row.id, idempotencyKey: `checkout-page:${row.id}` });
        fieldsUrl = provider.cardFields({ providerAccountId: account.provider_account_id, setupId }).url;
      }
      const priceIds = row.items.flatMap((i) => (i.priceId === null ? [] : [i.priceId]));
      const recurring = priceIds.length === 0 ? [] : await rows<{ id: string }>(db, 'SELECT id FROM payments.prices WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY($3::uuid[]) AND interval IS NOT NULL', [place.subAccountId, place.accountId, priceIds]);
      const kinds = new Set(recurring.map((r) => r.id));
      const business = await businessName(db, place);
      const everyManual = await manualMethods(db, place);
      const manual = everyManual.filter((m) => m.on).map(({ method, instructions }) => ({ method, instructions }));
      const heldBy = payment?.status === 'processing' && payment.payment_account_id !== null ? await accountOf(db, context.tenant, payment.payment_account_id) : null;
      const word = payment && heldBy ? await providerWord(providerOf(deps, heldBy.provider), heldBy, payment, 'key').catch(() => null) : null;
      const upsells =
        (row.status === 'paid' || row.status === 'recovered') && row.card_link_id !== null && row.upsell_price_ids.length > 0
          ? await rows<{ id: string; name: string; amount_micros: string; currency: string; interval: 'day' | 'week' | 'month' | 'year' | null }>(
              db,
              `SELECT pr.id, p.name, pr.amount_micros::text, pr.currency, pr.interval FROM payments.prices pr
                 JOIN payments.products p ON p.sub_account_id = pr.sub_account_id AND p.account_id = pr.account_id AND p.id = pr.product_id
                WHERE pr.sub_account_id = $1 AND pr.account_id = $2 AND pr.id = ANY($3::uuid[]) AND pr.active AND pr.deleted_at IS NULL AND p.deleted_at IS NULL
                  AND NOT EXISTS (SELECT 1 FROM payments.orders o WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.checkout_id = $4 AND o.source = 'upsell' AND o.deleted_at IS NULL
                                    AND o.lines @> jsonb_build_array(jsonb_build_object('priceId', pr.id::text)))
                ORDER BY array_position($3::uuid[], pr.id)`,
              [place.subAccountId, place.accountId, row.upsell_price_ids, row.id],
            )
          : [];
      const keptOn = upsells.length === 0 || row.card_link_id === null ? null : await one<{ payment_account_id: string }>(db, 'SELECT payment_account_id FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.card_link_id]);
      const offers: { priceId: string; name: string; amount: { amountMicros: number; currency: string }; interval: (typeof upsells)[number]['interval'] }[] = [];
      for (const u of upsells) {
        const q = keptOn ? await upsellQuote(db, place, deps, row, u.id, keptOn.payment_account_id, context.now()).catch(() => null) : null;
        if (!q || q.lines.length === 0 || q.changes.some((c) => c.kind === 'sold-out' || c.kind === 'removed')) continue;
        offers.push({ priceId: u.id, name: u.name, amount: { amountMicros: q.total, currency: q.currency }, interval: u.interval });
      }
      const choice = { ...(input.address ? { address: input.address } : {}), ...(input.shippingRateId ? { shippingRateId: input.shippingRateId } : {}), ...(input.pickup ? { pickup: true } : {}) };
      const shownCheckout = await checkoutOut(db, deps, place, row, context.now(), await pageLinks(deps, place), undefined, open ? choice : {});
      return {
        business,
        theme: await checkoutTheme(db, place),
        checkout: shownCheckout,
        processingFee: account ? feeShown(account, waits && payment ? num(payment.amount_micros) : shownCheckout.total.amountMicros, shownCheckout.total.currency, CHECKOUT_FEE_METHODS) : null,
        fieldsUrl,
        returnUrl: row.return_url,
        agreement: open ? cardAgreement(business, priceIds.filter((id) => kinds.has(id)).length, row.upsell_price_ids.length > 0) : null,
        askPayer: open && row.contact_id === null && row.email === null,
        ships: open && (await needsShipping(db, place, row, shownCheckout.total.currency)),
        check: word?.status === 'action_required' ? word.check : null,
        manualMethods: (open && kinds.size === 0 && row.upsell_price_ids.length === 0) || released ? manual : [],
        awaiting: payment !== null && awaitsByHand(payment) && isManualMethod(payment.method) ? { method: payment.method, instructions: everyManual.find((m) => m.method === payment.method)?.instructions ?? '', released } : null,
        upsells: offers,
      };
    },
  });

  const upsellAccept = payTool({
    name: UPSELL_TOOL,
    visitor: { token: (input) => ({ kind: 'payments.checkout', value: input.checkoutId }) },
    title: 'Accept a one-click upsell',
    description:
      "Within an hour of paying a checkout by card, buys one of the prices it offers as upsells (upsell on payments.checkouts.create, which only the seller names; priceId, else the first offered), one of it, on the card it was paid with, which the payer agreed to as they paid, with nothing typed again: priced from the catalogue then with tax from the checkout's address, charged once, as an order of its own (placed and paid) with its receipt, and a subscription on that card for a recurring price. Accepting the same price again answers the order it made.",
    input: z.object({ checkoutId: Id, priceId: Id.optional(), quantity: wholeNumber({ min: 1, max: 100 }).optional() }),
    output: z.object({ order: Order, payment: Payment.nullable(), subscriptionId: Id.nullable() }),
    tables: ['payments.orders', 'payments.payments', 'payments.subscriptions', 'payments.sequences', 'payments.variants'],
    actionClass: 'irreversible',
    undo: { none: 'An upsell paid is refunded with payments.refunds.create, and its subscription cancelled; the receipt sent stays sent.' },
    action: 'create',
    includes: [SEND_MESSAGE],
    principals: ['user', 'visitor'],
    examples: [{ checkoutId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await lockUnder(context, place, 'checkout', input.checkoutId, () => checkoutRow(db, place, input.checkoutId, true));
      if (!row) throw notFound();
      if (context.tenant.principal.kind !== 'visitor') {
        const buyer =
          row.contact_id ??
          (row.order_id === null ? null : ((await one<{ contact_id: string | null }>(db, 'SELECT contact_id FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.order_id]))?.contact_id ?? null));
        if (buyer !== null && !(await seen(context, place, [buyer])).has(buyer)) throw notFound();
      }
      const priceId = input.priceId ?? row.upsell_price_ids[0];
      if (priceId === undefined || !row.upsell_price_ids.includes(priceId)) {
        throw invalid(input.priceId === undefined ? 'checkoutId' : 'priceId', row.upsell_price_ids.length ? 'This checkout does not offer that as an upsell.' : 'This checkout offers no upsell.');
      }
      const done = await one<OrderRow>(
        db,
        "SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND checkout_id = $3 AND source = 'upsell' AND lines @> jsonb_build_array(jsonb_build_object('priceId', $4::text)) AND deleted_at IS NULL",
        [place.subAccountId, place.accountId, row.id, priceId],
      );
      if (done) {
        const paidWith = await one<PaymentRow>(db, "SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND order_id = $3 AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1", [place.subAccountId, place.accountId, done.id]);
        return kept(context, { order: await orderOut(db, place, done), payment: paidWith ? paymentOut(paidWith) : null, subscriptionId: done.subscription_id });
      }
      if (row.status !== 'paid' && row.status !== 'recovered') throw invalid('checkoutId', 'Pay the checkout first: an upsell comes after paying.');
      const main = row.payment_id === null ? null : await paymentRow(db, place, row.payment_id);
      const paidOrder = await one<{ contact_id: string | null; fresh: boolean }>(
        db,
        "SELECT contact_id, clock_timestamp() - created_at <= interval '1 hour' AS fresh FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3",
        [place.subAccountId, place.accountId, row.order_id],
      );
      const contactId = paidOrder?.contact_id ?? null;
      if (main?.status !== 'succeeded' || row.card_link_id === null || contactId === null) throw invalid('checkoutId', 'This checkout was not paid by a card that was kept, so an upsell cannot go on it.');
      if (paidOrder?.fresh !== true) throw invalid('checkoutId', 'An upsell can be accepted only within an hour of paying.');
      const link = await one<{ card_id: string | null; contact_id: string; payment_account_id: string }>(
        db,
        'SELECT card_id, contact_id, payment_account_id FROM payments.card_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, row.card_link_id],
      );
      if (!link || link.card_id === null) throw invalid('checkoutId', 'The payment provider has not finished saving the card yet. Try again in a moment.');
      const card = await cardRow(db, place, link.card_id);
      if (!card || card.removed_at !== null || card.contact_id !== contactId || card.payment_account_id !== link.payment_account_id) throw invalid('checkoutId', 'The card this checkout was paid with is no longer saved.');
      const account = await accountOf(db, context.tenant, card.payment_account_id);
      if (!account || !canTakePayments(account)) throw invalid('checkoutId', 'The Payment account that holds the card cannot take payments now.');
      if ((input.quantity ?? 1) !== 1) throw invalid('quantity', 'An upsell is bought as it was offered: one.');
      const q = await upsellQuote(db, place, deps, row, priceId, account.id, context.now(), true);
      const gone = q.changes.find((c) => c.kind === 'sold-out' || c.kind === 'removed');
      if (gone || q.lines.length === 0) throw invalid('priceId', gone?.message ?? 'That upsell is no longer for sale.');
      const orderId = uuidv7();
      const cycle = q.meta[0]?.recurring ?? null;
      const subscriptionId = cycle ? uuidv7() : null;
      const payment =
        q.total > 0
          ? await charge(context, deps, {
              place,
              account,
              amountMicros: q.total,
              currency: q.currency,
              method: 'card',
              savedToken: card.provider_token,
              contactId,
              customer: contactId,
              description: `Upsell from checkout ${row.id}`,
              orderId,
              subscriptionId,
              checkoutId: row.id,
              path: 'checkoutId',
              idempotencyKey: `upsell:${row.id}:${priceId}`,
            })
          : null;
      if (subscriptionId && cycle && q.lines[0]?.priceId) {
        const anchor = context.now();
        const periodEnd = periodAfter(anchor, cycle.interval, cycle.every);
        const basis = await startBasis(db, place, q.book, { contactId, productId: q.meta[0]?.productId ?? '', currency: q.currency, buyer: q.buyer });
        await db.query(
          `INSERT INTO payments.subscriptions (sub_account_id, account_id, id, contact_id, price_id, quantity, status, payment_account_id, payment_method_id, current_period_end, period_anchor, checkout_id, tax_basis, unit_amount_micros, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12::jsonb, $13, clock_timestamp())`,
          [place.subAccountId, place.accountId, subscriptionId, contactId, q.lines[0].priceId, q.lines[0].quantity, account.id, card.id, new Date(periodEnd), new Date(anchor), row.id, JSON.stringify(basis), q.lines[0].unitMicros],
        );
        await logRow(context, 'subscription', place, subscriptionId, null);
        await keepRenewal(context, subscriptionId, periodEnd);
      }
      await takeStock(context, place, q.lines);
      await placeOrder(context, place, { id: orderId, checkoutId: row.id, contactId, q, pickup: false, couponCode: null, paymentAccountId: account.id, subscriptionId, source: 'upsell' });
      if (payment === null || payment.status === 'succeeded') {
        orderPaid(context, { orderId, checkoutId: row.id, contactId, amount: q.total, currency: q.currency, paymentId: payment?.id ?? null });
        if (subscriptionId && cycle) await subscriptionCreated(context, place, subscriptionId);
        await receipt(context, db, place, { kind: 'order', id: orderId }, contactId, 'your order', q.total, q.currency, undefined, deps);
      }
      const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, orderId]);
      if (!order) throw notFound();
      return { order: await orderOut(db, place, order), payment: payment ? paymentOut(payment) : null, subscriptionId };
    },
  });

  const closeTool = (name: string, principals: readonly PrincipalKind[], nestedIn: readonly string[], about: { title: string; when: string }) =>
    payTool({
      name,
      title: about.title,
      description: `${about.when}: closes every checkout not paid yet (open or abandoned, its page still live) with a line or a reference naming what it sells, so its pay page and payments.checkouts.complete refuse it from then on. One paid, already closed, or with its payment on its way stays as it is. Answers how many it closed.`,
      input: z.object({ reference: z.object({ kind: z.string().regex(/^[a-z-]+\.[a-z-]+$/), id: Id }) }),
      output: z.object({ closed: z.number().int().nonnegative() }),
      tables: ['payments.checkouts'],
      actionClass: 'reversible',
      action: 'edit',
      principals,
      nestedIn,
      examples: [{ reference: { kind: 'calendars.booking', id: EXAMPLE_ID } }],
      async handler(input, context) {
        const place = placeOf(context);
        const db = dbOf(context);
        ownReference(context, input.reference, 'closes the checkouts of what it sells');
        const found = await rows<{ id: string }>(
          db,
          `SELECT c.id FROM payments.checkouts c
            WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.deleted_at IS NULL AND c.status IN ('open', 'abandoned')
              AND c.created_at > now() - (payments.page_expiry() - now())
              AND (c.reference = $3::jsonb OR c.items @> jsonb_build_array(jsonb_build_object('charge', jsonb_build_object('reference', $3::jsonb))))
            ORDER BY c.id FOR UPDATE`,
          [place.subAccountId, place.accountId, JSON.stringify({ kind: input.reference.kind, id: input.reference.id })],
        );
        for (const { id } of found) {
          const before = await snap(db, 'checkout', place, id);
          await db.query("UPDATE payments.checkouts SET status = 'closed', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, id]);
          await logRow(context, 'checkout', place, id, before);
        }
        const out = { closed: found.length };
        return found.length > 0 ? out : kept(context, out);
      },
    });
  const checkoutClose = closeTool(CLOSE_TOOL, [...PRINCIPALS, 'visitor', 'live-ai-agent'], ['calendars.bookings.cancel'], {
    title: 'Close the checkouts of a cancelled sale',
    when: "Only inside the call of the module whose sale it is, as it cancels it",
  });
  const checkoutCloseFound = closeTool(CLOSE_FOUND_TOOL, ['system'], ['calendars.bookings.erased.follow'], {
    title: "Close the checkouts of a sale the platform cancelled",
    when: "Only inside the platform's own job of the module whose sale it is, as it cancels it (an erased Contact's bookings)",
  });

  return [linkCreate, linkUpdate, cartUpdate, toPayer(checkoutCreate), toPayer(checkoutComplete), checkoutList, orderList, orderFulfil, transactions, checkoutExport, orderExport, transactionExport, checkoutAbandon, toPayer(upsellAccept), toPayer(checkoutPage), checkoutClose, checkoutCloseFound];
}

type TransactionOut = z.output<typeof Transaction>;

const TRANSACTION_SORT: SortFields<TransactionOut> = {
  at: (t) => t.at,
  amount: (t) => t.amount.amountMicros,
  status: (t) => t.status,
  method: (t) => t.method,
};
const ORDER_SORT: SortFields<z.output<typeof Order>> = {
  number: (o) => o.number,
  status: (o) => o.status,
  fulfilment: (o) => o.fulfilment,
  total: (o) => o.total.amountMicros,
  createdAt: (o) => o.createdAt,
};

async function accountSalesSold(context: ToolContext, input: { from?: string | undefined; to?: string | undefined; contactId?: string | undefined; kind?: 'payment' | 'refund' | 'payout' | undefined }): Promise<TransactionOut[]> {
  checkRange(input.from, input.to);
  if (input.kind === 'refund' || input.kind === 'payout' || input.contactId !== undefined) return [];
  const found = await rows<{ id: string; amount: string; currency: string; status: 'paid' | 'pending' | 'failed'; payment_account_id: string; provider: string | null; created_at: Date }>(
    dbOf(context),
    `SELECT s.id, s.amount::text, s.currency, s.status, s.payment_account_id, a.provider, s.created_at FROM payments.account_sales s
       LEFT JOIN payments.accounts a ON a.account_id = s.account_id AND a.id = s.payment_account_id
      WHERE s.account_id = $1 AND s.direction = 'sold' AND ($2::date IS NULL OR s.created_at >= $2::date) AND ($3::date IS NULL OR s.created_at < $3::date + 1)
      ORDER BY s.created_at DESC, s.id DESC`,
    [context.tenant.accountId, input.from ?? null, input.to ?? null],
  );
  return found.map((r) => ({
    id: r.id,
    kind: 'payment' as const,
    amount: { amountMicros: Number(r.amount), currency: r.currency },
    method: 'card',
    status: r.status === 'paid' ? ('succeeded' as const) : r.status === 'failed' ? ('failed' as const) : ('pending' as const),
    paymentAccountId: r.payment_account_id,
    contactId: null,
    companyId: null,
    opportunityId: null,
    invoiceId: null,
    orderId: null,
    subscriptionId: null,
    reference: null,
    at: r.created_at.toISOString(),
    provider: r.provider,
    source: 'account-sale' as const,
    refunded: null,
    refunding: null,
    refundable: null,
    tip: null,
    dispute: null,
    fee: null,
  }));
}

const PAYMENT_SOURCE = `CASE WHEN p.imported THEN 'import' WHEN i.kind = 'payment-link' THEN 'payment-link'
            WHEN i.subscription_id IS NOT NULL THEN 'subscription' WHEN p.invoice_id IS NOT NULL THEN 'invoice'
            WHEN c.link_id IS NOT NULL THEN 'payment-link' WHEN p.checkout_id IS NOT NULL OR p.order_id IS NOT NULL THEN 'checkout'
            WHEN p.subscription_id IS NOT NULL THEN 'subscription' ELSE 'direct' END`;
const PAYMENT_JOINS = `LEFT JOIN payments.invoices i ON i.sub_account_id = p.sub_account_id AND i.account_id = p.account_id AND i.id = p.invoice_id
         LEFT JOIN payments.checkouts c ON c.sub_account_id = p.sub_account_id AND c.account_id = p.account_id AND c.id = p.checkout_id`;

function paymentFigures(r: {
  currency: string;
  pay_status: 'processing' | 'succeeded' | 'failed' | null;
  pay_amount_micros: string | null;
  pay_refunded_micros: string | null;
  pay_refunding_micros: string | null;
  pay_tip_micros: string | null;
  pay_fee_micros: string | null;
  pay_fee_refunded_micros: string | null;
  dispute_stage: 'created' | 'won' | 'lost' | null;
  dispute_micros: string | null;
}) {
  if (r.pay_status === null || r.pay_amount_micros === null) return { refunded: null, refunding: null, refundable: null, tip: null, dispute: null };
  const refunded = r.pay_refunded_micros ?? '0';
  const refunding = r.pay_refunding_micros ?? '0';
  return {
    refunded: { amountMicros: refundedOf({ refunded_micros: refunded, refunding_micros: refunding }), currency: r.currency },
    refunding: { amountMicros: num(refunding), currency: r.currency },
    refundable: {
      amountMicros: refundableMicros(
        { status: r.pay_status, amount_micros: r.pay_amount_micros, refunded_micros: refunded, fee_micros: r.pay_fee_micros ?? '0', fee_refunded_micros: r.pay_fee_refunded_micros ?? '0' },
        r.dispute_stage === 'lost' ? num(r.dispute_micros) : 0,
      ),
      currency: r.currency,
    },
    tip: { amountMicros: num(r.pay_tip_micros ?? '0'), currency: r.currency },
    dispute: r.dispute_stage === null ? null : { status: r.dispute_stage, amount: { amountMicros: num(r.dispute_micros), currency: r.currency } },
  };
}

async function transactionRows(
  context: ToolContext,
  place: Place,
  input: { from?: string | undefined; to?: string | undefined; contactId?: string | undefined; kind?: 'payment' | 'refund' | 'payout' | undefined },
): Promise<TransactionOut[]> {
  checkRange(input.from, input.to);
  const found = await rows<{
    id: string;
    kind: 'payment' | 'refund' | 'payout';
    amount_micros: string;
    currency: string;
    method: string;
    status: 'processing' | 'succeeded' | 'failed' | 'pending';
    payment_account_id: string | null;
    contact_id: string | null;
    company_id: string | null;
    opportunity_id: string | null;
    invoice_id: string | null;
    order_id: string | null;
    subscription_id: string | null;
    reference_module: string | null;
    reference_id: string | null;
    at: Date;
    provider: string | null;
    source: z.output<typeof TransactionSource>;
    pay_status: 'processing' | 'succeeded' | 'failed' | null;
    pay_amount_micros: string | null;
    pay_refunded_micros: string | null;
    pay_refunding_micros: string | null;
    pay_tip_micros: string | null;
    pay_fee_micros: string | null;
    pay_fee_refunded_micros: string | null;
    fee_micros: string | null;
    dispute_stage: 'created' | 'won' | 'lost' | null;
    dispute_micros: string | null;
  }>(
    dbOf(context),
    `SELECT t.*, a.provider FROM (
       SELECT p.id, 'payment' AS kind, p.amount_micros, p.currency, p.method, p.status, p.payment_account_id, p.contact_id, i.company_id, i.opportunity_id,
              p.invoice_id, p.order_id, p.subscription_id, NULL::text AS reference_module, NULL::uuid AS reference_id, p.created_at AS at,
              ${PAYMENT_SOURCE} AS source, p.status AS pay_status, p.amount_micros AS pay_amount_micros, p.refunded_micros AS pay_refunded_micros, ${REFUNDING_SQL} AS pay_refunding_micros,
              p.tip_micros AS pay_tip_micros, p.fee_micros AS pay_fee_micros, p.fee_refunded_micros AS pay_fee_refunded_micros, p.fee_micros,
              d.stage AS dispute_stage, d.amount_micros AS dispute_micros
         FROM payments.payments p ${PAYMENT_JOINS}
         LEFT JOIN LATERAL (${disputesOf('p.sub_account_id', 'p.account_id', 'p.id')}) d ON true
        WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL
       UNION ALL
       SELECT r.id, 'refund', r.amount_micros, r.currency, p.method, r.status, r.payment_account_id, p.contact_id, i.company_id, i.opportunity_id,
              p.invoice_id, p.order_id, p.subscription_id, NULL, NULL, r.created_at,
              ${PAYMENT_SOURCE}, NULL, NULL, NULL, NULL, NULL, NULL, NULL, r.fee_micros, NULL, NULL
         FROM payments.refunds r JOIN payments.payments p ON p.sub_account_id = r.sub_account_id AND p.account_id = r.account_id AND p.id = r.payment_id
         ${PAYMENT_JOINS}
        WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.deleted_at IS NULL
       UNION ALL
       -- Money paid out of a Payment account: succeeded once paid, pending while the provider pays
       -- it, processing while it has not answered.
       SELECT po.id, 'payout', po.amount_micros, po.currency, 'payout',
              CASE po.status WHEN 'paid' THEN 'succeeded' WHEN 'failed' THEN 'failed' WHEN 'pending' THEN 'pending' ELSE 'processing' END,
              po.payment_account_id, NULL, NULL, NULL, NULL, NULL, NULL, po.reference_module, po.reference_id, po.created_at,
              'payout', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
         FROM payments.payouts po
        WHERE po.sub_account_id = $1 AND po.account_id = $2
     ) t
     LEFT JOIN payments.accounts a ON a.account_id = $2 AND a.id = t.payment_account_id
     WHERE ($3::text IS NULL OR t.kind = $3) AND ($4::uuid IS NULL OR t.contact_id = $4)
       AND ($5::date IS NULL OR t.at >= $5::date) AND ($6::date IS NULL OR t.at < $6::date + 1)
     ORDER BY t.at DESC, t.id DESC`,
    [place.subAccountId, place.accountId, input.kind ?? null, input.contactId ?? null, input.from ?? null, input.to ?? null],
  );
  const visible = await seen(context, place, found.map((r) => r.contact_id));
  return found
    .filter((r) => r.contact_id === null || visible.has(r.contact_id))
    .map((r) => ({
      id: r.id,
      kind: r.kind,
      amount: { amountMicros: num(r.amount_micros), currency: r.currency },
      method: r.method,
      status: r.status,
      paymentAccountId: r.payment_account_id,
      contactId: r.contact_id,
      companyId: r.company_id,
      opportunityId: r.opportunity_id,
      invoiceId: r.invoice_id,
      orderId: r.order_id,
      subscriptionId: r.subscription_id,
      reference: r.reference_module !== null && r.reference_id !== null ? { module: r.reference_module, id: r.reference_id } : null,
      at: iso(r.at) ?? '',
      provider: r.provider,
      source: r.source,
      ...paymentFigures(r),
      fee: r.kind === 'payout' ? null : { amountMicros: num(r.fee_micros ?? '0'), currency: r.currency },
    }));
}

export { ToolError };

export const ORDER_PAID = 'payments.order.paid';

async function placeOrder(
  context: ToolContext,
  place: Place,
  o: { id: string; checkoutId: string; contactId: string | null; q: Quote; pickup: boolean; couponCode: string | null; paymentAccountId: string | null; subscriptionId: string | null; source: 'upsell' | null },
): Promise<void> {
  const db = dbOf(context);
  const { q } = o;
  await db.query(
    `INSERT INTO payments.orders (sub_account_id, account_id, id, number, contact_id, lines, currency, shipping_micros, pickup, tax_micros, discount_micros, total_micros,
       coupon_code, payment_account_id, subscription_id, checkout_id, source, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, clock_timestamp())`,
    [
      place.subAccountId,
      place.accountId,
      o.id,
      await nextNumber(db, place, 'order'),
      o.contactId,
      JSON.stringify(q.lines),
      q.currency,
      q.shipping,
      o.pickup,
      q.tax,
      q.discount,
      q.total,
      o.couponCode,
      o.paymentAccountId,
      o.subscriptionId,
      o.checkoutId,
      o.source,
    ],
  );
  await logRow(context, 'order', place, o.id, null);
  const productIds = [...new Set(q.lines.flatMap((l) => (typeof l.productId === 'string' ? [l.productId] : [])))];
  context.activity.event({
    type: 'payments.order.placed',
    schemaVersion: 1,
    recordKind: 'order',
    recordId: o.id,
    data: json({
      orderId: o.id,
      checkoutId: o.checkoutId,
      contactId: o.contactId,
      amount: q.total,
      currency: q.currency,
      productIds,
      productId: productIds,
      couponCode: o.couponCode,
      items: q.lines.map((l) => ({ name: l.description, productId: l.productId, priceId: l.priceId, quantity: l.quantity, amount: { amountMicros: l.totalMicros, currency: q.currency } })),
    }),
  });
}

function orderPaid(context: ToolContext, o: { orderId: string; checkoutId: string; contactId: string | null; amount: number; currency: string; paymentId: string | null }): void {
  context.activity.event({ type: ORDER_PAID, schemaVersion: 1, recordKind: 'order', recordId: o.orderId, data: json({ ...o, amount: { amountMicros: o.amount, currency: o.currency } }) });
}

async function startedBy(db: ClientBase, place: Place, checkoutId: string): Promise<string[]> {
  const found = await rows<{ id: string }>(
    db,
    `SELECT s.id FROM payments.subscriptions s
      WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.checkout_id = $3 AND s.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM payments.orders o WHERE o.sub_account_id = s.sub_account_id AND o.account_id = s.account_id AND o.checkout_id = s.checkout_id AND o.source = 'upsell' AND o.subscription_id = s.id)
      ORDER BY s.id`,
    [place.subAccountId, place.accountId, checkoutId],
  );
  return found.map((s) => s.id);
}

export async function checkoutSettled(
  context: ToolContext,
  deps: Deps,
  place: Place,
  payment: { checkout_id: string | null; id: string; order_id?: string | null },
  outcome: 'succeeded' | 'failed',
  reason: string | null,
): Promise<void> {
  if (payment.checkout_id === null) return;
  const db = dbOf(context);
  const row = await one<CheckoutRow>(db, 'SELECT * FROM payments.checkouts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, payment.checkout_id]);
  if (!row) return;
  if (row.payment_id !== payment.id) {
    const upsold =
      payment.order_id === null || payment.order_id === undefined
        ? null
        : await one<OrderRow>(db, "SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND checkout_id = $4 AND source = 'upsell'", [
            place.subAccountId,
            place.accountId,
            payment.order_id,
            row.id,
          ]);
    if (!upsold) return;
    if (outcome === 'succeeded') {
      const total = num(upsold.total_micros);
      orderPaid(context, { orderId: upsold.id, checkoutId: row.id, contactId: upsold.contact_id, amount: total, currency: upsold.currency, paymentId: payment.id });
      if (upsold.subscription_id !== null) await subscriptionCreated(context, place, upsold.subscription_id);
      await receipt(context, db, place, { kind: 'order', id: upsold.id }, upsold.contact_id, 'your order', total, upsold.currency, undefined, deps);
    } else {
      await giveBackStock(context, place, upsold.lines.filter((l) => l.stockTaken !== undefined));
      if (upsold.subscription_id !== null) await endUnpaidSubscription(context, place, upsold.subscription_id);
    }
    return;
  }
  if (outcome === 'succeeded') {
    const order = row.order_id === null ? null : await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.order_id]);
    if (!order) return;
    const total = num(order.total_micros);
    orderPaid(context, { orderId: order.id, checkoutId: row.id, contactId: order.contact_id, amount: total, currency: order.currency, paymentId: payment.id });
    for (const id of await startedBy(db, place, row.id)) await subscriptionCreated(context, place, id);
    await receipt(context, db, place, { kind: 'order', id: order.id }, order.contact_id, 'your order', total, order.currency, undefined, deps);
    return;
  }
  if (row.status === 'failed') return;
  const before = await snap(db, 'checkout', place, row.id);
  await db.query("UPDATE payments.checkouts SET status = 'failed', failure = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
    place.subAccountId,
    place.accountId,
    row.id,
    reason ?? 'The payment failed.',
  ]);
  await logRow(context, 'checkout', place, row.id, before);
  await endUnpaidCheckout(context, place, row.id);
  await releaseFailedOrder(context, deps, place, row, payment.id, reason ?? 'The payment failed.');
}

async function giveBackStock(context: ToolContext, place: Place, lines: readonly OrderLineStored[]): Promise<void> {
  const db = dbOf(context);
  for (const [variantId, n] of stockTaken(lines)) {
    const before = await snap(db, 'variant', place, variantId, { lock: true });
    if (n === 0 || !before || before.value['stock'] === null || before.value['stock'] === undefined) continue;
    await db.query('UPDATE payments.variants SET stock = stock + $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, variantId, n]);
    await logRow(context, 'variant', place, variantId, before);
  }
}

async function writeOrderLines(context: ToolContext, place: Place, orderId: string, lines: readonly OrderLineStored[]): Promise<void> {
  const db = dbOf(context);
  const before = await snap(db, 'order', place, orderId);
  await db.query('UPDATE payments.orders SET lines = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, orderId, JSON.stringify(lines)]);
  await logRow(context, 'order', place, orderId, before);
}

export async function releaseOrderStock(context: ToolContext, place: Place, order: Pick<OrderRow, 'id' | 'lines'>): Promise<boolean> {
  if (!stockTaken(order.lines).some(([, n]) => n > 0)) return false;
  await giveBackStock(context, place, order.lines);
  await writeOrderLines(context, place, order.id, order.lines.map((l) => (l.variantId ? { ...l, stockTaken: 0, stockReleased: (l.stockReleased ?? 0) + (l.stockTaken ?? l.quantity) } : l)));
  return true;
}

export async function retakeOrderStock(context: ToolContext, place: Place, order: Pick<OrderRow, 'id' | 'number' | 'lines'>, by: 'staff' | 'payer' = 'staff'): Promise<void> {
  const db = dbOf(context);
  const wanted = new Map<string, number>();
  for (const l of order.lines) if (l.variantId && (l.stockReleased ?? 0) > 0) wanted.set(l.variantId, (wanted.get(l.variantId) ?? 0) + (l.stockReleased ?? 0));
  if (wanted.size === 0) return;
  const taken = new Map<string, number>();
  for (const [variantId, n] of [...wanted].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const before = await snap(db, 'variant', place, variantId, { lock: true });
    const stock = before?.value['stock'];
    if (!before || typeof stock !== 'number' || (before.value['deleted_at'] !== null && before.value['deleted_at'] !== undefined)) continue;
    if (stock < n) {
      const product = await one<{ allow_backorders: boolean }>(
        db,
        'SELECT p.allow_backorders FROM payments.variants v JOIN payments.products p ON p.sub_account_id = v.sub_account_id AND p.account_id = v.account_id AND p.id = v.product_id WHERE v.sub_account_id = $1 AND v.account_id = $2 AND v.id = $3',
        [place.subAccountId, place.accountId, variantId],
      );
      if (!product?.allow_backorders) {
        const line = order.lines.find((l) => l.variantId === variantId);
        if (by === 'payer') throw invalid('items', `${line?.description ?? 'One of the items'} now has ${stock} left in stock, fewer than the ${n} order ${order.number} needs, so it cannot be paid now.`);
        throw invalid('id', `Order ${order.number} gave its stock back while it waited unpaid, and ${line?.description ?? 'one of its items'} now has ${stock} left in stock, fewer than the ${n} it needs. Add stock, or call the order off with payments.orders.mark-unpaid.`);
      }
    }
    taken.set(variantId, Math.min(stock, n));
    await db.query('UPDATE payments.variants SET stock = GREATEST(stock - $4, 0), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, variantId, n]);
    await logRow(context, 'variant', place, variantId, before);
  }
  const lines = order.lines.map((l) => {
    if (!l.variantId || (l.stockReleased ?? 0) === 0) return l;
    const { stockReleased, ...rest } = l;
    const left = taken.get(l.variantId) ?? 0;
    const mine = Math.min(left, stockReleased ?? 0);
    taken.set(l.variantId, left - mine);
    return { ...rest, stockTaken: mine };
  });
  await writeOrderLines(context, place, order.id, lines);
}

export async function orderWaiting(db: ClientBase, place: Place, id: string): Promise<{ order: OrderRow; payment: PaymentRow | null; paid: boolean } | null> {
  const order = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [place.subAccountId, place.accountId, id]);
  if (!order) return null;
  const payments = await rows<PaymentRow>(db, 'SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND order_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    order.id,
  ]);
  return { order, payment: payments.find(awaitsByHand) ?? null, paid: payments.some((p) => p.status === 'succeeded') && !payments.some((p) => p.status === 'processing') };
}

export const stockWentBack = (order: Pick<OrderRow, 'lines'>): boolean => order.lines.some((l) => (l.stockReleased ?? 0) > 0);

const STILL_WAITS = 'This checkout has placed its order, which waits to be paid as its page says.';

async function payLater(
  context: ToolContext,
  deps: Deps,
  place: Place,
  row: CheckoutRow,
  order: OrderRow,
  waiting: PaymentRow,
  input: {
    card?: string | undefined;
    method?: z.output<typeof ManualMethodKind> | undefined;
    giftCardCode?: string | undefined;
    confirmTotal?: { amountMicros: number; currency: string } | undefined;
    confirmFee?: { amountMicros: number; currency: string } | undefined;
  },
) {
  const db = dbOf(context);
  const released = stockWentBack(order);
  const due = num(waiting.amount_micros);
  const total = num(order.total_micros);
  if (input.card !== undefined && input.method !== undefined) throw invalid('method', 'Pay by card or by a manual method, not both.');
  if (input.card === undefined && (input.method === undefined || !released)) throw invalid('id', STILL_WAITS);
  if (input.giftCardCode !== undefined) throw invalid('giftCardCode', `Order ${order.number} is placed already, so a gift card cannot be added to it: ${format(due, order.currency)} is left to pay.`);
  if (input.confirmTotal && (input.confirmTotal.amountMicros !== total || input.confirmTotal.currency !== order.currency)) {
    throw invalid('confirmTotal', `Order ${order.number} was placed for ${format(total, order.currency)}, and ${format(due, order.currency)} of it is left to pay.`);
  }
  const done = async (payment: PaymentRow, checks: { url: string }[]) => {
    const after = await checkoutRow(db, place, row.id);
    const now = await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, order.id]);
    if (!after || !now) throw notFound();
    return { checkout: await checkoutOut(db, deps, place, after, context.now(), await pageLinks(deps, place)), order: await orderOut(db, place, now), payment: paymentOut(payment), checks };
  };
  if (input.method !== undefined) {
    const method = input.method;
    if (!(await offeredManualMethods(db, place)).some((m) => m.method === method)) throw invalid('method', 'This way to pay is not offered here.');
    confirmedFee(0, order.currency, input.confirmFee);
    await retakeOrderStock(context, place, order, 'payer');
    const before = await snap(db, 'payment', place, waiting.id);
    await db.query('UPDATE payments.payments SET method = $4, created_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, waiting.id, method, new Date(context.now())]);
    await logRow(context, 'payment', place, waiting.id, before);
    await keepRelease(context, order.id, releaseAt(new Date(context.now()), releaseDaysIn(await settingsOf(db, place))));
    const held = await paymentRow(db, place, waiting.id);
    if (!held) throw notFound();
    return done(held, []);
  }
  let account: AccountRow | null = row.payment_account_id ? await accountOf(db, context.tenant, row.payment_account_id) : await salesAccount(db, place);
  if (account && !canTakePayments(account)) account = null;
  if (!account) throw invalid('card', 'This store cannot take card payments yet.');
  const fee = payerOnPage(context) ? payerFee(account, due, order.currency, 'card') : 0;
  confirmedFee(fee, order.currency, input.confirmFee);
  await retakeOrderStock(context, place, order, 'payer');
  const before = await snap(db, 'payment', place, waiting.id);
  await db.query("UPDATE payments.payments SET status = 'failed', failure = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, waiting.id, 'Paid by card instead.']);
  await logRow(context, 'payment', place, waiting.id, before);
  const payment = await charge(context, deps, {
    place,
    account,
    amountMicros: due + fee,
    feeMicros: fee,
    currency: order.currency,
    method: 'card',
    ...(input.card === undefined ? {} : { card: input.card }),
    contactId: order.contact_id,
    customer: order.contact_id ?? row.email ?? 'guest',
    description: `Order from checkout ${row.id}`,
    orderId: order.id,
    subscriptionId: null,
    checkoutId: row.id,
    path: 'card',
  });
  const checkoutBefore = await snap(db, 'checkout', place, row.id);
  await db.query('UPDATE payments.checkouts SET payment_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, payment.id]);
  await logRow(context, 'checkout', place, row.id, checkoutBefore);
  if (order.payment_account_id !== account.id) {
    const orderBefore = await snap(db, 'order', place, order.id);
    await db.query('UPDATE payments.orders SET payment_account_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, order.id, account.id]);
    await logRow(context, 'order', place, order.id, orderBefore);
  }
  if (payment.status === 'succeeded') {
    orderPaid(context, { orderId: order.id, checkoutId: row.id, contactId: order.contact_id, amount: total, currency: order.currency, paymentId: payment.id });
    await receipt(context, db, place, { kind: 'order', id: order.id }, order.contact_id, 'your order', total, order.currency, undefined, deps);
    await reportPaid(context, deps, place, { id: row.id, items: row.items, reference: row.reference, orderId: order.id }, payment);
  }
  return done(payment, payment.check === null ? [] : [payment.check]);
}

function stockTaken(lines: readonly OrderLineStored[]): [string, number][] {
  const taken = new Map<string, number>();
  for (const line of lines) if (line.variantId) taken.set(line.variantId, (taken.get(line.variantId) ?? 0) + (line.stockTaken ?? line.quantity));
  return [...taken].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function releaseFailedOrder(context: ToolContext, deps: Deps, place: Place, row: CheckoutRow, failedPaymentId: string, reason: string): Promise<void> {
  const db = dbOf(context);
  const order = row.order_id === null ? null : await one<OrderRow>(db, 'SELECT * FROM payments.orders WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.order_id]);
  if (order) {
    await giveBackStock(context, place, order.lines);
    await releaseCoupon(context, place, order.coupon_code, order.currency);
  }
  const paid = await rows<PaymentRow>(
    db,
    "SELECT * FROM payments.payments WHERE sub_account_id = $1 AND account_id = $2 AND checkout_id = $3 AND id <> $4 AND status = 'succeeded' AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    [place.subAccountId, place.accountId, row.id, failedPaymentId],
  );
  for (const p of paid) {
    const left = refundableMicros(p);
    if (left <= 0) continue;
    try {
      await refund(context, deps, place, p, left, reason);
    } catch (error) {
      if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
      context.activity.event({
        type: 'payments.needs-attention',
        schemaVersion: 1,
        subAccountId: place.subAccountId,
        data: { paymentId: p.id, message: `An order failed, but the ${format(left, p.currency)} it took this way could not be given back: ${error.body.message} Refund it by hand.` },
      });
    }
  }
}
