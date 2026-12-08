// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, EventJobInput, type AnyTool, type ToolContext } from '@mados/tools';
import { kept } from '@mados/record-core';
import * as z from 'zod';
import type { Catalog } from '../catalog.ts';
import { EXAMPLE_ID, Id, invalid, marketTool, notFound } from '../shapes.ts';

export const RESELL_APP = 'reselling.apps.set';
export const SUBSCRIPTION_CHANGED = 'reselling.subscription.changed';

export const productKeyOf = (developerAppId: string) => `app:${developerAppId}`;
const APP_KEY = /^app:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const Money = z.object({ amountMicros: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });
type Money = z.output<typeof Money>;

export interface ResoldProduct {
  key: string;
  title: string;
  prices: { brandId: string; price: Money; interval: 'month' | 'year' }[];
  subscription: { id: string; status: 'pending' | 'active' | 'past-due' | 'cancelling' | 'ended'; price: Money; cancelAt: string | null } | null;
}

export async function resoldHere(context: ToolContext): Promise<ResoldProduct[]> {
  const got = await context.tools.call('reselling.products.list', {});
  if (got.ok) return (got.data as { products: ResoldProduct[] }).products;
  if (got.error.code === 'unknown_tool') return [];
  throw new ToolError(got.error);
}

export const paysFor = (product: ResoldProduct | undefined): boolean =>
  product?.subscription !== null && product?.subscription !== undefined && ['active', 'past-due', 'cancelling'].includes(product.subscription.status);

export function resaleSetTool(deps: { catalog: Catalog }): AnyTool {
  const { catalog } = deps;
  return marketTool({
    name: 'marketplace.resale.set',
    title: 'Resell a marketplace app',
    description:
      "Resells an app from the marketplace (or one of your own) to the Account's clients in a Brand at your own price, each month or year, through the Brand's Payment account as our products are resold: clients see only your price and Brand. A Sub-account installs a resold app once it bought it. A price change applies from each client's next billing period. stop takes it out of the Brand's offer: clients who bought it keep it until their paid period ends, then it is uninstalled.",
    input: z.object({ developerAppId: Id, brandId: Id, price: Money, interval: z.enum(['month', 'year']).optional(), stop: z.boolean().optional() }),
    output: z.object({ developerAppId: Id, brandId: Id, price: Money, interval: z.enum(['month', 'year']), reselling: z.boolean() }),
    scope: 'account',
    tables: ['resale_prices', 'resale_subscriptions'],
    actionClass: 'reversible',
    permission: { module: 'reselling', action: 'manage-settings' },
    includes: [RESELL_APP, 'developer-apps.get'],
    examples: [{ developerAppId: EXAMPLE_ID, brandId: EXAMPLE_ID, price: { amountMicros: 10_000_000, currency: 'USD' }, interval: 'month' }],
    handler: async (input, context) => {
      if (input.price.amountMicros < 0) throw invalid('price.amountMicros', 'A resale price cannot be below zero.');
      const listing = await catalog.listing(input.developerAppId);
      let title: string | null = listing !== null && (listing.listed || listing.accountId === context.tenant.accountId) ? (listing.live?.name ?? listing.pending?.name ?? null) : null;
      if (title === null) {
        const own = await context.tools.call('developer-apps.get', { id: input.developerAppId });
        if (!own.ok) {
          if (own.error.code === 'not_found') throw notFound();
          throw new ToolError(own.error);
        }
        title = (own.data as { name: string }).name;
      }
      const interval = input.interval ?? 'month';
      const done = await context.tools.call(RESELL_APP, {
        developerAppId: input.developerAppId,
        title,
        brandId: input.brandId,
        price: input.price,
        interval,
        ...(input.stop === true ? { stop: true } : {}),
      });
      if (!done.ok) throw new ToolError(done.error);
      const out = { developerAppId: input.developerAppId, brandId: input.brandId, price: input.price, interval, reselling: input.stop !== true };
      if (!context.activity.recorded) return kept(context, out);
      return out;
    },
  });
}

export function resaleEndedTool(): AnyTool {
  return marketTool({
    name: 'marketplace.resale.ended',
    title: 'Uninstall a resold app whose subscription ended',
    description:
      "The platform's own job: once a Sub-account's resale subscription to an app ends (its paid period over after the resale stopped or it cancelled, or its renewals failed), uninstalls that app there, unless a newer subscription pays for it.",
    input: EventJobInput,
    output: z.object({ uninstalled: z.array(Id) }),
    scope: 'sub-account',
    principals: ['system'],
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'Buying the app again and installing it brings it back.' },
    permission: { module: 'apps', action: 'manage-settings' },
    onEvents: [SUBSCRIPTION_CHANGED],
    platformCalls: ['reselling.products.list', 'apps.list', 'apps.uninstall'],
    examples: [{ eventId: EXAMPLE_ID, type: SUBSCRIPTION_CHANGED, recordKind: 'resale-subscription', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { uninstalled: [] });
      const product = (await resoldHere(context)).find((p) => p.subscription?.id === input.recordId);
      const developerAppId = product === undefined ? undefined : APP_KEY.exec(product.key)?.[1];
      if (product === undefined || developerAppId === undefined || product.subscription?.status !== 'ended') return kept(context, { uninstalled: [] });
      const got = await context.tools.call('apps.list', { developerAppId });
      if (!got.ok) throw new ToolError(got.error);
      const uninstalled: string[] = [];
      for (const app of (got.data as { apps: { id: string }[] }).apps) {
        const gone = await context.tools.call('apps.uninstall', { id: app.id });
        if (!gone.ok) {
          if (gone.error.code === 'not_found') continue;
          throw new ToolError(gone.error);
        }
        uninstalled.push(app.id);
      }
      return uninstalled.length === 0 ? kept(context, { uninstalled }) : { uninstalled };
    },
  });
}
