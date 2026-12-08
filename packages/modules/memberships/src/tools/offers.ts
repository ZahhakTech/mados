// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { ITEM_KINDS, Item, entitlementsOf, keepPaidUntil, logEntitlement, opensAt, type OfferData, type OfferItem } from '../access.ts';
import { isMember, memberRow } from '../members.ts';
import { CONFIG_COPY, MEMBERSHIPS, findObject, getObject, insertObject, listObjects, logObject, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { RUNNING, allOf, type SubscriptionIn } from './billing.ts';
import { syncCatalogue, withdrawFromCatalogue } from './checkout.ts';

export const CATALOGUE_SYNC = ['payments.products.create', 'payments.products.update'];
const SUBSCRIPTIONS_LIST = 'payments.subscriptions.list';
const RENEWALS_STOP = 'payments.subscriptions.cancel';
const OFFER_TRASH_CALLS = ['payments.products.delete', SUBSCRIPTIONS_LIST, RENEWALS_STOP];
import { Id, Instant, Money, Recurring, instantOf, nameOf, unique } from './common.ts';

export interface PlanData {
  amount: { amountMicros: number; currency: string };
  recurring: { interval: 'day' | 'week' | 'month' | 'year'; every: number } | null;
  trialDays: number;
  priceId?: string | null;
}

export const DEFAULT_OFFER: OfferData = {
  description: '',
  items: [],
  opensAt: null,
  closesAt: null,
  accessDays: null,
  hidden: false,
  paymentAccountId: null,
  upsellOfferId: null,
  physical: false,
  inAppProducts: { ios: null, android: null },
  mature: false,
};

export const offerData = (row: ObjectRow<Partial<OfferData>>): OfferData => ({ ...DEFAULT_OFFER, ...row.data, inAppProducts: { ...DEFAULT_OFFER.inAppProducts, ...(row.data.inAppProducts ?? {}) } });

export const PlanOut = z.object({
  id: Id,
  offerId: Id,
  name: z.string(),
  amount: Money,
  recurring: Recurring.nullable(),
  trialDays: z.number().int(),
  status: z.enum(['on-sale', 'withdrawn']),
});

export const OfferOut = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['draft', 'published']),
  items: z.array(Item),
  paid: z.boolean(),
  plans: z.array(PlanOut),
  opensAt: Instant.nullable(),
  closesAt: Instant.nullable(),
  accessDays: z.number().int().nullable(),
  hidden: z.boolean(),
  paymentAccountId: Id.nullable(),
  upsellOfferId: Id.nullable(),
  physical: z.boolean(),
  mature: z.boolean(),
  inAppProducts: z.object({ ios: z.string().nullable(), android: z.string().nullable() }),
  productId: Id.nullable(),
  version: z.number().int(),
});

export function planOut(row: ObjectRow<Partial<PlanData>>) {
  return {
    id: row.id,
    offerId: row.parent_id ?? '',
    name: row.name,
    amount: row.data.amount ?? { amountMicros: 0, currency: 'USD' },
    recurring: row.data.recurring ?? null,
    trialDays: row.data.trialDays ?? 0,
    status: row.status === 'withdrawn' ? ('withdrawn' as const) : ('on-sale' as const),
  };
}

export const isPaid = (plans: readonly ObjectRow<Partial<PlanData>>[]): boolean => plans.some((p) => p.status !== 'withdrawn' && (p.data.amount?.amountMicros ?? 0) > 0);

export async function plansOf(db: ClientBase, place: Place, offerIds: readonly string[]): Promise<ObjectRow<Partial<PlanData>>[]> {
  return offerIds.length ? listObjects<Partial<PlanData>>(db, place, 'plan', { parentIds: offerIds }) : [];
}

export async function offerOut(db: ClientBase, place: Place, row: ObjectRow<Partial<OfferData>>, plans?: readonly ObjectRow<Partial<PlanData>>[]) {
  const own = plans ?? (await plansOf(db, place, [row.id]));
  const d = offerData(row);
  return {
    id: row.id,
    name: row.name,
    description: d.description,
    status: row.status === 'published' ? ('published' as const) : ('draft' as const),
    items: d.items,
    paid: isPaid(own),
    plans: own.filter((p) => p.parent_id === row.id).map(planOut),
    opensAt: d.opensAt,
    closesAt: d.closesAt,
    accessDays: d.accessDays,
    hidden: d.hidden,
    paymentAccountId: d.paymentAccountId,
    upsellOfferId: d.upsellOfferId,
    physical: d.physical,
    mature: d.mature,
    inAppProducts: d.inAppProducts,
    productId: typeof (row.data as { productId?: unknown }).productId === 'string' ? ((row.data as { productId: string }).productId) : null,
    version: Number(row.version),
  };
}

