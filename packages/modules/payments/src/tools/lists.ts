// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { COUPON_STATES, couponState } from '../coupons.ts';
import { Sort, checkFields, checkOperators, filterEnv, listKey, queryRecords, listViewer, readPosition, resolveSmartList, writePosition, type Filter as FilterShape } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import { type Clock, type Deps, day, dbOf, pageLinks, notFound, one, payTool, placeOf, rows, today } from '../common.ts';
import { SettingsOut } from '../invoicing.ts';
import { ListInput, type Listed, type SortFields, contactWords, holdsWords, inRange, sorted } from '../listing.ts';
import { money, subtract, sum } from '../money.ts';
import {
  Coupon,
  EXAMPLE_ID,
  Estimate,
  Filter,
  GiftCardListed,
  Id,
  InvoiceSchedule,
  LocalDate,
  jsonParam,
  listParam,
  Invoice,
  InvoiceFigures,
  InvoiceStatus,
  type Money,
  PageInput,
  PaymentLink,
  Product,
  ShippingRate,
  SubscriptionListed,
  TaxRate,
  page,
  z,
} from '../schemas.ts';
import { PRODUCT_KIND, productRowsOf } from '../records.ts';
import {
  type CouponRow,
  type InvoiceRow,
  type ProductRow,
  type ShippingRow,
  type SubscriptionRow,
  couponOut,
  invoiceOut,
  productOut,
  productRow,
  settingsOut,
  shippingOut,
  subscriptionOut,
  taxRateOut,
  taxRates,
  INVOICE_REFUNDING_SQL,
} from '../store.ts';
import { type EstimateRow, estimateOut } from './estimates.ts';
import { type ScheduleRow, scheduleOut } from './invoices.ts';
import { type GiftCardRow, giftListed } from './money-tools.ts';
import { type LinkRow, checkRange, linkOut, pageOf, seen } from './sales.ts';

const EstimateStatus = z.enum(['draft', 'sent', 'accepted', 'declined', 'expired']);
const SubscriptionStatus = z.enum(['active', 'paused', 'past-due', 'cancelled', 'moving']);

type InvoiceOut = z.infer<typeof Invoice>;

const INVOICE_SORT: SortFields<InvoiceOut> = {
  number: (i) => i.number,
  name: (i) => i.name,
  status: (i) => i.status,
  issuedOn: (i) => i.issuedOn,
  dueOn: (i) => i.dueOn,
  total: (i) => i.total.amountMicros,
  amountDue: (i) => i.amountDue.amountMicros,
  amountPaid: (i) => i.amountPaid.amountMicros,
  createdAt: (i) => i.createdAt,
};
const ESTIMATE_SORT: SortFields<z.infer<typeof Estimate>> = {
  number: (e) => e.number,
  status: (e) => e.status,
  total: (e) => e.total.amountMicros,
  expiresOn: (e) => e.expiresOn,
  createdAt: (e) => e.createdAt,
};
const SUBSCRIPTION_SORT: SortFields<z.infer<typeof SubscriptionListed>> = {
  status: (s) => s.status,
  productName: (s) => s.productName,
  amount: (s) => s.unitAmount?.amountMicros ?? null,
  currentPeriodEnd: (s) => s.currentPeriodEnd,
  createdAt: (s) => s.createdAt,
};
const COUPON_SORT: SortFields<z.infer<typeof Coupon>> = {
  code: (c) => c.code,
  name: (c) => c.name,
  redemptions: (c) => c.redemptions,
  startsAt: (c) => c.startsAt,
  endsAt: (c) => c.endsAt,
  createdAt: (c) => c.createdAt,
};
const LINK_SORT: SortFields<z.infer<typeof PaymentLink>> = {
  name: (l) => l.name,
  active: (l) => (l.active ? 1 : 0),
  createdAt: (l) => l.createdAt,
};

type ListedSubscription = SubscriptionRow & {
  l_provider: string | null;
  l_moved: boolean;
  l_product_id: string | null;
  l_product_name: string | null;
  l_amount_micros: string | null;
  l_currency: string | null;
  l_interval: 'day' | 'week' | 'month' | 'year' | null;
  l_every: number | null;
};

