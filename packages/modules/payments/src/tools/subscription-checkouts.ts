// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { ToolError, queryBoolean, type AnyTool, type ToolContext } from '@mados/tools';
import { type Deps, STAFF_AND_VISITORS, payTool } from '../common.ts';
import { ProviderRefusal, type PaymentProvider } from '../providers.ts';
import { Id, Instant, MoneyInput, jsonParam, z } from '../schemas.ts';

const OWNERS = ['client-plans.checkout', 'client-plans.assign', 'client-plans.restart', 'client-plans.subscriptions.move', 'reselling.subscribe'] as const;
const ENDERS = ['activity-log.undo', 'client-plans.cancel', 'client-plans.subscriptions.move', 'client-plans.handover.provider-end', 'reselling.cancel', 'reselling.apps.set'] as const;
const RESUMERS = ['activity-log.undo', 'client-plans.restart'] as const;
const CHANGERS = ['client-plans.change', 'client-plans.price-override.set', 'client-plans.seats.add', 'client-plans.seats.renew', 'client-plans.provider-events.apply', 'reselling.price.set', 'reselling.apps.set', 'activity-log.undo'] as const;

const Reference = z.object({ kind: z.enum(['checkout', 'subscription']), id: z.string().min(1).max(100) });
const Discount = z.object({ percentOff: z.number().int().min(1).max(100).nullable(), amountOff: MoneyInput.nullable(), months: z.number().int().min(1).max(120).nullable() });
const Quantity = z.coerce.number().int().min(1).max(100_000);
const ProviderSubscriptionId = z.string().min(1).max(200);

async function runner(deps: Deps, context: ToolContext, named: string | undefined, requireReadySeller = false): Promise<{ provider: PaymentProvider; providerAccountId: string; paymentAccountId: string } | null> {
  const paymentAccountId = await accountOf(deps, context, named);
  if (paymentAccountId === null) return null;
  const found = await deps.accountPaymentAccount(context.tenant.accountId, paymentAccountId, requireReadySeller);
  const provider = found ? deps.providers.get(found.provider) : undefined;
  if (found && !found.ready && requireReadySeller && provider?.subscriptions?.change) {
    const message = 'The Payment account for this subscription is unavailable. Restore its readiness and retry the change.';
    throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'paymentAccountId', message }] });
  }
  return found?.ready && provider?.subscriptions ? { provider, providerAccountId: found.providerAccountId, paymentAccountId } : null;
}

async function accountOf(deps: Deps, context: ToolContext, named: string | undefined): Promise<string | null> {
  const { accountId, subAccountId } = context.tenant;
  return named ?? (subAccountId === null ? null : await deps.sellingAccount(accountId, subAccountId));
}

function refused(error: unknown, path: string): never {
  if (error instanceof ProviderRefusal) throw new ToolError({ code: 'invalid_input', message: `The payment provider refused: ${error.message}`, fields: [{ path, message: error.message }] });
  throw error;
}