async function offerHolders(db: ClientBase, place: Place, offerId: string, at: number): Promise<number> {
  const open = (await entitlementsOf(db, place, { offerId, unendedOnly: true })).filter((e) => opensAt(e, at));
  let holders = 0;
  for (const contactId of new Set(open.map((e) => e.contact_id))) if (isMember(await memberRow(db, place, contactId))) holders += 1;
  return holders;
}

async function endPaidPeriods(context: ToolContext, db: ClientBase, place: Place, offerId: string, at: number): Promise<{ kept: Set<string>; cancelled: number }> {
  const kept = new Set<string>();
  let cancelled = 0;
  const paying = (await entitlementsOf(db, place, { offerId, unendedOnly: true })).filter((e) => opensAt(e, at) && e.source === 'purchase' && typeof e.surfaces['subscriptionId'] === 'string');
  for (const e of paying) {
    const subscriptionId = e.surfaces['subscriptionId'] as string;
    const subscription = (await allOf<SubscriptionIn>(context, SUBSCRIPTIONS_LIST, 'subscriptions', e.contact_id)).find((x) => x.id === subscriptionId);
    if (!subscription || !RUNNING.has(subscription.status)) continue;
    const periodEnd = new Date(subscription.currentPeriodEnd);
    if (subscription.status !== 'past-due' && periodEnd.getTime() > at) {
      const until = e.ends_at !== null && e.ends_at.getTime() < periodEnd.getTime() ? e.ends_at : periodEnd;
      logEntitlement(context, e, await keepPaidUntil(db, place, e.id, until));
      kept.add(e.contact_id);
    }
    if (subscription.cancelAtPeriodEnd) continue;
    const stopped = await context.tools.call(RENEWALS_STOP, { id: subscription.id, at: 'period-end' });
    if (!stopped.ok) throw new ToolError(stopped.error);
    cancelled += 1;
  }
  return { kept, cancelled };
}

export async function checkItems(context: ToolContext, db: ClientBase, place: Place, items: readonly OfferItem[]): Promise<OfferItem[]> {
  const seen = new Map<string, OfferItem>();
  for (const item of items) seen.set(`${item.kind}:${item.id}`, item);
  const list = [...seen.values()];
  const own = list.filter((i) => i.kind !== 'file');
  if (own.length) {
    const found = await rows<{ id: string; kind: string }>(
      db,
      'SELECT id, kind FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND id = ANY ($3::uuid[])',
      [place.subAccountId, place.accountId, own.map((i) => i.id)],
    );
    for (const item of own) if (!found.some((f) => f.id === item.id && f.kind === item.kind)) throw notFound();
  }
  for (const item of list.filter((i) => i.kind === 'file')) {
    const file = await context.tools.call('media.files.get', { id: item.id });
    if (!file.ok) throw notFound();
  }
  return list;
}

export function checkDates(opensAt: string | null, closesAt: string | null): void {
  const opens = instantOf(opensAt, 'opensAt');
  const closes = instantOf(closesAt, 'closesAt');
  if (opens !== null && closes !== null && closes.getTime() <= opens.getTime()) {
    throw invalid('closesAt', `The Offer would close (${closes.toISOString()}) before it opens (${opens.toISOString()}); it must close after it opens.`);
  }
}

const PlanInput = z.object({ name: z.string().max(120).optional(), amount: Money, recurring: Recurring.nullable().optional(), trialDays: z.number().int().min(0).max(365).optional() });

export function planName(input: z.output<typeof PlanInput>): string {
  if (input.name !== undefined && input.name.trim() !== '') return input.name.trim();
  if (!input.recurring) return 'One payment';
  const every = input.recurring.every === 1 ? '' : `Every ${input.recurring.every} `;
  return every === '' ? { day: 'Daily', week: 'Weekly', month: 'Monthly', year: 'Yearly' }[input.recurring.interval] : `${every}${input.recurring.interval}s`;
}

