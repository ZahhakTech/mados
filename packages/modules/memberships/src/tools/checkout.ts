// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, invalid, kept, notFound, one, placeOf, recordTool, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { endEntitlement, entitlementById, entitlementsOf, logEntitlement, type EntitlementRow, type OfferData } from '../access.ts';
import { PORTAL_TOKEN, portalBySlug } from '../portal.ts';
import { MEMBERSHIPS, MEMBER_DATA, findObject, getObject, logObject, updateObject, type ObjectRow } from '../store.ts';
import { Id } from './common.ts';
import { grantOffer } from './entitlements.ts';
import { isPaid, offerData, plansOf, type PlanData } from './offers.ts';

export const ORDER_PLACED = 'payments.order.placed';
export const ORDER_PAID = 'payments.order.paid';
export const REFUND_MADE = 'payments.refund.made';
export const DISPUTE = 'payments.dispute';
export const SUBSCRIPTION_ENDED = 'payments.subscription.ended';
export const SUBSCRIPTION_CANCELLED_UNPAID = 'payments.subscription.cancelled-unpaid';

interface PriceOut {
  id: string;
  amount: { amountMicros: number; currency: string };
  recurring: { interval: string; every: number } | null;
  active: boolean;
}

const samePrice = (p: PriceOut, plan: Partial<PlanData>) =>
  p.amount.amountMicros === plan.amount?.amountMicros &&
  p.amount.currency === plan.amount.currency &&
  (p.recurring === null) === (plan.recurring == null) &&
  (p.recurring === null || (p.recurring.interval === plan.recurring?.interval && p.recurring.every === plan.recurring.every));

export async function syncCatalogue(context: ToolContext, db: ClientBase, place: Place, offerId: string): Promise<void> {
  const offer = await getObject<Partial<OfferData>>(db, place, 'offer', offerId, { lock: true });
  const plans = await plansOf(db, place, [offer.id]);
  if (offer.status !== 'published' || !isPaid(plans)) return;
  const onSale = plans.filter((p) => p.status !== 'withdrawn');
  const d = offerData(offer) as OfferData & { productId?: string | null };
  const prices = onSale.map((p) => ({
    ...(typeof p.data.priceId === 'string' && p.data.priceId !== '' ? { id: p.data.priceId } : {}),
    amount: p.data.amount ?? { amountMicros: 0, currency: 'USD' },
    ...(p.data.recurring ? { recurring: p.data.recurring } : {}),
  }));
  const result =
    typeof d.productId === 'string'
      ? await context.tools.call('payments.products.update', { id: d.productId, name: offer.name, prices })
      : await context.tools.call('payments.products.create', { name: offer.name, description: d.description || undefined, prices: prices.map(({ amount, ...rest }) => ({ amount, ...('recurring' in rest ? { recurring: rest.recurring } : {}) })) });
  if (!result.ok) {
    if (result.error.code === 'unknown_tool') return;
    throw new ToolError(result.error);
  }
  const product = result.data as { id: string; prices: PriceOut[] };
  const free = product.prices.filter((p) => p.active);
  for (const plan of onSale) {
    const kept_ = typeof plan.data.priceId === 'string' ? free.find((p) => p.id === plan.data.priceId && samePrice(p, plan.data)) : undefined;
    const match = kept_ ?? free.find((p) => samePrice(p, plan.data));
    if (!match) continue;
    free.splice(free.indexOf(match), 1);
    if (plan.data.priceId === match.id) continue;
    const after = await updateObject(db, place, plan, context.now(), { data: { ...plan.data, priceId: match.id } });
    logObject(context, plan, after);
  }
  if (d.productId !== product.id) {
    const after = await updateObject(db, place, offer, context.now(), { data: { ...offer.data, productId: product.id } as Partial<OfferData> });
    logObject(context, offer, after);
  }
}