function subscriptionListed(s: ListedSubscription) {
  return {
    ...subscriptionOut(s),
    provider: s.l_provider,
    source: s.checkout_id !== null ? ('checkout' as const) : s.l_moved ? ('move' as const) : ('manual' as const),
    productId: s.l_product_id,
    productName: s.l_product_name,
    unitAmount: s.l_amount_micros === null || s.l_currency === null ? null : money(s.l_amount_micros, s.l_currency),
    recurring: s.l_interval === null ? null : { interval: s.l_interval, every: s.l_every ?? 1 },
  };
}
type MoneyOut = z.infer<typeof Money>;

function invoiceFigures(invoices: readonly InvoiceOut[], clock: Clock): z.infer<typeof InvoiceFigures> {
  const figure = (matching: readonly InvoiceOut[], amount: (i: InvoiceOut) => MoneyOut) => {
    const byCurrency = new Map<string, MoneyOut[]>();
    for (const i of matching) byCurrency.set(i.currency, [...(byCurrency.get(i.currency) ?? []), amount(i)]);
    return { count: matching.length, totals: [...byCurrency].map(([currency, amounts]) => sum(currency, amounts)) };
  };
  const now = today(clock);
  const owing = invoices.filter((i) => i.status !== 'draft' && i.status !== 'void' && i.amountDue.amountMicros > 0);
  return {
    draft: figure(invoices.filter((i) => i.status === 'draft'), (i) => i.total),
    due: figure(owing.filter((i) => i.nextDueOn >= now), (i) => i.amountDue),
    overdue: figure(owing.filter((i) => i.nextDueOn < now), (i) => i.amountDue),
    received: figure(invoices.filter((i) => kept(i).amountMicros > 0), kept),
  };
}

function kept(i: InvoiceOut): MoneyOut {
  return subtract(i.amountPaid, i.amountRefunded);
}

