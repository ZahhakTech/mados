// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, json, kept } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { Catalog, ListingState } from '../catalog.ts';
import { EXAMPLE_ID, Id, Instant, ListingOut, ListingStatus, Price, Scope, ScopeOut, forbidden, marketTool, notFound, sameHash, scopesOut, sha256, type Version } from '../shapes.ts';
import { BLOCK_KIND, REVIEW_KIND, blockOf, blockedOf, ownListingIds, reviewLine, reviewOf, writeBlock, writeReview } from '../store.ts';
import { listingOut, requirePerson } from './listings.ts';
import { paysFor, productKeyOf, resoldHere, type ResoldProduct } from './resale.ts';

interface InstalledApp {
  id: string;
  developerAppId: string | null;
  scopes: string[];
  status: 'active' | 'needs-approval' | 'uninstalled';
}

async function installedHere(context: ToolContext, options: { developerAppId?: string; includeUninstalled?: boolean } = {}): Promise<InstalledApp[]> {
  const got = await context.tools.call('apps.list', options);
  if (!got.ok) throw new ToolError(got.error);
  return (got.data as { apps: InstalledApp[] }).apps;
}

async function ownApp(context: ToolContext, id: string): Promise<boolean> {
  const got = await context.tools.call('developer-apps.get', { id });
  if (got.ok) return true;
  if (got.error.code === 'not_found') return false;
  throw new ToolError(got.error);
}

const Money = z.object({ amountMicros: z.number().int(), currency: z.string() });

const MarketApp = z.object({
  developerAppId: Id,
  name: z.string(),
  tagline: z.string().nullable(),
  description: z.string(),
  screenshots: z.array(z.string()),
  scopes: z.array(ScopeOut),
  price: z.discriminatedUnion('kind', [Price, z.object({ kind: z.literal('resold'), amount: Money, interval: z.enum(['month', 'year']) })]),
  subscription: z.object({ id: Id, status: z.enum(['pending', 'active', 'past-due', 'cancelling', 'ended']), cancelAt: Instant.nullable() }).nullable(),
  supportContact: z.object({ email: z.string().nullable(), url: z.string().nullable() }),
  status: ListingStatus,
  rating: z.object({ average: z.number().nullable(), count: z.number().int() }),
  installed: z.boolean(),
  blocked: z.boolean(),
  own: z.boolean(),
  notice: z.string().nullable(),
  newScopes: z.array(Scope),
  reviews: z.array(z.object({ stars: z.number().int(), text: z.string(), at: Instant, mine: z.boolean() })),
  listing: ListingOut.nullable(),
});

const NO_LONGER_LISTED = 'This app is no longer listed in the marketplace. A copy installed here keeps working until it is uninstalled.';