export async function withdrawFromCatalogue(context: ToolContext, offer: ObjectRow<Partial<OfferData>>, how: 'trash' | 'draft'): Promise<void> {
  const productId = (offer.data as { productId?: unknown }).productId;
  if (typeof productId !== 'string') return;
  const result =
    how === 'trash' ? await context.tools.call('payments.products.delete', { id: productId }) : await context.tools.call('payments.products.update', { id: productId, prices: [] });
  if (!result.ok && result.error.code !== 'unknown_tool' && result.error.code !== 'not_found') throw new ToolError(result.error);
}

export async function planOfPrice(db: ClientBase, place: Place, priceId: string): Promise<{ plan: ObjectRow<Partial<PlanData>>; offer: ObjectRow<Partial<OfferData>> } | null> {
  const plan = await one<{ id: string }>(db, "SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'plan' AND data->>'priceId' = $3 LIMIT 1", [
    place.subAccountId,
    place.accountId,
    priceId,
  ]);
  if (!plan) return null;
  const row = await findObject<Partial<PlanData>>(db, place, 'plan', plan.id, { trash: true });
  const offer = row?.parent_id ? await findObject<Partial<OfferData>>(db, place, 'offer', row.parent_id, { trash: true }) : null;
  return row && offer ? { plan: row, offer } : null;
}

interface OrderOut {
  id: string;
  contactId: string | null;
  status: 'unpaid' | 'paid' | 'partly-refunded' | 'refunded';
  lines: { priceId: string | null }[];
  paymentIds: string[];
  subscriptionId: string | null;
}

async function orderOf(context: ToolContext, id: string): Promise<OrderOut | null> {
  const read = await context.tools.call('payments.orders.list', { ids: [id] });
  if (!read.ok) return null;
  return ((read.data as { orders?: OrderOut[] }).orders ?? []).find((o) => o.id === id) ?? null;
}

interface PaymentOut {
  id: string;
  orderId: string | null;
  dispute: { stage: string; lost: boolean } | null;
}

async function paymentOf(context: ToolContext, id: string): Promise<PaymentOut | null> {
  const read = await context.tools.call('payments.payments.get', { id });
  return read.ok ? (read.data as PaymentOut) : null;
}

async function upsellOf(db: ClientBase, place: Place, offer: ObjectRow<Partial<OfferData>>): Promise<{ offerId: string; name: string; planId: string; priceId: string } | null> {
  const id = offerData(offer).upsellOfferId;
  if (id === null) return null;
  const upsell = await findObject<Partial<OfferData>>(db, place, 'offer', id);
  if (!upsell || upsell.status !== 'published') return null;
  const plan = (await plansOf(db, place, [upsell.id])).find((p) => p.status !== 'withdrawn' && typeof p.data.priceId === 'string' && p.data.priceId !== '');
  return plan === undefined || typeof plan.data.priceId !== 'string' ? null : { offerId: upsell.id, name: upsell.name, planId: plan.id, priceId: plan.data.priceId };
}

const BillingAddress = z.object({
  lines: z.array(z.string().max(200)).min(1).max(4),
  city: z.string().max(100),
  region: z.string().max(100).nullable().optional(),
  postalCode: z.string().max(20).nullable().optional(),
  country: z.string().regex(/^[A-Z]{2}$/, 'a two-letter country code, such as FR'),
});