export function offerTools(): AnyTool[] {
  const create = recordTool({
    name: 'memberships.offers.create',
    title: 'Create an Offer',
    description:
      "Creates an Offer, as a draft that nobody can buy or be granted until it is published: what it opens (courses, communities, channels, member pages, events and files, by id), its pricing plans (none for a free Offer), and when it opens and closes (a date, or a number of days after each Member's access begins).",
    input: z.object({
      name: z.string().max(200),
      description: z.string().max(5000).optional(),
      items: z.array(Item).max(200).optional(),
      plans: z.array(PlanInput).max(10).optional(),
      opensAt: Instant.nullable().optional(),
      closesAt: Instant.nullable().optional(),
      accessDays: z.number().int().min(1).max(36500).nullable().optional(),
      hidden: z.boolean().optional(),
      physical: z.boolean().optional(),
    }),
    output: OfferOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    examples: [{ name: 'Gold', plans: [{ amount: { amountMicros: 49_000_000, currency: 'USD' }, recurring: { interval: 'month', every: 1 } }] }, { name: 'Welcome' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      const name = nameOf(input.name);
      checkDates(input.opensAt ?? null, input.closesAt ?? null);
      const items = await checkItems(context, db, place, input.items ?? []);
      const data: OfferData = {
        ...DEFAULT_OFFER,
        description: input.description ?? '',
        items,
        opensAt: input.opensAt ?? null,
        closesAt: input.closesAt ?? null,
        accessDays: input.accessDays ?? null,
        hidden: input.hidden ?? false,
        physical: input.physical ?? false,
      };
      const offer = await insertObject(db, place, at, { kind: 'offer', name, status: 'draft', data });
      logObject(context, null, offer);
      const plans: ObjectRow<Partial<PlanData>>[] = [];
      for (const [i, p] of (input.plans ?? []).entries()) {
        const plan = await insertObject<PlanData>(db, place, at, {
          kind: 'plan',
          parentId: offer.id,
          position: i,
          status: 'on-sale',
          name: planName(p),
          data: { amount: p.amount, recurring: p.recurring ?? null, trialDays: p.trialDays ?? 0 },
        });
        logObject(context, null, plan);
        plans.push(plan);
      }
      return offerOut(db, place, offer, plans);
    },
  });

  const update = recordTool({
    name: 'memberships.offers.update',
    title: 'Change an Offer',
    description:
      "Changes an Offer: its name, description and items (the whole list, or items to add and remove), when it opens and closes, whether the catalogue hides it, the Payment account its checkout uses, its upsell, and its store products. A published Offer's new items open at once for everyone who holds it. Changing the Payment account is a payment setting, so an internal agent needs a person's approval.",
    input: z.object({
      id: Id,
      name: z.string().max(200).optional(),
      description: z.string().max(5000).optional(),
      items: z.array(Item).max(200).optional(),
      addItems: z.array(Item).max(200).optional(),
      removeItems: z.array(Item).max(200).optional(),
      opensAt: Instant.nullable().optional(),
      closesAt: Instant.nullable().optional(),
      accessDays: z.number().int().min(1).max(36500).nullable().optional(),
      hidden: z.boolean().optional(),
      physical: z.boolean().optional(),
      mature: z.boolean().optional(),
      paymentAccountId: Id.nullable().optional(),
      upsellOfferId: Id.nullable().optional(),
      inAppProducts: z.object({ ios: z.string().max(200).nullable().optional(), android: z.string().max(200).nullable().optional() }).optional(),
    }),
    output: OfferOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    sensitive: { kind: 'keys-permissions-payments', appliesTo: (input) => input.paymentAccountId !== undefined },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, hidden: true }, { id: EXAMPLE_ID, addItems: [{ kind: 'course', id: EXAMPLE_ID }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<OfferData>>(db, place, 'offer', input.id, { lock: true });
      const was = offerData(before);
      let items = input.items ?? was.items;
      if (input.addItems) items = [...items, ...input.addItems];
      if (input.removeItems) items = items.filter((i) => !input.removeItems?.some((r) => r.kind === i.kind && r.id === i.id));
      const changedItems = !sameValue(items, was.items);
      const fresh = items.filter((i) => !was.items.some((w) => w.kind === i.kind && w.id === i.id));
      if (fresh.length) await checkItems(context, db, place, fresh);
      if (changedItems) items = unique(items.map((i) => `${i.kind}:${i.id}`)).map((key) => items.find((i) => `${i.kind}:${i.id}` === key) as OfferItem);
      const next: OfferData = {
        ...was,
        description: input.description ?? was.description,
        items,
        opensAt: input.opensAt === undefined ? was.opensAt : input.opensAt,
        closesAt: input.closesAt === undefined ? was.closesAt : input.closesAt,
        accessDays: input.accessDays === undefined ? was.accessDays : input.accessDays,
        hidden: input.hidden ?? was.hidden,
        physical: input.physical ?? was.physical,
        mature: input.mature ?? was.mature,
        paymentAccountId: input.paymentAccountId === undefined ? was.paymentAccountId : input.paymentAccountId,
        upsellOfferId: input.upsellOfferId === undefined ? was.upsellOfferId : input.upsellOfferId,
        inAppProducts: {
          ios: input.inAppProducts?.ios === undefined ? was.inAppProducts.ios : input.inAppProducts.ios,
          android: input.inAppProducts?.android === undefined ? was.inAppProducts.android : input.inAppProducts.android,
        },
      };
      checkDates(next.opensAt, next.closesAt);
      if (next.upsellOfferId !== null && next.upsellOfferId !== was.upsellOfferId) {
        if (next.upsellOfferId === before.id) throw invalid('upsellOfferId', 'An Offer cannot be its own upsell.');
        await getObject(db, place, 'offer', next.upsellOfferId);
      }
      if (next.paymentAccountId !== null && next.paymentAccountId !== was.paymentAccountId) {
        const accounts = await context.tools.call('payments.accounts.list', {});
        const listed = accounts.ok ? ((accounts.data as { accounts?: { id: string }[] }).accounts ?? []) : [];
        if (!listed.some((a) => a.id === next.paymentAccountId)) throw notFound();
      }
      const patch: ObjectPatch<Partial<OfferData>> = { data: next };
      if (input.name !== undefined) patch.name = nameOf(input.name);
      if (patchHolds(before, patch)) return kept(context, await offerOut(db, place, before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      return offerOut(db, place, after);
    },
  });

  const publish = recordTool({
    name: 'memberships.offers.publish',
    title: 'Publish an Offer',
    description:
      "Publishes a draft Offer, so it can be bought and granted (it needs at least one item, and a paid one a plan on sale), or takes it back to draft (published: false): nobody new can buy or be granted it, its prices in Payments' catalogue stop selling until it is published again, and those who hold it keep it.",
    input: z.object({ id: Id, published: z.boolean().optional() }),
    output: OfferOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    includes: CATALOGUE_SYNC,
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, published: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<OfferData>>(db, place, 'offer', input.id, { lock: true });
      const status = input.published === false ? 'draft' : 'published';
      if (before.status === status) return kept(context, await offerOut(db, place, before));
      if (status === 'published' && offerData(before).items.length === 0) {
        throw invalid('id', `"${before.name}" opens nothing yet: an Offer needs at least one item (a course, community, channel, member page, event or file) before it is published.`);
      }
      const after = await updateObject(db, place, before, context.now(), { status });
      logObject(context, before, after);
      if (status === 'published') await syncCatalogue(context, db, place, after.id);
      else await withdrawFromCatalogue(context, after, 'draft');
      return offerOut(db, place, (await findObject<Partial<OfferData>>(db, place, 'offer', after.id)) ?? after);
    },
  });

  const remove = recordTool({
    name: 'memberships.offers.delete',
    title: 'Delete an Offer',
    description:
      "Sends an Offer to the trash: it is no longer listed, sold or granted (a workflow's grant step skips it, saying why), and its product in Payments' catalogue goes to the trash with it, so nothing sells it. A Member paying for it by a subscription keeps what it opens until the end of the period they paid, and that subscription is cancelled at that period's end, so it renews no more; everyone else who holds it loses what it opened at once, since access always reads the Offer as it is now. Their entitlements stay, so undo puts the Offer back, its product on sale and their access with it, and turns the cancelled subscriptions' renewals back on; once one of those periods has ended, undo refuses, saying so, and they are started again in Payments. The answer says how many Members held it and how many subscriptions it cancels, as a warning; nothing blocks the delete.",
    input: z.object({ id: Id }),
    output: z.object({
      id: Id,
      deletedAt: Instant,
      holders: z.number().int(),
      keptUntilPaid: z.number().int(),
      subscriptionsCancelled: z.number().int(),
      warning: z.string().nullable(),
    }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'delete' },
    includes: OFFER_TRASH_CALLS,
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      const before = await getObject<Partial<OfferData>>(db, place, 'offer', input.id, { lock: true });
      const holders = await offerHolders(db, place, before.id, at);
      const paid = await endPaidPeriods(context, db, place, before.id, at);
      const after = await updateObject(db, place, before, at, { deletedAt: new Date(at) });
      logObject(context, before, after);
      await withdrawFromCatalogue(context, after, 'trash');
      return {
        id: after.id,
        deletedAt: new Date(at).toISOString(),
        holders,
        keptUntilPaid: paid.kept.size,
        subscriptionsCancelled: paid.cancelled,
        warning: deleteWarning(before.name, holders, paid.kept.size, paid.cancelled),
      };
    },
  });

  const get = recordTool({
    name: 'memberships.offers.get',
    title: 'Read an Offer',
    description: 'An Offer with its items, plans, dates and settings.',
    input: z.object({ id: Id }),
    output: OfferOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return offerOut(db, place, await getObject<Partial<OfferData>>(db, place, 'offer', input.id));
    },
  });

  const list = recordTool({
    name: 'memberships.offers.list',
    title: 'List Offers',
    description: "The Sub-account's Offers, drafts and published, with their items and plans.",
    input: z.object({ status: z.enum(['draft', 'published']).optional() }),
    output: z.object({ offers: z.array(OfferOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}, { status: 'published' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const offers = await listObjects<Partial<OfferData>>(db, place, 'offer', input.status === undefined ? {} : { status: input.status });
      const plans = await plansOf(db, place, offers.map((o) => o.id));
      return { offers: await Promise.all(offers.map((o) => offerOut(db, place, o, plans))) };
    },
  });

  const planCreate = recordTool({
    name: 'memberships.offers.plans.create',
    title: "Add a pricing plan to an Offer",
    description: 'Adds a pricing plan to an Offer (a price, monthly, yearly or one payment, and an optional free trial). Every plan opens the same items through the same entitlement.',
    input: z.object({ offerId: Id, name: z.string().max(120).optional(), amount: Money, recurring: Recurring.nullable().optional(), trialDays: z.number().int().min(0).max(365).optional() }),
    output: PlanOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    includes: CATALOGUE_SYNC,
    copy: CONFIG_COPY,
    examples: [{ offerId: EXAMPLE_ID, amount: { amountMicros: 490_000_000, currency: 'USD' }, recurring: { interval: 'year', every: 1 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const offer = await getObject(db, place, 'offer', input.offerId, { lock: true });
      const siblings = await plansOf(db, place, [offer.id]);
      const plan = await insertObject<PlanData>(db, place, context.now(), {
        kind: 'plan',
        parentId: offer.id,
        position: siblings.length,
        status: 'on-sale',
        name: planName(input),
        data: { amount: input.amount, recurring: input.recurring ?? null, trialDays: input.trialDays ?? 0 },
      });
      logObject(context, null, plan);
      await syncCatalogue(context, db, place, offer.id);
      return planOut((await findObject<Partial<PlanData>>(db, place, 'plan', plan.id)) ?? plan);
    },
  });

  const planUpdate = recordTool({
    name: 'memberships.offers.plans.update',
    title: 'Change a pricing plan',
    description: "Changes a plan's name, price or free trial, or puts a withdrawn plan back on sale. A new price applies to new purchases only: Members already paying keep their price.",
    input: z.object({ id: Id, name: z.string().max(120).optional(), amount: Money.optional(), trialDays: z.number().int().min(0).max(365).optional(), onSale: z.boolean().optional() }),
    output: PlanOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    includes: CATALOGUE_SYNC,
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, amount: { amountMicros: 59_000_000, currency: 'USD' } }, { id: EXAMPLE_ID, trialDays: 7 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<PlanData>>(db, place, 'plan', input.id, { lock: true });
      const data: Partial<PlanData> = { ...before.data };
      if (input.amount !== undefined) data.amount = input.amount;
      if (input.trialDays !== undefined) data.trialDays = input.trialDays;
      const patch: ObjectPatch<Partial<PlanData>> = { data };
      if (input.name !== undefined) patch.name = nameOf(input.name);
      if (input.onSale === true) patch.status = 'on-sale';
      if (input.onSale === false) {
        await mayWithdraw(db, place, before);
        patch.status = 'withdrawn';
      }
      if (patchHolds(before, patch)) return kept(context, planOut(before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      if (after.parent_id !== null) await syncCatalogue(context, db, place, after.parent_id);
      return planOut((await findObject<Partial<PlanData>>(db, place, 'plan', after.id)) ?? after);
    },
  });

  const planWithdraw = recordTool({
    name: 'memberships.offers.plans.withdraw',
    title: 'Withdraw or delete a pricing plan',
    description:
      'Withdraws a plan from sale: nobody new buys it, and Members paying on it keep it. With delete: true it is deleted instead, which is refused while Members still pay on it (withdraw it instead). A published paid Offer keeps at least one plan on sale.',
    input: z.object({ id: Id, delete: z.boolean().optional() }),
    output: PlanOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    includes: CATALOGUE_SYNC,
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, delete: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<PlanData>>(db, place, 'plan', input.id, { lock: true });
      if (input.delete === true) {
        const paying = await rows<{ n: string }>(
          db,
          "SELECT count(*)::text AS n FROM membership_entitlements WHERE sub_account_id = $1 AND account_id = $2 AND plan_id = $3 AND ended_at IS NULL AND source = 'purchase'",
          [place.subAccountId, place.accountId, before.id],
        );
        const n = Number(paying[0]?.n ?? 0);
        if (n > 0) throw invalid('id', `${n} ${n === 1 ? 'Member still pays' : 'Members still pay'} on "${before.name}", so it cannot be deleted. Withdraw it from sale instead: they keep it, and nobody new can buy it.`);
        await mayWithdraw(db, place, before);
        const after = await updateObject(db, place, before, context.now(), { deletedAt: new Date(context.now()) });
        logObject(context, before, after);
        if (after.parent_id !== null) await syncCatalogue(context, db, place, after.parent_id);
        return planOut(after);
      }
      if (before.status === 'withdrawn') return kept(context, planOut(before));
      await mayWithdraw(db, place, before);
      const after = await updateObject(db, place, before, context.now(), { status: 'withdrawn' });
      logObject(context, before, after);
      if (after.parent_id !== null) await syncCatalogue(context, db, place, after.parent_id);
      return planOut(after);
    },
  });

  const moneyHeld = recordTool({
    name: 'memberships.money-held.get',
    title: 'Check Offers for prices',
    description:
      "Whether any of this Sub-account's Offers has a plan with a price in its currency, withdrawn and trashed ones too. Its currency can change only while none has (clients.update asks this as part of itself).",
    input: z.object({}),
    output: z.object({ held: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const held = await rows<{ held: boolean }>(
        dbOf(context),
        "SELECT EXISTS (SELECT 1 FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'plan' AND (data #>> '{amount,amountMicros}')::numeric > 0) AS held",
        [place.subAccountId, place.accountId],
      );
      return { held: held[0]?.held === true };
    },
  });

  return [create, update, publish, remove, get, list, planCreate, planUpdate, planWithdraw, moneyHeld];
}

function deleteWarning(name: string, holders: number, keptUntilPaid: number, cancelled: number): string | null {
  if (holders === 0 && cancelled === 0) return null;
  const members = (n: number) => `${n} ${n === 1 ? 'Member' : 'Members'}`;
  const lost = holders - keptUntilPaid;
  const parts = [`${members(holders)} ${holders === 1 ? 'holds' : 'hold'} "${name}"`];
  if (lost > 0) parts.push(`${members(lost)} lost what it opens`);
  if (keptUntilPaid > 0) parts.push(`${members(keptUntilPaid)} keep${keptUntilPaid === 1 ? 's' : ''} it until the period their subscription paid ends`);
  if (cancelled > 0) parts.push(`${cancelled} ${cancelled === 1 ? 'subscription is' : 'subscriptions are'} cancelled at the end of ${cancelled === 1 ? 'its' : 'their'} period, so nothing renews`);
  return `${parts.join('; ')}.${cancelled === 0 ? ' Undo gives it back.' : ''}`;
}

async function mayWithdraw(db: ClientBase, place: Place, plan: ObjectRow<Partial<PlanData>>): Promise<void> {
  if (plan.parent_id === null || plan.status === 'withdrawn') return;
  const offer = await getObject(db, place, 'offer', plan.parent_id);
  if (offer.status !== 'published') return;
  const plans = await plansOf(db, place, [offer.id]);
  if (!isPaid(plans)) return;
  const others = plans.filter((p) => p.id !== plan.id && p.status !== 'withdrawn');
  if (others.length === 0) throw invalid('id', `"${offer.name}" is published and paid: a paid Offer needs at least one plan on sale. Add another plan first, or take the Offer back to draft.`);
}

export { ITEM_KINDS };