export function appTools(deps: { catalog: Catalog }): AnyTool[] {
  const { catalog } = deps;

  const list = marketTool({
    name: 'marketplace.apps.list',
    title: 'Browse the marketplace',
    description:
      "The apps listed in the marketplace, by name, with what they do, the scopes they ask for, their price and their stars, and whether the Account blocked each and whether it is installed here. query narrows them by words; developerAppId opens one app's page with its latest reviews, also for an app no longer listed that is installed here; mine lists your own Account's listings with their review state.",
    input: z.object({
      query: z.string().trim().max(200).optional(),
      developerAppId: Id.optional(),
      mine: z.boolean().optional(),
      cursor: z.string().max(20).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ apps: z.array(MarketApp), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    includes: ['apps.list', 'reselling.products.list'],
    examples: [{}, { query: 'calendar' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const installed = await installedHere(context);
      const offset = Math.max(0, Number(input.cursor ?? 0) || 0);
      const limit = input.limit ?? 50;
      let page: ListingState[];
      let next: number | null;
      if (input.developerAppId !== undefined || input.mine === true) {
        let found: ListingState[];
        if (input.developerAppId !== undefined) {
          const one = await catalog.listing(input.developerAppId);
          const here = installed.some((a) => a.developerAppId === input.developerAppId);
          if (!one || !(one.listed || ownHere(context, one) || here) || (one.live === null && !ownHere(context, one))) throw notFound();
          found = [one];
        } else {
          found = await catalog.listings(await ownListingIds(context));
        }
        page = found.slice(offset, offset + limit);
        next = offset + limit < found.length ? offset + limit : null;
      } else {
        ({ states: page, next } = await catalog.listed(input.query === undefined || input.query === '' ? null : input.query, offset, limit));
      }
      const ids = page.map((s) => s.developerAppId);
      const [ratings, blocked] = await Promise.all([catalog.ratings(ids), blockedOf(db, ids)]);
      const reviews = input.developerAppId === undefined ? [] : await catalog.reviews(input.developerAppId, 20);
      const me = actingUser(context.tenant);
      const resold = context.tenant.subAccountId === null ? new Map<string, ResoldProduct>() : new Map((await resoldHere(context)).map((p) => [p.key, p]));
      const apps = page.map((s) => {
        const own = ownHere(context, s);
        const shown = s.live ?? (own ? s.pending : null);
        if (shown === null) throw notFound();
        const copies = installed.filter((a) => a.developerAppId === s.developerAppId);
        const approved = new Set(copies.flatMap((a) => a.scopes));
        return {
          developerAppId: s.developerAppId,
          name: shown.name,
          tagline: shown.tagline,
          description: shown.description,
          screenshots: shown.screenshots,
          scopes: scopesOut(shown.scopes),
          ...priceHere(shown.price, resold.get(productKeyOf(s.developerAppId))),
          supportContact: shown.supportContact,
          status: s.status,
          rating: ratings.get(s.developerAppId) ?? { average: null, count: 0 },
          installed: copies.length > 0,
          blocked: blocked.has(s.developerAppId),
          own,
          notice: s.listed ? null : s.live !== null ? NO_LONGER_LISTED : null,
          newScopes: copies.length === 0 || s.live === null ? [] : s.live.scopes.filter((scope) => !approved.has(scope)),
          reviews: reviews.map((r) => ({ stars: r.stars, text: r.body, at: r.updatedAt.toISOString(), mine: me !== null && r.accountId === context.tenant.accountId && r.userId === me })),
          listing: own ? listingOut(s) : null,
        };
      });
      return { apps, cursor: next === null ? null : String(next) };
    },
  });

  const installable = marketTool({
    name: 'marketplace.apps.installable',
    title: 'Check an app can be installed here',
    description:
      "For the platform's install and scope approval only: whether the Account blocked a developer app for its Sub-accounts (or resells it and this Sub-account has not bought it), and, for an app the caller does not see as its own (another Account's, or another Sub-account's), the version it installs here: the listed one, or the one under review for a holder of its private link (link). An app the caller sees as its own installs as registered.",
    input: z.object({ developerAppId: Id, link: z.string().min(1).max(200).optional() }),
    output: z.object({ blocked: z.boolean(), reason: z.string().nullable(), listing: z.object({ name: z.string(), scopes: z.array(Scope), accountId: Id }).nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    nestedIn: ['apps.install', 'apps.scopes.approve'],
    includes: ['reselling.products.list'],
    examples: [{ developerAppId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const block = await blockOf(dbOf(context), input.developerAppId);
      const state = await catalog.listing(input.developerAppId);
      const here = context.tenant.subAccountId;
      const version = state === null ? null : versionHere(context, state, input.link);
      const listing = version === null || state === null ? null : { name: version.name, scopes: version.scopes, accountId: state.accountId };
      if (block?.blocked === true) return { blocked: true, reason: 'The Account blocked this app.', listing };
      if (here !== null) {
        const resold = (await resoldHere(context)).find((p) => p.key === productKeyOf(input.developerAppId));
        if (resold !== undefined && resold.prices.length > 0 && !paysFor(resold)) {
          return { blocked: true, reason: 'The Account resells this app: buy it on the billing page first, then install it.', listing };
        }
      }
      return { blocked: false, reason: null, listing };
    },
  });

  const versions = marketTool({
    name: 'marketplace.apps.versions',
    title: 'Read the versions apps install at here',
    description:
      "For the platform's Needs attention only: for each of these developer apps that the caller does not see as its own, the scopes the version it installs at here asks for (the listed one), in one read; an app with no such version here is left out.",
    input: z.object({ developerAppIds: z.array(Id).min(1).max(VERSIONS_AT_ONCE) }),
    output: z.object({ apps: z.array(z.object({ developerAppId: Id, scopes: z.array(Scope) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    nestedIn: ['needs-attention.list'],
    examples: [{ developerAppIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const states = await catalog.listings(input.developerAppIds);
      return {
        apps: states.flatMap((state) => {
          const version = versionHere(context, state, undefined);
          return version === null ? [] : [{ developerAppId: state.developerAppId, scopes: version.scopes }];
        }),
      };
    },
  });

  const block = marketTool({
    name: 'marketplace.apps.block',
    title: 'Block a marketplace app',
    description:
      "Blocks an app for all of the Account's Sub-accounts (blocked true), or lets them install it again: a blocked app cannot be installed anywhere in the Account. Copies installed before keep working until they are uninstalled.",
    input: z.object({ developerAppId: Id, blocked: z.boolean() }),
    output: z.object({ developerAppId: Id, blocked: z.boolean() }),
    scope: 'account',
    tables: ['marketplace_blocks'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'manage-settings' },
    includes: ['apps.list', 'developer-apps.get'],
    examples: [{ developerAppId: EXAMPLE_ID, blocked: true }],
    handler: async (input, context) => {
      const state = await catalog.listing(input.developerAppId);
      const visible =
        (state !== null && (state.listed || state.accountId === context.tenant.accountId)) ||
        (await ownApp(context, input.developerAppId)) ||
        (await installedHere(context, { developerAppId: input.developerAppId, includeUninstalled: true })).length > 0;
      if (!visible) throw notFound();
      const db = dbOf(context);
      const before = await blockOf(db, input.developerAppId, true);
      const out = { developerAppId: input.developerAppId, blocked: input.blocked };
      if ((before?.blocked ?? false) === input.blocked) return kept(context, out);
      const version = await writeBlock(db, input.developerAppId, input.blocked);
      context.activity.change({
        recordKind: BLOCK_KIND,
        recordId: input.developerAppId,
        subAccountId: null,
        before: before ? json({ blocked: before.blocked }) : null,
        after: json({ blocked: input.blocked }),
        versionBefore: before ? Number(before.version) : null,
        versionAfter: version,
      });
      return out;
    },
  });

  const Review = z.object({ id: Id, developerAppId: Id, stars: z.number().int(), text: z.string(), createdAt: Instant, updatedAt: Instant });

  const review = marketTool({
    name: 'marketplace.reviews.create',
    title: 'Review a marketplace app',
    description:
      'Reviews an app installed here with 1 to 5 stars and a few words. Each User has one review per app: a second one replaces the first, so only the latest shows. Reviews show in the marketplace with no name.',
    input: z.object({ developerAppId: Id, stars: z.number().int().min(1).max(5), text: z.string().trim().max(5000) }),
    output: Review,
    tables: ['marketplace_reviews'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'create' },
    includes: ['apps.list'],
    examples: [{ developerAppId: EXAMPLE_ID, stars: 5, text: 'Works well.' }],
    handler: async (input, context) => {
      const user = requirePerson(context);
      const copies = await installedHere(context, { developerAppId: input.developerAppId, includeUninstalled: true });
      if (copies.length === 0) throw notFound();
      const db = dbOf(context);
      const before = await reviewOf(db, input.developerAppId, user, true);
      const here = context.tenant.subAccountId;
      if (before && before.sub_account_id === null && here !== null) throw forbidden('You reviewed this app from the Account; change your review there.');
      if (before && before.sub_account_id !== null && here !== null && before.sub_account_id !== here) {
        throw forbidden('You reviewed this app from another Sub-account; change your review there or from the Account.');
      }
      const line = reviewLine({ sub_account_id: before?.sub_account_id ?? here, developer_app_id: input.developerAppId, user_id: user, stars: input.stars, body: input.text });
      const out = (r: { id: string; stars: number; body: string; created_at: Date; updated_at: Date }) => ({
        id: r.id,
        developerAppId: input.developerAppId,
        stars: r.stars,
        text: r.body,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      });
      if (before && before.stars === input.stars && before.body === input.text) return kept(context, out(before));
      const written = await writeReview(db, before?.id ?? uuidv7(), line);
      context.activity.change({
        recordKind: REVIEW_KIND,
        recordId: written.id,
        subAccountId: written.sub_account_id,
        before: before ? json(reviewLine(before)) : null,
        after: json(line),
        versionBefore: before ? Number(before.version) : null,
        versionAfter: Number(written.version),
      });
      return out(written);
    },
  });

  return [list, installable, versions, block, review];
}

export const VERSIONS_AT_ONCE = 500;

function versionHere(context: ToolContext, state: ListingState, link: string | undefined): Version | null {
  const here = context.tenant.subAccountId;
  const seenAsOwn = state.accountId === context.tenant.accountId && (here === null || state.subAccountId === null || state.subAccountId === here);
  if (seenAsOwn || state.takenDown) return null;
  if (state.listed) return state.live;
  return link !== undefined && sameHash(state.privateLinkHash, sha256(link)) ? (state.pending ?? state.live) : null;
}

function priceHere(own: { kind: 'free' }, resold: ResoldProduct | undefined) {
  const offer = resold?.prices[0];
  const subscription = resold?.subscription ? { id: resold.subscription.id, status: resold.subscription.status, cancelAt: resold.subscription.cancelAt } : null;
  if (offer === undefined) return { price: own, subscription };
  return { price: { kind: 'resold' as const, amount: offer.price, interval: offer.interval }, subscription };
}

function ownHere(context: ToolContext, listing: Pick<ListingState, 'accountId' | 'subAccountId'>): boolean {
  const here = context.tenant.subAccountId;
  return listing.accountId === context.tenant.accountId && (here === null || listing.subAccountId === here);
}
