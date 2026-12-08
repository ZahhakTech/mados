// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, type ToolContext } from '@mados/tools';
import type { Coupon, Money } from './shapes.ts';

export const SUBSCRIPTION_PAGE = 'payments.subscription-checkouts.start';
export const SUBSCRIPTION_END = 'payments.subscription-checkouts.end';
export const SUBSCRIPTION_CHANGE = 'payments.subscription-checkouts.change';

export interface SubscriptionReference {
  kind: 'checkout' | 'subscription';
  id: string;
}

export interface ProviderRefs {
  references: SubscriptionReference[];
  providerSubscriptionId: string | null;
}

export interface HeldSubscription {
  kind: 'plan-subscription' | 'resale-subscription';
  id: string;
  subAccountId: string | null;
  name: string;
}

export async function providerPage(
  context: ToolContext,
  page: {
    paymentAccountId: string | null;
    reference: SubscriptionReference;
    name: string;
    price: Money;
    quantity: number;
    interval: 'month' | 'year';
    trialDays: number;
    setupFee: Money | null;
    firstChargeAt: string | null;
    coupon: Pick<Coupon, 'percentOff' | 'amountOff' | 'months'> | undefined;
    email: string | null;
    returnUrl: string;
    fixedReference?: true;
  },
): Promise<string | null> {
  return (await providerPageOn(context, page)).url;
}

export function pageOrRefuse(context: ToolContext, url: string | null, paymentAccountId: string | null): string {
  if (url !== null) return url;
  throw noPageToPay(context, paymentAccountId);
}

export function noPageToPay(context: ToolContext, paymentAccountId: string | null): ToolError {
  if (context.tenant.principal.kind === 'visitor') return new ToolError({ code: 'invalid_input', message: "This business can't take sign-ups online right now." });
  const named = paymentAccountId === null ? 'its Brand has no Payment account' : `the Brand's Payment account ${paymentAccountId} takes no subscriptions online`;
  return new ToolError({
    code: 'invalid_input',
    message: `There is no page to pay on: ${named}. ${paymentAccountId === null ? 'Choose a Payment account for the Brand' : "Connect a provider that runs subscriptions (Stripe) to the Brand's Payment account"}, then try again.`,
    fields: [{ path: 'paymentAccountId', message: paymentAccountId === null ? 'The Brand sells through no Payment account.' : `Payment account ${paymentAccountId} runs no subscription page.` }],
  });
}

export async function providerPageOn(context: ToolContext, page: Parameters<typeof providerPage>[1]): Promise<{ url: string | null; paymentAccountId: string | null; pageId?: string }> {
  const { coupon, email, paymentAccountId, setupFee, firstChargeAt, ...rest } = page;
  const result = await context.tools.call(SUBSCRIPTION_PAGE, {
    ...rest,
    ...(paymentAccountId === null ? {} : { paymentAccountId }),
    ...(email === null ? {} : { email }),
    ...(setupFee === null || setupFee.amountMicros <= 0 ? {} : { setupFee }),
    ...(firstChargeAt === null ? {} : { firstChargeAt }),
    ...(coupon && (coupon.percentOff !== null || coupon.amountOff !== null) ? { discount: { percentOff: coupon.percentOff, amountOff: coupon.amountOff, months: coupon.months } } : {}),
  });
  if (result.ok) {
    const answer = result.data as { url: string | null; paymentAccountId?: string | null; pageId?: string };
    return { url: answer.url, paymentAccountId: answer.paymentAccountId ?? paymentAccountId, ...(answer.pageId ? { pageId: answer.pageId } : {}) };
  }
  if (result.error.code === 'unknown_tool') return { url: null, paymentAccountId };
  throw new ToolError(result.error);
}

export async function endAtProvider(context: ToolContext, paymentAccountId: string | null, refs: ProviderRefs, atPeriodEnd: boolean): Promise<void> {
  const result = await context.tools.call(SUBSCRIPTION_END, { ...(paymentAccountId === null ? {} : { paymentAccountId }), ...named(refs), atPeriodEnd });
  if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError(result.error);
}

export const SUBSCRIPTION_RESUME = 'payments.subscription-checkouts.resume';

export async function resumeAtProvider(context: ToolContext, paymentAccountId: string | null, refs: ProviderRefs): Promise<boolean | null> {
  const result = await context.tools.call(SUBSCRIPTION_RESUME, { ...(paymentAccountId === null ? {} : { paymentAccountId }), ...named(refs) });
  if (result.ok) return (result.data as { resumed: boolean | null }).resumed;
  if (result.error.code === 'unknown_tool') return null;
  throw new ToolError(result.error);
}

const named = (refs: ProviderRefs): { references: SubscriptionReference[]; providerSubscriptionId?: string } => ({
  references: refs.references,
  ...(refs.providerSubscriptionId === null ? {} : { providerSubscriptionId: refs.providerSubscriptionId }),
});

export async function changeAtProvider(
  context: ToolContext,
  paymentAccountId: string | null,
  refs: ProviderRefs,
  terms: { name: string; price: Money; quantity: number; interval: 'month' | 'year'; from: 'now' | 'next-charge' | 'renewal' },
  options: { charges?: Money; held?: HeldSubscription | null; requireReadySeller?: boolean } = {},
): Promise<boolean | null> {
  if (options.charges !== undefined && options.charges.amountMicros > 0) {
    await context.costs({ amountMicros: options.charges.amountMicros, currency: options.charges.currency, description: `${terms.name}: charged to the client's card` });
  }
  const changed = await requestProviderTerms(context, paymentAccountId, refs, terms, Boolean(options.requireReadySeller && options.held));
  if (changed === false && options.held) notRunAtProvider(context, options.held);
  return changed;
}

export async function requestProviderTerms(
  context: ToolContext, paymentAccountId: string | null, refs: ProviderRefs,
  terms: Parameters<typeof changeAtProvider>[3], requireReadySeller: boolean,
): Promise<boolean | null> {
  const result = await context.tools.call(SUBSCRIPTION_CHANGE, {
    ...terms, ...(requireReadySeller ? { requireReadySeller: true } : {}), ...(paymentAccountId === null ? {} : { paymentAccountId }), ...named(refs),
  });
  if (!result.ok && result.error.code !== 'unknown_tool') throw new ToolError(result.error);
  return result.ok ? (result.data as { changed: boolean | null }).changed : null;
}

function notRunAtProvider(context: ToolContext, held: HeldSubscription): void {
  const plan = held.kind === 'plan-subscription';
  const module = plan ? 'client-plans' : 'reselling';
  context.activity.event({
    type: `${module}.provider-not-changed`,
    schemaVersion: 1,
    subAccountId: held.subAccountId,
    data: {
      subscriptionId: held.id,
      attention: {
        key: `${module}:provider-runs-none:${held.id}`,
        kind: module,
        title: `The payment provider runs no subscription for ${held.name}, so a change did not reach it`,
        detail: 'It is paid here, yet the provider answered that it runs none for it: check the subscription at the provider, which may still charge what it charged before.',
        about: { kind: held.kind, id: held.id },
        right: plan ? { module, action: 'edit' } : { module, action: 'manage-settings' },
      },
    },
  });
}
