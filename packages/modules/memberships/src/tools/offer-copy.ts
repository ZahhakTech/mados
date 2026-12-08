// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, invalid, kept, placeOf, recordTool, type Place } from '@mados/record-core';
import { type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { OfferData, OfferItem } from '../access.ts';
import { CONFIG_COPY, MEMBERSHIPS, findObject, getObject, insertObject, logObject, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { syncCatalogue, withdrawFromCatalogue } from './checkout.ts';
import { Id, Instant, Money, Recurring, nameOf } from './common.ts';
import { CATALOGUE_SYNC, DEFAULT_OFFER, OfferOut, checkDates, checkItems, isPaid, offerData, offerOut, planName, plansOf, type PlanData } from './offers.ts';

const Key = z.string().min(1).max(100);

const PlanDefinition = z.object({
  key: Key.optional(),
  name: z.string().max(120),
  amount: Money,
  recurring: Recurring.nullable().default(null),
  trialDays: z.number().int().min(0).max(365).default(0),
});

export const OfferDefinition = z.object({
  name: z.string().max(200),
  description: z.string().max(5000).default(''),
  items: z.array(z.object({ kind: z.literal('course'), id: Id })).max(200).default([]),
  plans: z.array(PlanDefinition).max(10).default([]),
  opensAt: Instant.nullable().default(null),
  closesAt: Instant.nullable().default(null),
  accessDays: z.number().int().min(1).max(36500).nullable().default(null),
  hidden: z.boolean().default(false),
  physical: z.boolean().default(false),
  mature: z.boolean().default(false),
  upsellOfferId: Id.nullable().default(null),
});
type Definition = z.output<typeof OfferDefinition>;

const NotCopied = z.object({ kind: z.string(), id: Id, why: z.string() });
type Skipped = z.output<typeof NotCopied>;

interface CopyState {
  copyParts?: Record<string, string>;
}

const NOT_CARRIED = 'Only courses copy with an Offer; add it to the copy where it lands.';
const ACCOUNTS_LIST = 'payments.accounts.list';

async function exportOffer(db: ClientBase, place: Place, id: string): Promise<{ definition: Definition; notCopied: Skipped[] }> {
  const offer = await getObject<Partial<OfferData>>(db, place, 'offer', id);
  const d = offerData(offer);
  const notCopied: Skipped[] = [];
  const items: Definition['items'] = [];
  for (const item of d.items) {
    if (item.kind === 'course') items.push({ kind: 'course', id: item.id });
    else notCopied.push({ kind: item.kind, id: item.id, why: NOT_CARRIED });
  }
  const plans = (await plansOf(db, place, [offer.id]))
    .filter((p) => p.status !== 'withdrawn')
    .map((p) => ({ key: p.id, name: p.name, amount: p.data.amount ?? { amountMicros: 0, currency: 'USD' }, recurring: p.data.recurring ?? null, trialDays: p.data.trialDays ?? 0 }));
  return {
    definition: {
      name: offer.name,
      description: d.description,
      items,
      plans,
      opensAt: d.opensAt,
      closesAt: d.closesAt,
      accessDays: d.accessDays,
      hidden: d.hidden,
      physical: d.physical,
      mature: d.mature,
      upsellOfferId: d.upsellOfferId,
    },
    notCopied,
  };
}

async function paymentWarnings(context: ToolContext, name: string, paid: boolean): Promise<string[]> {
  if (!paid) return [];
  const accounts = await context.tools.call(ACCOUNTS_LIST, {});
  if (!accounts.ok) return accounts.error.code === 'unknown_tool' ? [] : [`"${name}" has paid plans; whether a Payment account here takes them could not be read (${accounts.error.message}).`];
  const listed = (accounts.data as { accounts?: { status?: string }[] }).accounts ?? [];
  if (listed.some((a) => a.status === 'ready')) return [];
  return [`"${name}" has paid plans, but no Payment account here is ready to take them: connect one in Payments before it is published.`];
}

async function copyOffer(context: ToolContext, definition: Definition, options: { name?: string | undefined; into?: string | undefined; items?: readonly OfferItem[] | undefined }) {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const at = context.now();
  let changed = false;
  const log = (before: ObjectRow<unknown> | null, after: ObjectRow<unknown>) => {
    logObject(context, before, after);
    changed = true;
  };
  const name = nameOf(options.name ?? definition.name, options.name === undefined ? 'definition.name' : 'name');
  checkDates(definition.opensAt, definition.closesAt);
  const items = await checkItems(context, db, place, options.items ?? definition.items);
  let upsellOfferId = definition.upsellOfferId;
  if (upsellOfferId !== null && (upsellOfferId === options.into || !(await findObject(db, place, 'offer', upsellOfferId)))) upsellOfferId = null;
  const fields = {
    description: definition.description,
    items,
    opensAt: definition.opensAt,
    closesAt: definition.closesAt,
    accessDays: definition.accessDays,
    hidden: definition.hidden,
    physical: definition.physical,
    mature: definition.mature,
    upsellOfferId,
  };

  let offer: ObjectRow<Partial<OfferData> & CopyState>;
  let was: Record<string, string> = {};
  if (options.into === undefined) {
    offer = await insertObject<Partial<OfferData> & CopyState>(db, place, at, { kind: 'offer', name, status: 'draft', data: { ...DEFAULT_OFFER, ...fields } });
  } else {
    offer = await getObject<Partial<OfferData> & CopyState>(db, place, 'offer', options.into, { lock: true });
    was = offer.data.copyParts ?? {};
  }

  const existing = await plansOf(db, place, [offer.id]);
  const parts: Record<string, string> = {};
  const keptPlans = new Set<string>();
  for (const [i, p] of definition.plans.entries()) {
    const key = p.key ?? `plan-${i}`;
    const planData = { amount: p.amount, recurring: p.recurring, trialDays: p.trialDays };
    const label = planName({ name: p.name, amount: p.amount, recurring: p.recurring });
    const earlier = existing.find((e) => e.id === was[key]);
    if (earlier === undefined) {
      const plan = await insertObject<PlanData>(db, place, at, { kind: 'plan', parentId: offer.id, position: i, status: 'on-sale', name: label, data: planData });
      log(null, plan);
      parts[key] = plan.id;
      keptPlans.add(plan.id);
      continue;
    }
    const patch: ObjectPatch<Partial<PlanData>> = { name: label, position: i, status: 'on-sale', data: { ...earlier.data, ...planData } };
    if (!patchHolds(earlier, patch)) log(earlier, await updateObject(db, place, earlier, at, patch));
    parts[key] = earlier.id;
    keptPlans.add(earlier.id);
  }
  for (const plan of existing) {
    if (keptPlans.has(plan.id) || plan.status === 'withdrawn') continue;
    log(plan, await updateObject(db, place, plan, at, { status: 'withdrawn' }));
  }

  const data: Partial<OfferData> & CopyState = { ...offer.data, ...fields, copyParts: parts };
  const patch: ObjectPatch<Partial<OfferData> & CopyState> = { name, data };
  if (!patchHolds(offer, patch)) {
    const after = await updateObject(db, place, offer, at, patch);
    log(options.into === undefined ? null : offer, after);
    offer = after;
  } else if (options.into === undefined) log(null, offer);

  if (offer.status === 'published' && changed) {
    if (isPaid(await plansOf(db, place, [offer.id]))) await syncCatalogue(context, db, place, offer.id);
    else await withdrawFromCatalogue(context, offer, 'draft');
  }
  const now = (await findObject<Partial<OfferData>>(db, place, 'offer', offer.id)) ?? offer;
  const plans = await plansOf(db, place, [offer.id]);
  return { out: await offerOut(db, place, now, plans), parts, changed, paid: isPaid(plans) };
}

export function offerCopyTools(): AnyTool[] {
  const exportTool = recordTool({
    name: 'memberships.offers.export',
    title: 'Export an Offer',
    description:
      "An Offer as Snapshots carry it: its name, description, dates and settings, its pricing plans on sale (prices in their own currency, recurring or one payment, trial days), the courses it opens and its upsell, by their ids here. Groups, channels, member pages, events and files it opens are not carried and notCopied lists them. Never its Members, entitlements, purchases, Payment account, store products or catalogue product. memberships.offers.copy makes an Offer from it.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, definition: OfferDefinition, notCopied: z.array(NotCopied) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => ({ id: input.id, ...(await exportOffer(dbOf(context), placeOf(context.tenant), input.id)) }),
  });

  const copy = recordTool({
    name: 'memberships.offers.copy',
    title: 'Copy an Offer',
    description:
      "Makes an Offer here as a draft nobody can buy or be granted until it is published: a copy of one of this Sub-account's Offers (id), with everything it opens, or from a definition memberships.offers.export answered (a Snapshot's), whose items name courses here, with its plans, dates and settings. Its checkout uses this Sub-account's Payment account, and its product in Payments' catalogue is made when it is published; warnings says when a paid Offer has no Payment account ready here. With into, the definition replaces that Offer's words, dates, items and plans instead (a Snapshot applied again): plans it copied before change in place (a new price reaches new buyers only), the others are withdrawn from sale so Members paying on them keep them, and the Offer keeps its status, Payment account and store products; a published one's prices in Payments follow at once. That needs edit in Memberships, as memberships.offers.update does. Undo takes the copy away.",
    input: z.object({ id: Id.optional(), definition: OfferDefinition.optional(), name: z.string().max(200).optional(), into: Id.optional() }),
    output: OfferOut.extend({ parts: z.record(z.string(), Id), warnings: z.array(z.string()) }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    needs: [{ action: 'edit', for: 'changing an Offer (into)', when: (input) => input.into !== undefined }],
    includes: [...CATALOGUE_SYNC, ACCOUNTS_LIST, 'media.files.get'],
    copy: CONFIG_COPY,
    examples: [
      { id: EXAMPLE_ID },
      { definition: { name: 'Gold', items: [{ kind: 'course', id: EXAMPLE_ID }], plans: [{ name: 'Monthly', amount: { amountMicros: 49_000_000, currency: 'USD' }, recurring: { interval: 'month', every: 1 } }] } },
    ],
    handler: async (input, context) => {
      if ((input.id === undefined) === (input.definition === undefined)) throw invalid(input.id === undefined ? 'definition' : 'id', 'Name the Offer to copy (id) or give its definition, not both.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let definition = input.definition;
      let items: readonly OfferItem[] | undefined;
      if (definition === undefined) {
        const source = await getObject<Partial<OfferData>>(db, place, 'offer', input.id ?? '');
        definition = (await exportOffer(db, place, source.id)).definition;
        items = offerData(source).items;
      }
      const made = await copyOffer(context, definition, { name: input.name ?? (input.id === undefined ? undefined : `${definition.name} (copy)`), into: input.into, items });
      const out = { ...made.out, parts: made.parts, warnings: await paymentWarnings(context, made.out.name, made.paid) };
      return made.changed ? out : kept(context, out);
    },
  });

  return [exportTool, copy];
}