export function checkoutTools(): AnyTool[] {
  const start = recordTool({
    name: 'memberships.checkout.start',
    title: "Start an Offer's checkout",
    description:
      "Starts the checkout of a published paid Offer on one of its plans (the first on sale unless planId names another), with the buyer's details, their billing address and a coupon code: Payments' hosted checkout on the Offer's Payment account (else the Sub-account's default), whose tax (worked out from the billing address) and total show before the buyer pays with payments.checkouts.complete (the card only in the provider's hosted fields). Nothing ships, so no shipping is asked. Once the payment succeeds the buyer becomes a Member holding the Offer, with the source 'purchase'; nothing is granted until then. When the Offer names an upsell on sale, the checkout offers it in one click once paid (payments.upsells.accept, with the same card), granted the same way.",
    input: z.object({
      portal: z.string().min(1).max(100).optional(),
      offerId: Id,
      planId: Id.optional(),
      customer: z
        .object({ email: z.string().max(320), firstName: z.string().max(100).optional(), lastName: z.string().max(100).optional(), phone: z.string().max(40).optional(), address: BillingAddress.optional() })
        .optional(),
      couponCode: z.string().max(100).optional(),
    }),
    output: z.object({
      checkoutId: Id,
      offerId: Id,
      planId: Id,
      upsell: z.object({ offerId: Id, name: z.string(), planId: Id, priceId: Id }).nullable(),
      checkout: z.record(z.string(), z.unknown()),
    }),
    tables: ['payments.checkouts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: [...PRINCIPALS, 'member', 'visitor'],
    visitor: { token: (input) => (input.portal === undefined ? null : { kind: PORTAL_TOKEN, value: input.portal }), mayCall: ['payments.checkouts.create'] },
    includes: ['payments.checkouts.create'],
    copy: MEMBER_DATA,
    examples: [{ offerId: EXAMPLE_ID, customer: { email: 'cy@example.com' } }, { portal: 'a5e7905efe404975a8dddcd4', offerId: EXAMPLE_ID, customer: { email: 'cy@example.com' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.portal !== undefined) {
        const portal = await portalBySlug(db, place, input.portal);
        if (!portal.settings.enabled || !portal.published) throw notFound();
      }
      const offer = await getObject<Partial<OfferData>>(db, place, 'offer', input.offerId);
      if (offer.status !== 'published') throw notFound();
      const plans = (await plansOf(db, place, [offer.id])).filter((p) => p.status !== 'withdrawn');
      if (!isPaid(plans)) throw invalid('offerId', `"${offer.name}" is free: it is granted, not bought.`);
      const plan = input.planId === undefined ? plans[0] : plans.find((p) => p.id === input.planId);
      if (!plan) throw notFound();
      if (typeof plan.data.priceId !== 'string') throw invalid('planId', 'This plan is not on sale yet; publish the Offer again to put it on sale.');
      const member = context.tenant.principal.kind === 'member' ? context.tenant.principal.id : null;
      let customer = input.customer;
      if (customer === undefined && member !== null) {
        const email = await one<{ email: string | null }>(db, 'SELECT email FROM contacts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, member]);
        if (email?.email) customer = { email: email.email };
      }
      if (customer === undefined) throw invalid('customer', 'Give the buyer’s email.');
      const { address, ...details } = customer;
      const paymentAccountId = offerData(offer).paymentAccountId;
      const upsell = await upsellOf(db, place, offer);
      const made = await context.tools.call('payments.checkouts.create', {
        items: [{ priceId: plan.data.priceId, quantity: 1 }],
        customer: { ...details, ...(address === undefined ? {} : { address: { lines: address.lines, city: address.city, region: address.region ?? null, postalCode: address.postalCode ?? null, country: address.country } }) },
        ...(input.couponCode === undefined ? {} : { couponCode: input.couponCode }),
        reference: { kind: 'memberships.offer', id: offer.id },
        shipping: false,
        ...(upsell === null ? {} : { upsell: [upsell.priceId] }),
        ...(paymentAccountId === null ? {} : { paymentAccountId }),
        ...(member === null ? {} : { contactId: member }),
      });
      if (!made.ok) {
        const own = new Set(['portal', 'offerId', 'planId', 'customer', 'couponCode']);
        const field = made.error.code === 'invalid_input' ? made.error.fields?.[0]?.path.split('.')[0] : undefined;
        if (field !== undefined && !own.has(field)) throw invalid('offerId', made.error.message);
        throw new ToolError(made.error);
      }
      const checkout = made.data as { id: string } & Record<string, unknown>;
      return { checkoutId: checkout.id, offerId: offer.id, planId: plan.id, upsell, checkout };
    },
  });

  const grantPaid = recordTool({
    name: 'memberships.purchases.grant',
    title: 'Grant what an order bought',
    description:
      "The platform's own job: once Payments places an order and it is paid (at once, or when a payment still processing is settled), each line that is an Offer's plan makes its buyer a Member (with their sign-in link) holding that Offer, with the source 'purchase', the order, its payments and its subscription; once however often the order is told. An unpaid order grants nothing.",
    input: EventJobInput,
    output: z.object({ orderId: Id.nullable(), granted: z.number().int(), skipped: z.string().nullable() }),
    tables: ['membership_entitlements', 'membership_members', 'membership_links'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    onEvents: [ORDER_PLACED, ORDER_PAID],
    platformCalls: ['payments.orders.list'],
    examples: [{ eventId: EXAMPLE_ID, type: ORDER_PLACED, recordKind: 'order', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { orderId: input.recordKind === 'order' ? input.recordId : null, granted: 0, skipped });
      if (input.recordKind !== 'order' || input.recordId === null) return nothing('The event names no order.');
      const order = await orderOf(context, input.recordId);
      if (!order) return nothing('The order is not found.');
      if (order.status !== 'paid') return nothing('The order is not paid.');
      if (order.contactId === null) return nothing('The order names no buyer.');
      let granted = 0;
      for (const line of order.lines) {
        if (line.priceId === null) continue;
        const found = await planOfPrice(db, place, line.priceId);
        if (!found || found.offer.deleted_at !== null || found.offer.status !== 'published') continue;
        const row = await grantOffer(context, db, place, found.offer, order.contactId, { source: 'purchase', sourceRef: `order:${order.id}`, planId: found.plan.id, makeMember: true });
        if (row === null) continue;
        await db.query("UPDATE membership_entitlements SET surfaces = surfaces || jsonb_build_object('paymentIds', $4::jsonb, 'subscriptionId', $5::text) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [
          place.subAccountId,
          place.accountId,
          row.id,
          JSON.stringify(order.paymentIds),
          order.subscriptionId,
        ]);
        granted += 1;
      }
      if (granted === 0) return nothing('Nothing on the order is an Offer not held already.');
      return { orderId: order.id, granted, skipped: null };
    },
  });

  const endPaid = recordTool({
    name: 'memberships.purchases.end',
    title: 'End what a refund or an ended subscription paid for',
    description:
      "The platform's own job: a full refund of a purchase's payment, a dispute of it lost, or the end of its subscription, ends the entitlement it paid for at once, on the web and in the member apps, as 'refunded' (the money went back) or 'cancelled'.",
    input: EventJobInput,
    output: z.object({ ended: z.number().int(), skipped: z.string().nullable() }),
    tables: ['membership_entitlements'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    onEvents: [REFUND_MADE, DISPUTE, SUBSCRIPTION_ENDED, SUBSCRIPTION_CANCELLED_UNPAID],
    platformCalls: ['payments.orders.list', 'payments.payments.get'],
    examples: [{ eventId: EXAMPLE_ID, type: REFUND_MADE, recordKind: 'refund', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { ended: 0, skipped });
      if (input.recordId === null) return nothing('The event names nothing.');
      let found: EntitlementRow[];
      let reason: 'refunded' | 'cancelled';
      if (input.type === REFUND_MADE || input.type === DISPUTE) {
        const payment = await paymentOf(context, input.recordId);
        if (!payment) return nothing('The payment is not found.');
        if (payment.orderId === null) return nothing('The payment paid for no order.');
        if (input.type === DISPUTE) {
          if (payment.dispute?.lost !== true) return nothing('The dispute is not lost.');
        } else if ((await orderOf(context, payment.orderId))?.status !== 'refunded') {
          return nothing('The order is not refunded in full.');
        }
        found = await entitlementsOf(db, place, { sourceRef: `order:${payment.orderId}`, unendedOnly: true });
        reason = 'refunded';
      } else {
        found = await entitlementsOf(db, place, { subscriptionId: input.recordId, unendedOnly: true });
        reason = 'cancelled';
      }
      let ended = 0;
      for (const e of found.filter((x) => x.source === 'purchase')) {
        const held = await entitlementById(db, place, e.id, true);
        if (!held || held.ended_at !== null) continue;
        logEntitlement(context, held, await endEntitlement(db, place, held.id, new Date(context.now()), reason));
        ended += 1;
      }
      if (ended === 0) return nothing('No open purchase is paid by it.');
      return { ended, skipped: null };
    },
  });

  return [start, grantPaid, endPaid];
}

