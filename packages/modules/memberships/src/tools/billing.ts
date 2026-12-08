// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, forbidden, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere } from '../access.ts';
import { MEMBERSHIPS, MEMBER_DATA, findObject } from '../store.ts';
import { planOfPrice } from './checkout.ts';
import type { PlanData } from './offers.ts';
import { Id, Instant, MEMBER, Money } from './common.ts';
import { businessName, memberPart } from './portal.ts';

interface InvoiceIn {
  id: string;
  number: string;
  status: string;
  currency: string;
  total: { amountMicros: number; currency: string };
  amountDue: { amountMicros: number; currency: string };
  issuedOn: string;
  dueOn: string;
  payUrl: string;
}
interface EstimateIn {
  id: string;
  number: string;
  status: string;
  total: { amountMicros: number; currency: string };
  expiresOn: string;
  recipients: { contactId: string; url: string | null }[];
}
export interface SubscriptionIn {
  id: string;
  contactId: string;
  priceId: string;
  status: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  scheduledChange?: { priceId: string; at: string } | null;
}

const PAYABLE = new Set(['sent', 'partly-paid', 'overdue']);
export const RUNNING = new Set(['active', 'past-due', 'paused']);
const PAGES = 5;

export async function allOf<T>(context: ToolContext, tool: string, key: string, contactId: string): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page += 1) {
    const read = await context.tools.call(tool, { contactId, limit: 200, ...(cursor === undefined ? {} : { cursor }) });
    if (!read.ok) throw new ToolError(read.error);
    const data = read.data as Record<string, unknown> & { cursor: string | null };
    for (const item of ((data[key] ?? []) as T[])) out.push(item);
    if (data.cursor === null) break;
    cursor = data.cursor;
  }
  return out;
}

function tokenOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const last = new URL(url).pathname.split('/').filter((p) => p !== '').pop();
    return last === undefined ? null : decodeURIComponent(last);
  } catch {
    return null;
  }
}

async function offerNames(db: ClientBase, place: Place, priceIds: readonly string[]): Promise<Map<string, string>> {
  if (priceIds.length === 0) return new Map();
  const found = await rows<{ price_id: string; offer: string; plan: string }>(
    db,
    `SELECT p.data->>'priceId' AS price_id, o.name AS offer, p.name AS plan FROM membership_objects p
       JOIN membership_objects o ON o.sub_account_id = p.sub_account_id AND o.account_id = p.account_id AND o.id = p.parent_id AND o.kind = 'offer'
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.kind = 'plan' AND p.data->>'priceId' = ANY($3::text[])`,
    [place.subAccountId, place.accountId, [...new Set(priceIds)]],
  );
  return new Map(found.map((r) => [r.price_id, r.plan === '' || r.plan === r.offer ? r.offer : `${r.offer}: ${r.plan}`]));
}

const PortalInvoice = z.object({
  id: Id,
  number: z.string(),
  status: z.string(),
  total: Money,
  amountDue: Money,
  dueAt: Instant.nullable(),
  dueOn: z.string(),
  issuedOn: z.string(),
  payUrl: z.string().nullable(),
});
const PortalEstimate = z.object({ id: Id, number: z.string(), status: z.string(), total: Money, expiresOn: z.string() });
const PortalSubscription = z.object({
  id: Id,
  name: z.string(),
  status: z.string(),
  currentPeriodEnd: Instant.nullable(),
  cancelAtPeriodEnd: z.boolean(),
  mayCancel: z.boolean(),
  offerId: Id.nullable(),
  planId: Id.nullable(),
  switching: z.object({ planId: Id.nullable(), name: z.string(), at: Instant }).nullable(),
});