export function listTools(deps: Deps): AnyTool[] {
  const invoices = payTool({
    name: 'payments.invoices.list',
    title: 'List invoices',
    mcp: { core: true },
    description:
      "Use this to find invoices, newest first, by status, Contact, subscription (subscriptionId: the invoices its changes of price made) or invoice number. Returns each one's id, number, status, totals and the amount still due. Also takes an issue date range (from, to), words in the number, the invoice's name or the Contact's name or email (query), and a sort by number, name, status, issuedOn, dueOn, total, amountDue, amountPaid or createdAt; figures count every invoice the other filters match, whatever the status asked.",
    input: ListInput.extend({ status: InvoiceStatus.optional(), contactId: Id.optional(), subscriptionId: Id.optional() }),
    output: page('invoices', Invoice).extend({ figures: InvoiceFigures }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}, { status: 'draft' }, { from: '2026-11-01', to: '2026-11-30', sort: [{ field: 'dueOn', direction: 'asc' }] }],
    async handler(input, context) {
      const place = placeOf(context);
      checkRange(input.from, input.to);
      const found = await rows<InvoiceRow>(
        dbOf(context),
        `SELECT i.*, ${INVOICE_REFUNDING_SQL} AS refunding_micros FROM payments.invoices i WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.deleted_at IS NULL AND i.kind <> 'payment-link'
           AND ($3::uuid IS NULL OR i.contact_id = $3) AND ($4::uuid IS NULL OR i.subscription_id = $4)
         ORDER BY i.created_at DESC, i.id DESC`,
        [place.subAccountId, place.accountId, input.contactId ?? null, input.subscriptionId ?? null],
      );
      const visible = await seen(context, place, found.map((r) => r.contact_id));
      const words = await contactWords(context, place, found.map((r) => r.contact_id), input.query);
      const links = await pageLinks(deps, place);
      const shown = found
        .filter((r) => visible.has(r.contact_id) && inRange(day(r.issued_on), input.from, input.to) && holdsWords(input.query, [r.number, r.name, words(r.contact_id)]))
        .map((r) => invoiceOut(links, r, context));
      const all = sorted(shown.filter((r) => input.status === undefined || r.status === input.status), input.sort, INVOICE_SORT);
      const { rows: invoices, cursor } = pageOf(all, input, 'payments.invoices', (i) => i.createdAt);
      return { invoices, cursor, figures: invoiceFigures(shown, context) };
    },
  });

  const estimates = payTool({
    name: 'payments.estimates.list',
    title: 'List estimates',
    description:
      "Estimates, newest first, with their status, total, expiry and recipients, by status, Contact, the day they were made (from, to) or words in the number or a recipient's name or email; sort by number, status, total, expiresOn or createdAt. An estimate any of whose recipients a Role limited to assigned Records may not see is left out.",
    input: ListInput.extend({ status: EstimateStatus.optional(), contactId: Id.optional() }),
    output: page('estimates', Estimate),
    bearer: { paths: ['estimates.recipients.url'], right: 'send' },
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      checkRange(input.from, input.to);
      const found = await rows<EstimateRow>(
        dbOf(context),
        `SELECT * FROM payments.estimates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND ($3::text IS NULL OR recipients @> jsonb_build_array(jsonb_build_object('contactId', $3::text)))
         ORDER BY created_at DESC, id DESC`,
        [place.subAccountId, place.accountId, input.contactId ?? null],
      );
      const contactIds = found.flatMap((r) => r.recipients.map((x) => x.contactId));
      const visible = await seen(context, place, contactIds);
      const words = await contactWords(context, place, contactIds, input.query);
      const links = await pageLinks(deps, place);
      const shown = found
        .filter((r) => r.recipients.every((x) => visible.has(x.contactId)) && holdsWords(input.query, [r.number, ...r.recipients.map((x) => words(x.contactId))]))
        .map((r) => estimateOut(links, r, context))
        .filter((r) => (input.status === undefined || r.status === input.status) && inRange(r.createdAt, input.from, input.to));
      const { rows: estimates, cursor } = pageOf(sorted(shown, input.sort, ESTIMATE_SORT), input, 'payments.estimates', (e) => e.createdAt);
      return { estimates, cursor };
    },
  });

  const products = payTool({
    name: 'payments.products.list',
    title: 'List products',
    description:
      'The catalogue: products with their prices, variants, tags and custom fields, newest first, by name (any part, any case), by the filter and sort every Record list takes (name, description, price in micros, tags, custom fields), or by a smart list of products; trash=true lists the products in the trash instead.',
    input: PageInput.extend({
      query: z.string().trim().max(100).optional(),
      trash: jsonParam(z.boolean()).optional(),
      filter: jsonParam(Filter).optional(),
      sort: listParam(jsonParam(Sort)).optional(),
      smartListId: Id.optional(),
    }),
    output: page('products', Product).extend({ count: z.number().int() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}, { query: 'retainer' }, { filter: { field: 'price', op: 'less_than', value: 50_000_000 } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const env = await filterEnv(db, place, PRODUCT_KIND, context);
      let filter: FilterShape | null = input.filter ?? null;
      let sort = input.sort ?? [];
      checkFields(env, filter, [], sort);
      checkOperators(env, filter);
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== PRODUCT_KIND) throw notFound();
        if (resolved.broken.length) return { products: [], count: 0, cursor: null };
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
      }
      if (input.query) {
        const byName: FilterShape = { field: 'name', op: 'contains', value: input.query };
        filter = filter ? { all: [filter, byName] } : byName;
      }
      const trash = input.trash === true;
      const key = listKey({ kind: PRODUCT_KIND, filter, sort, trash, smartListId: input.smartListId ?? null });
      const { offset, asOf } = readPosition(input.cursor, key);
      const result = await queryRecords(db, env, context.visibility, { filter, sort, limit: input.limit ?? 50, offset, asOf, trash });
      if (result.broken.length) return { products: [], count: 0, cursor: null };
      const out = [];
      for (const r of await productRowsOf<ProductRow>(db, place, result.ids)) out.push(await productOut(db, place, r, context.visibility));
      return { products: out, count: result.count, cursor: result.next ? writePosition(result.next.offset, key, result.next.asOf ?? new Date(context.now()).toISOString()) : null };
    },
  });

  const product = payTool({
    name: 'payments.products.get',
    title: 'Read a product',
    description: 'One product of the catalogue with its prices, variants, tags and custom fields; one in the trash only with trash=true.',
    input: z.object({ id: Id, trash: jsonParam(z.boolean()).optional() }),
    output: Product,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await productRow(db, place, input.id, { trashed: input.trash === true });
      if (!row) throw notFound();
      return productOut(db, place, row, context.visibility);
    },
  });

  const subscriptions = payTool({
    name: 'payments.subscriptions.list',
    title: 'List subscriptions',
    description:
      "Subscriptions, newest first, with their status and period end, the product and price each was sold at, its Payment account's provider, how it started (source: checkout, move or manual) and when; by status, Contact, provider, source, the day they started (from, to) or words in the product's name or the Contact's name or email; sort by status, productName, amount, currentPeriodEnd or createdAt. A Role limited to assigned Records shows only its Contacts' subscriptions.",
    input: ListInput.extend({
      status: SubscriptionStatus.optional(),
      contactId: Id.optional(),
      provider: z.string().trim().min(1).max(60).optional(),
      source: z.enum(['checkout', 'move', 'manual']).optional(),
    }),
    output: page('subscriptions', SubscriptionListed),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}, { status: 'active' }],
    async handler(input, context) {
      const place = placeOf(context);
      checkRange(input.from, input.to);
      const found = await rows<ListedSubscription>(
        dbOf(context),
        `SELECT s.*, a.provider AS l_provider, pr.product_id AS l_product_id, pd.name AS l_product_name, coalesce(s.unit_amount_micros, pr.amount_micros) AS l_amount_micros, pr.currency AS l_currency,
                pr.interval AS l_interval, pr.every AS l_every,
                EXISTS (SELECT 1 FROM payments.subscriptions o WHERE o.sub_account_id = s.sub_account_id AND o.account_id = s.account_id AND o.moved_to_id = s.id) AS l_moved
           FROM payments.subscriptions s
           LEFT JOIN payments.accounts a ON a.account_id = s.account_id AND a.id = s.payment_account_id
           LEFT JOIN payments.prices pr ON pr.sub_account_id = s.sub_account_id AND pr.account_id = s.account_id AND pr.id = s.price_id
           LEFT JOIN payments.products pd ON pd.sub_account_id = pr.sub_account_id AND pd.account_id = pr.account_id AND pd.id = pr.product_id
          WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL
            AND ($3::text IS NULL OR s.status = $3) AND ($4::uuid IS NULL OR s.contact_id = $4)
          ORDER BY s.created_at DESC, s.id DESC`,
        [place.subAccountId, place.accountId, input.status ?? null, input.contactId ?? null],
      );
      const visible = await seen(context, place, found.map((r) => r.contact_id));
      const words = await contactWords(context, place, found.map((r) => r.contact_id), input.query);
      const all = found
        .filter((r) => visible.has(r.contact_id))
        .map(subscriptionListed)
        .filter(
          (s) =>
            (input.provider === undefined || s.provider === input.provider) &&
            (input.source === undefined || s.source === input.source) &&
            inRange(s.createdAt, input.from, input.to) &&
            holdsWords(input.query, [s.productName, words(s.contactId)]),
        );
      const { rows: subscriptions, cursor } = pageOf(sorted(all, input.sort, SUBSCRIPTION_SORT), input, 'payments.subscriptions', (s) => s.createdAt);
      return { subscriptions, cursor };
    },
  });

  const coupons = payTool({
    name: 'payments.coupons.list',
    title: 'List coupons',
    description:
      'Coupons, newest first, with their code and name, what they take off, the products they apply to, their dates, limits and how many times they were used, and whether they are on; by code or name (any part, any case), where they stand now (status: expired once past their end; else scheduled while their start is still to come; else active when on, off when not; inactive is every one switched off, whatever its dates), or the day they were made (from, to); sort by code, name, redemptions, startsAt, endsAt or createdAt.',
    input: ListInput.extend({ status: z.enum([...COUPON_STATES, 'inactive']).optional() }),
    output: page('coupons', Coupon),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}, { query: 'SPRING' }],
    async handler(input, context) {
      const place = placeOf(context);
      checkRange(input.from, input.to);
      const found = await rows<CouponRow>(
        dbOf(context),
        `SELECT * FROM payments.coupons WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC`,
        [place.subAccountId, place.accountId],
      );
      const now = context.now();
      const all = found
        .filter((c) => input.status === undefined || (input.status === 'inactive' ? !c.active : couponState(c, now) === input.status))
        .map(couponOut)
        .filter((c) => inRange(c.createdAt, input.from, input.to) && holdsWords(input.query, [c.code, c.name]));
      const { rows: list, cursor } = pageOf(sorted(all, input.sort, COUPON_SORT), input, 'payments.coupons', (c) => c.createdAt);
      return { coupons: list, cursor };
    },
  });

  const links = payTool({
    name: 'payments.links.list',
    title: 'List payment links',
    description:
      'Payment links, newest first, with their name, page address, items, the Payment account they take payments on, whether they are on and when they were made; by name (any part, any case), whether they are on (active), or the day they were made (from, to); sort by name, active or createdAt.',
    input: ListInput.extend({ active: jsonParam(z.boolean()).optional() }),
    output: page('links', PaymentLink),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      checkRange(input.from, input.to);
      const found = await rows<LinkRow>(
        dbOf(context),
        'SELECT * FROM payments.links WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC',
        [place.subAccountId, place.accountId],
      );
      const addresses = await pageLinks(deps, place);
      const all = found
        .map((r) => linkOut(addresses, r))
        .filter((l) => (input.active === undefined || l.active === input.active) && inRange(l.createdAt, input.from, input.to) && holdsWords(input.query, [l.name]));
      const { rows: list, cursor } = pageOf(sorted(all, input.sort, LINK_SORT), input, 'payments.links', (l) => l.createdAt);
      return { links: list, cursor };
    },
  });

  const taxes = payTool({
    name: 'payments.taxes.list',
    title: 'List tax rates',
    description: 'Tax rates, in the order they were added, with their rate in basis points, the region of buyers they apply to and the products they cover. payments.settings.get answers them with the rest of the payment settings.',
    input: PageInput,
    output: page('taxRates', TaxRate),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const { rows: list, cursor } = pageOf(await taxRates(dbOf(context), place), input, 'payments.taxes', (r) => r.created_at, true);
      return { taxRates: list.map(taxRateOut), cursor };
    },
  });

  const shipping = payTool({
    name: 'payments.shipping.list',
    title: 'List shipping rates',
    description: 'Shipping rates, newest first, with the countries they ship to, how they charge (flat, by weight, by order total or pickup), the amount, the free-shipping threshold and whether they are on.',
    input: PageInput,
    output: page('shippingRates', ShippingRate),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const found = await rows<ShippingRow & Listed>(
        dbOf(context),
        'SELECT * FROM payments.shipping_rates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC',
        [place.subAccountId, place.accountId],
      );
      const { rows: list, cursor } = pageOf(found, input, 'payments.shipping', (r) => r.created_at);
      return { shippingRates: list.map(shippingOut), cursor };
    },
  });

  const giftCards = payTool({
    name: 'payments.gift-cards.list',
    title: 'List gift cards',
    description:
      "Gift cards, newest first, with the last 4 characters of their code (the code spends the card, so only payments.gift-cards.issue answers it, once), what they held and what is left, and the Contact they were issued to; by Contact. A Role limited to assigned Records shows no card issued to a Contact it does not see.",
    input: PageInput.extend({ contactId: Id.optional() }),
    output: page('giftCards', GiftCardListed),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const found = await rows<GiftCardRow & Listed>(
        dbOf(context),
        `SELECT * FROM payments.gift_cards WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR contact_id = $3)
         ORDER BY created_at DESC, id DESC`,
        [place.subAccountId, place.accountId, input.contactId ?? null],
      );
      const visible = await seen(context, place, found.map((r) => r.contact_id));
      const { rows: list, cursor } = pageOf(found.filter((r) => r.contact_id === null || visible.has(r.contact_id)), input, 'payments.gift-cards', (r) => r.created_at);
      return { giftCards: list.map(giftListed), cursor };
    },
  });

  const schedules = payTool({
    name: 'payments.invoices.schedules.list',
    title: 'List recurring invoice schedules',
    description:
      "Recurring invoice schedules, newest first, with their Contact, lines, how often they issue, the next dates, the invoices issued so far and whether a saved card pays them; by Contact. A Role limited to assigned Records shows only its Contacts' schedules.",
    input: PageInput.extend({ contactId: Id.optional() }),
    output: page('schedules', InvoiceSchedule.extend({ lastIssuedOn: LocalDate.nullable() })),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const found = await rows<ScheduleRow & Listed & { last_issued_on: Date | string | null; last_buyer: string | null }>(
        dbOf(context),
        `SELECT s.*, i.issued_on AS last_issued_on, i.contact_id AS last_buyer
           FROM payments.schedules s
           LEFT JOIN payments.invoices i ON i.id = s.issued_invoice_ids[cardinality(s.issued_invoice_ids)]
             AND i.sub_account_id = s.sub_account_id AND i.account_id = s.account_id AND i.deleted_at IS NULL AND i.kind <> 'payment-link'
          WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.deleted_at IS NULL AND ($3::uuid IS NULL OR s.contact_id = $3)
          ORDER BY s.created_at DESC, s.id DESC`,
        [place.subAccountId, place.accountId, input.contactId ?? null],
      );
      const visible = await seen(context, place, found.flatMap(r => [r.contact_id, r.last_buyer]));
      const { rows: list, cursor } = pageOf(found.filter((r) => visible.has(r.contact_id)), input, 'payments.invoices.schedules', (r) => r.created_at);
      return {
        schedules: list.map(row => ({
          ...scheduleOut(row),
          lastIssuedOn: row.last_issued_on !== null && row.last_buyer !== null && visible.has(row.last_buyer) ? day(row.last_issued_on) : null,
        })),
        cursor,
      };
    },
  });

  const settings = payTool({
    name: 'payments.settings.get',
    title: 'Read payment settings',
    description:
      "The payment settings as they stand: the Sub-account's currency (the one new prices, invoices and estimates are in, and a line given without one), whether prices include tax, automatic tax, the tax rates, invoice reminder days and the late fee, retries of failed renewals, the payment methods offered by default, guest checkout, and the invoice settings (invoicing: who the Sub-account invoices as, the sender, the title, terms, number prefix and due or expiry days new invoices and estimates start with, part payments and their minimum, the default late fee and tips, and receipts). payments.settings.update changes them; the currency is chosen when the Sub-account is made.",
    input: z.object({}),
    output: SettingsOut,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(_input, context) {
      return settingsOut(dbOf(context), placeOf(context));
    },
  });

  const moneyHeld = payTool({
    name: 'payments.money-held.get',
    title: 'Check for anything priced or paid',
    description:
      "Whether this Sub-account holds anything priced or paid in its currency yet: a price, invoice, estimate, order, payment, subscription, checkout or cart, payment link, coupon worth an amount, gift card, shipping rate or invoice schedule, those in the trash too, or a late fee or tips of an amount in its payment settings. Its currency can change only while it holds none (clients.update asks this as part of itself).",
    input: z.object({}),
    output: z.object({ held: z.boolean() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(_input, context) {
      const place = placeOf(context);
      const held = await one<{ held: boolean }>(
        dbOf(context),
        `SELECT ${MONEY_TABLES.map((table) => `EXISTS (SELECT 1 FROM payments.${table} WHERE sub_account_id = $1 AND account_id = $2${table === 'coupons' ? ' AND amount_off_micros IS NOT NULL' : ''})`).join(' OR ')} OR EXISTS (${SETTINGS_AMOUNTS}) AS held`,
        [place.subAccountId, place.accountId],
      );
      return { held: held?.held === true };
    },
  });

  return [invoices, estimates, products, product, subscriptions, coupons, links, taxes, shipping, giftCards, schedules, settings, moneyHeld];
}

const SETTINGS_AMOUNTS = `SELECT 1 FROM payments.settings s WHERE s.sub_account_id = $1 AND s.account_id = $2 AND (
  coalesce(s.late_fee_micros, 0) > 0
  OR s.invoicing #>> '{lateFee,kind}' = 'amount'
  OR jsonb_typeof(s.invoicing #> '{lateFee,maxMicros}') = 'number'
  OR s.invoicing #>> '{tips,kind}' = 'amount')`;

const MONEY_TABLES = ['prices', 'invoices', 'estimates', 'orders', 'payments', 'subscriptions', 'checkouts', 'carts', 'links', 'coupons', 'gift_cards', 'shipping_rates', 'schedules'] as const;