export function subscriptionCheckoutTools(deps: Deps): AnyTool[] {
  const start = payTool({
    name: 'payments.subscription-checkouts.start',
    title: "Open a subscription's page at the provider",
    description:
      "From inside a Client plan's sign-up or assignment, or a resold product's purchase only: the payment provider's own page where the payer starts a subscription that the provider then runs (each period's charge, its retries and the card kept for them), on the Account's Payment account named (else the one the Brand sells through, answered as paymentAccountId), for the reference its events will name (a checkout's or a subscription's id). Asked again for the same reference, the same page. url is null when that Payment account's provider runs no subscriptions.",
    input: z.object({
      paymentAccountId: Id.optional(),
      reference: jsonParam(Reference),
      name: z.string().trim().min(1).max(200),
      price: jsonParam(MoneyInput),
      quantity: Quantity.optional(),
      interval: z.enum(['month', 'year']),
      trialDays: z.coerce.number().int().min(0).max(730).optional(),
      setupFee: jsonParam(MoneyInput).optional(),
      firstChargeAt: Instant.optional(),
      discount: jsonParam(Discount).optional(),
      email: z.email().optional(),
      returnUrl: z.url(),
      fixedReference: z.literal(true).optional().describe('Keep one checkout for this immutable restart reference, including recovery after an uncertain response.'),
    }),
    output: z.object({ url: z.string().nullable(), paymentAccountId: Id.nullable(), pageId: z.string().optional() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    nestedIn: [...OWNERS],
    examples: [{ paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', reference: { kind: 'checkout', id: 'b3d1c0de-0000-4000-8000-000000000001' }, name: 'Pro', price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month', returnUrl: 'https://app.example.test/' }],
    async handler(input, context) {
      const at = await runner(deps, context, input.paymentAccountId);
      if (at === null || !at.provider.subscriptions) return { url: null, paymentAccountId: await accountOf(deps, context, input.paymentAccountId) };
      const discount = input.discount ?? null;
      if (discount?.amountOff && discount.amountOff.currency !== input.price.currency) throw new ToolError({ code: 'invalid_input', message: 'An amount off is in the price\'s own currency.', fields: [{ path: 'discount.amountOff', message: `It is in ${input.price.currency}.` }] });
      if (input.setupFee && input.setupFee.currency !== input.price.currency) throw new ToolError({ code: 'invalid_input', message: "A setup fee is in the price's own currency.", fields: [{ path: 'setupFee', message: `It is in ${input.price.currency}.` }] });
      const request = {
        providerAccountId: at.providerAccountId,
        reference: input.reference,
        name: input.name,
        price: input.price,
        quantity: input.quantity ?? 1,
        interval: input.interval,
        trialDays: input.trialDays ?? 0,
        setupFee: input.setupFee ?? null,
        firstChargeAt: input.firstChargeAt ?? null,
        discount: discount === null ? null : { percentOff: discount.percentOff, amountOffMicros: discount.amountOff?.amountMicros ?? null, months: discount.months },
        email: input.email ?? null,
        returnUrl: input.returnUrl,
      };
      const terms = input.fixedReference ? 'restart' : createHash('sha256').update(JSON.stringify({ ...request, returnUrl: null })).digest('hex').slice(0, 16);
      try {
        const page = await at.provider.subscriptions.start({ ...request, idempotencyKey: `subscription-checkout:${input.reference.kind}:${input.reference.id}:${terms}` });
        return { url: page.url, paymentAccountId: at.paymentAccountId, ...(input.fixedReference ? { pageId: page.id } : {}) };
      } catch (error) {
        return refused(error, 'paymentAccountId');
      }
    },
  });

  const expired = payTool({
    name: 'payments.subscription-checkouts.expired',
    title: 'Check whether a restart checkout expired unpaid',
    description: 'Checks the exact page, payment account and reference at the provider. Only a positively identified expired and unpaid page can be replaced.',
    input: z.object({ paymentAccountId: Id, reference: jsonParam(Reference), pageId: z.string().min(1).max(300) }),
    output: z.object({ expired: z.boolean() }),
    scope: 'either', tables: [], actionClass: 'read', action: 'view', principals: STAFF_AND_VISITORS,
    nestedIn: ['client-plans.restart'],
    examples: [{ paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', reference: { kind: 'subscription', id: 'b3d1c0de-0000-4000-8000-000000000001' }, pageId: 'cs_example' }],
    async handler(input, context) {
      const at = await runner(deps, context, input.paymentAccountId);
      const expired = await at?.provider.subscriptions?.pageExpired?.({ providerAccountId: at.providerAccountId, reference: input.reference, pageId: input.pageId });
      return { expired: expired === true };
    },
  });

  const end = payTool({
    name: 'payments.subscription-checkouts.end',
    title: 'End a subscription the provider runs',
    description:
      "From inside a Client plan's or a resold product's cancel only: tells the payment provider to stop the subscription it runs for the reference (a checkout's or a subscription's id), at the end of the period paid or at once, so it charges nothing more. One the provider holds none of, or a Payment account whose provider runs none, changes nothing.",
    input: z.object({
      paymentAccountId: Id.optional(),
      references: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(jsonParam(Reference)).min(1).max(10)),
      providerSubscriptionId: ProviderSubscriptionId.optional(),
      atPeriodEnd: queryBoolean(),
    }),
    output: z.object({ ended: z.boolean() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    nestedIn: [...ENDERS],
    examples: [{ paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', references: [{ kind: 'subscription', id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }], atPeriodEnd: true }],
    async handler(input, context) {
      const at = await runner(deps, context, input.paymentAccountId);
      if (at === null || !at.provider.subscriptions) return { ended: false };
      for (const reference of input.references) {
        try {
          await at.provider.subscriptions.end({ providerAccountId: at.providerAccountId, reference, atPeriodEnd: input.atPeriodEnd, providerSubscriptionId: input.providerSubscriptionId ?? null });
        } catch (error) {
          refused(error, 'references');
        }
      }
      return { ended: true };
    },
  });

  const change = payTool({
    name: 'payments.subscription-checkouts.change',
    title: 'Change what the provider charges for a subscription it runs',
    description:
      "From inside a Client plan's change, special price, seat added, seats counted before its renewal or first payment, or a resold product's new price (or its undo) only: tells the payment provider to charge the subscription it runs for the reference (a checkout's or a subscription's id) at new terms: price per unit, quantity (seats), interval and name. from says when: now (what is left of the period paid is worked out again, the difference charged now or kept as a credit for the next charges), next-charge (that difference added to the next charge), or renewal (from the next period, nothing worked out for this one). changed is false when the provider runs none for the reference (not paid yet, or ended), and null when that Payment account's provider runs no subscriptions or cannot change one.",
    input: z.object({
      paymentAccountId: Id.optional(),
      references: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(jsonParam(Reference)).min(1).max(10)),
      providerSubscriptionId: ProviderSubscriptionId.optional(),
      name: z.string().trim().min(1).max(200),
      price: jsonParam(MoneyInput),
      quantity: Quantity.optional(),
      interval: z.enum(['month', 'year']),
      from: z.enum(['now', 'next-charge', 'renewal']),
      requireReadySeller: queryBoolean().optional(),
    }),
    output: z.object({ changed: z.boolean().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: [...STAFF_AND_VISITORS, 'provider'],
    nestedIn: [...CHANGERS],
    examples: [{ paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', references: [{ kind: 'subscription', id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }], name: 'Pro', price: { amountMicros: 79_000_000, currency: 'USD' }, interval: 'month', from: 'renewal' }],
    async handler(input, context) {
      const at = await runner(deps, context, input.paymentAccountId, input.requireReadySeller);
      const changeAt = at?.provider.subscriptions?.change?.bind(at.provider.subscriptions);
      if (at === null || changeAt === undefined) return { changed: null };
      const terms = createHash('sha256').update(JSON.stringify([input.name, input.price, input.quantity ?? 1, input.interval, input.from])).digest('hex').slice(0, 16);
      const operation = context.operationId ?? terms;
      let changed = false;
      for (const reference of input.references) {
        try {
          const answer = await changeAt({
            providerAccountId: at.providerAccountId,
            reference,
            providerSubscriptionId: input.providerSubscriptionId ?? null,
            name: input.name,
            price: input.price,
            quantity: input.quantity ?? 1,
            interval: input.interval,
            from: input.from,
            idempotencyKey: `subscription-change:${reference.kind}:${reference.id}:${operation}:${terms}`,
          });
          changed ||= answer.changed;
        } catch (error) {
          refused(error, 'references');
        }
      }
      return { changed };
    },
  });

  const resume = payTool({
    name: 'payments.subscription-checkouts.resume',
    title: 'Take back the end of a subscription the provider runs',
    description:
      "From a Client plan restart or the undo of a period-end cancellation: tells the payment provider to go on renewing the subscription it runs for the reference (a checkout's or a subscription's id), as before the cancel. resumed is true when it runs one for the reference that renews again, false when it runs none (ended there, or never started), and null when that Payment account's provider runs no subscriptions. A provider that runs them but cannot take an end back is refused, so the undo is too.",
    input: z.object({
      paymentAccountId: Id.optional(),
      references: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(jsonParam(Reference)).min(1).max(10)),
      providerSubscriptionId: ProviderSubscriptionId.optional(),
    }),
    output: z.object({ resumed: z.boolean().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    principals: STAFF_AND_VISITORS,
    nestedIn: [...RESUMERS],
    examples: [{ paymentAccountId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', references: [{ kind: 'subscription', id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }] }],
    async handler(input, context) {
      const at = await runner(deps, context, input.paymentAccountId);
      if (at === null || !at.provider.subscriptions) return { resumed: null };
      const resumeAt = at.provider.subscriptions.resume?.bind(at.provider.subscriptions);
      if (resumeAt === undefined) {
        throw new ToolError({ code: 'invalid_input', message: 'This payment provider cannot take back the end of a subscription it runs; start it again instead.', fields: [{ path: 'references', message: 'Its provider cannot resume it.' }] });
      }
      let resumed = false;
      for (const reference of input.references) {
        try {
          resumed ||= (await resumeAt({ providerAccountId: at.providerAccountId, reference, providerSubscriptionId: input.providerSubscriptionId ?? null })).resumed;
        } catch (error) {
          refused(error, 'references');
        }
      }
      return { resumed };
    },
  });

  return [start, expired, end, change, resume];
}