export function billingTools(): AnyTool[] {
  const list = recordTool({
    name: 'memberships.portal.invoices.list',
    title: 'List my invoices, estimates and subscriptions',
    description:
      "A signed-in Member's own invoices (sent ones, with Payments' page to pay each while something is due), estimates and subscriptions (with whether they may cancel each), newest first. With invoiceId, just that invoice, which is not found unless it is the Member's own. Not found while the portal's invoices part is off.",
    input: z.object({ invoiceId: Id.optional() }),
    output: z.object({ invoices: z.array(PortalInvoice), estimates: z.array(PortalEstimate), subscriptions: z.array(PortalSubscription) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['payments.invoices.list', 'payments.estimates.list', 'payments.subscriptions.list'],
    examples: [{}, { invoiceId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'invoices');
      const invoices = (await allOf<InvoiceIn>(context, 'payments.invoices.list', 'invoices', contactId))
        .filter((i) => i.status !== 'draft')
        .filter((i) => input.invoiceId === undefined || i.id === input.invoiceId)
        .map((i) => ({
          id: i.id,
          number: i.number,
          status: i.status,
          total: i.total,
          amountDue: i.amountDue,
          dueAt: /^\d{4}-\d{2}-\d{2}$/.test(i.dueOn) ? `${i.dueOn}T00:00:00.000Z` : null,
          dueOn: i.dueOn,
          issuedOn: i.issuedOn,
          payUrl: PAYABLE.has(i.status) && i.amountDue.amountMicros > 0 ? i.payUrl : null,
        }));
      if (input.invoiceId !== undefined) {
        if (invoices.length === 0) throw notFound();
        return { invoices, estimates: [], subscriptions: [] };
      }
      const estimates = (await allOf<EstimateIn>(context, 'payments.estimates.list', 'estimates', contactId))
        .filter((e) => e.status !== 'draft' && e.recipients.some((r) => r.contactId === contactId))
        .map((e) => ({ id: e.id, number: e.number, status: e.status, total: e.total, expiresOn: e.expiresOn }));
      const subscriptions = (await allOf<SubscriptionIn>(context, 'payments.subscriptions.list', 'subscriptions', contactId)).filter((s) => s.contactId === contactId);
      const names = await offerNames(db, place, subscriptions.flatMap((s) => [s.priceId, ...(s.scheduledChange ? [s.scheduledChange.priceId] : [])]));
      const out = [];
      for (const s of subscriptions) {
        const sells = await planOfPrice(db, place, s.priceId);
        const next = s.scheduledChange ? await planOfPrice(db, place, s.scheduledChange.priceId) : null;
        out.push({
          id: s.id,
          name: names.get(s.priceId) ?? 'Subscription',
          status: s.status,
          currentPeriodEnd: s.currentPeriodEnd,
          cancelAtPeriodEnd: s.cancelAtPeriodEnd,
          mayCancel: portal.settings.membersMayCancel && RUNNING.has(s.status) && !s.cancelAtPeriodEnd,
          offerId: sells?.offer.id ?? null,
          planId: sells?.plan.id ?? null,
          switching: s.scheduledChange ? { planId: next?.plan.id ?? null, name: names.get(s.scheduledChange.priceId) ?? 'Subscription', at: s.scheduledChange.at } : null,
        });
      }
      return {
        invoices,
        estimates,
        subscriptions: out,
      };
    },
  });

  const decide = recordTool({
    name: 'memberships.portal.estimates.decide',
    title: 'Accept or decline my estimate',
    description:
      "A signed-in Member accepts or declines an estimate the business sent them, as they would on its own page: the first answer wins, the business sees who answered and when, and accepting may make the invoice it promised. A note goes with a decline as its reason. Not found unless it is the Member's own.",
    input: z.object({ id: Id, decision: z.enum(['accept', 'decline']), note: z.string().max(2000).optional() }),
    output: z.object({ id: Id, status: z.enum(['accepted', 'declined']), decidedAt: Instant, invoiceId: Id.nullable() }),
    tables: ['payments.estimates', 'payments.invoices', 'payments.sequences'],
    actionClass: 'irreversible',
    undo: { none: "An estimate's answer is the customer's; the business makes a new estimate instead." },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['payments.estimates.list', 'payments.estimates.respond'],
    examples: [{ id: EXAMPLE_ID, decision: 'accept' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPart(db, place, 'invoices');
      const estimate = (await allOf<EstimateIn>(context, 'payments.estimates.list', 'estimates', contactId)).find((e) => e.id === input.id && e.status !== 'draft');
      const token = tokenOf(estimate?.recipients.find((r) => r.contactId === contactId)?.url ?? null);
      if (!estimate || token === null) throw notFound();
      const answered = await context.tools.call('payments.estimates.respond', {
        token,
        decision: input.decision,
        ...(input.decision === 'decline' && input.note !== undefined && input.note.trim() !== '' ? { reason: input.note.trim() } : {}),
      });
      if (!answered.ok) {
        const e = answered.error;
        throw new ToolError({ ...e, ...(e.fields ? { fields: e.fields.map((f) => ({ ...f, path: f.path === 'token' ? 'id' : f.path === 'reason' ? 'note' : f.path })) } : {}) });
      }
      const after = answered.data as { status: string; invoiceId: string | null };
      return { id: estimate.id, status: after.status === 'declined' ? ('declined' as const) : ('accepted' as const), decidedAt: new Date(context.now()).toISOString(), invoiceId: after.invoiceId };
    },
  });

  const cancel = recordTool({
    name: 'memberships.portal.subscriptions.cancel',
    title: 'Cancel my subscription',
    description:
      "A signed-in Member cancels one of their own subscriptions where the business lets Members cancel: it ends at the end of the period paid for, and what it opens stays open until then. Where the business does not, it is refused with how to ask the business instead, and nothing changes. Not found unless it is the Member's own.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, status: z.string(), endsAt: Instant, cancelAtPeriodEnd: z.boolean() }),
    tables: ['payments.subscriptions'],
    actionClass: 'compensatable',
    undo: { none: 'The business starts the subscription again for the Member, or the Member buys the Offer again.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['payments.subscriptions.list', 'payments.subscriptions.cancel', 'brands.theme.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      const portal = await memberPart(db, place, 'invoices');
      const subscription = (await allOf<SubscriptionIn>(context, 'payments.subscriptions.list', 'subscriptions', contactId)).find((s) => s.id === input.id && s.contactId === contactId);
      if (!subscription) throw notFound();
      if (!portal.settings.membersMayCancel) {
        const business = await businessName(context, portal);
        throw forbidden(`${business} does not let Members cancel subscriptions in the portal. Ask ${business} to cancel it for you: reply to any email they sent you, or contact them directly. Nothing was changed.`);
      }
      const ended = await context.tools.call('payments.subscriptions.cancel', { id: subscription.id, at: 'period-end' });
      if (!ended.ok) throw new ToolError(ended.error);
      const after = ended.data as SubscriptionIn;
      return { id: after.id, status: after.status, endsAt: after.currentPeriodEnd, cancelAtPeriodEnd: after.cancelAtPeriodEnd };
    },
  });

  const switchPlan = recordTool({
    name: 'memberships.portal.subscriptions.switch',
    title: 'Switch my plan',
    description:
      "A signed-in Member moves one of their own subscriptions to another plan of the same Offer (monthly to yearly, say). Nothing is charged now and their access goes on without a gap: the new plan starts at their next renewal date, charged then at its price. Switching back to the current plan before then calls the switch off. Not found unless it is the Member's own and the plan is one on sale of the Offer it pays for.",
    input: z.object({ id: Id, planId: Id }),
    output: z.object({ id: Id, status: z.string(), currentPeriodEnd: Instant, switching: z.object({ planId: Id, at: Instant }).nullable() }),
    tables: ['payments.subscriptions'],
    actionClass: 'compensatable',
    undo: { none: 'Switch back to the earlier plan before the renewal, which calls the switch off.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: ['payments.subscriptions.list', 'payments.subscriptions.update'],
    examples: [{ id: EXAMPLE_ID, planId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPart(db, place, 'invoices');
      const subscription = (await allOf<SubscriptionIn>(context, 'payments.subscriptions.list', 'subscriptions', contactId)).find((s) => s.id === input.id && s.contactId === contactId);
      if (!subscription) throw notFound();
      const sells = await planOfPrice(db, place, subscription.priceId);
      const plan = await findObject<Partial<PlanData>>(db, place, 'plan', input.planId);
      if (!sells || !plan || plan.parent_id !== sells.offer.id || plan.status === 'withdrawn' || typeof plan.data.priceId !== 'string') throw notFound();
      if (!RUNNING.has(subscription.status) || subscription.cancelAtPeriodEnd) throw invalid('id', 'This subscription is ending or has ended, so its plan cannot change; buy the plan you want instead.');
      const out = (s: SubscriptionIn) => ({ id: s.id, status: s.status, currentPeriodEnd: s.currentPeriodEnd, switching: s.scheduledChange ? { planId: plan.id, at: s.scheduledChange.at } : null });
      const wanted = plan.data.priceId === subscription.priceId ? null : plan.data.priceId;
      if ((subscription.scheduledChange?.priceId ?? null) === wanted) return kept(context, out(subscription));
      const changed = await context.tools.call('payments.subscriptions.update', { id: subscription.id, priceId: plan.data.priceId, at: 'period-end' });
      if (!changed.ok) throw new ToolError(changed.error);
      return out((changed.data as { subscription: SubscriptionIn }).subscription);
    },
  });

  return [list, decide, cancel, switchPlan];
}
