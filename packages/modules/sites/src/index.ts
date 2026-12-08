// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import type { CodeRuntime, Network } from '@mados/code-runtime';
import type { ProviderConnection, TenantDatabase } from '@mados/db';
import { registerKindHooks, type FileOwner, type FilePut, type RecordUndoTarget } from '@mados/record-core';
import type { AnyTool, Runtime, Turnstile } from '@mados/tools';
import type { TenantContext } from '@mados/shared';
import type { Pool } from 'pg';
import { createRouting, liveHostReader, sitesHosts, type SitesHosts } from './serve.ts';
import { reviewEmbed, type ReviewWidgetReader } from './review-embed.ts';
import { trackEmbed } from './embed.ts';
import { domainTools, domainUndoTargets, hostHolderReader } from './tools/domains.ts';
import { blogTools, postUndoTargets } from './tools/blog.ts';
import { NO_EDGE, systemDns, type EdgeProvider } from '@mados/edge';
import { undoTargets } from './store.ts';
import { fileTools } from './tools/files.ts';
import { projectTools } from './tools/projects.ts';
import type { ScopedCredentialLookup } from '@mados/identity';
import { editorCredentials, editorTools } from './tools/editor.ts';
import { formTools } from './tools/forms.ts';
import { exportOwners, submitTools } from './tools/submit.ts';
import { answersTimeline, followSubmissionMerge, formUndoTargets, submissionMergeCheck } from './forms/store.ts';
import { publishTools, type PublishDeps } from './tools/publish.ts';
import { StoreProduct, StoreReviews, storeTools } from './tools/store.ts';
import type { ReviewOrder as ReviewOrderName } from './store-serve.ts';
import { webinarTools } from './tools/webinars.ts';
import { REGISTRANT_KIND, followRegistrantMerge, registrantLoggedAs, registrantMergeCheck, registrantUndoTarget } from './webinars.ts';
import { blockTools, blockUndoTargets } from './tools/blocks.ts';
import { codeTools } from './tools/code.ts';
import { languageTools } from './tools/languages.ts';
import { schemaTools } from './tools/schema.ts';
import { seoTools } from './tools/seo.ts';
import { studioTools } from './tools/studio.ts';
import { fontTools } from './tools/fonts.ts';
import { shareTools, shareUndoTargets } from './tools/share.ts';
import { splitTestTools, splitUndoTargets } from './tools/split-tests.ts';
import { generateTools, generationUndoTargets } from './tools/generate.ts';
import { gitTools, gitUndoTargets } from './tools/git.ts';
import { linkApps, linkStandsOf, type GitSetup, type GitSignIn, type LinkApp } from './git.ts';
import type { LiveRooms } from '@mados/rooms';
import { visitorTools, visitorUndoTargets } from './visitors/index.ts';
import { followDeviceMerge } from './tools/tracking.ts';

export interface SitesOptions {
  turnstile?: Turnstile;
  db: Pick<TenantDatabase, 'withTenantClient'>;
  pools: { migrator: Pool };
  codeRuntime: CodeRuntime;
  network: Network;
  now?: () => number;
  sitesDomain?: string;
  previewDomain?: string;
  editorDomain?: string;
  scheme?: 'https' | 'http';
  previewKey?: Buffer;
  formBase?: string;
  edge?: EdgeProvider;
  edgeTarget?: string;
  redirectAddress?: string;
  dns?: (type: 'TXT' | 'CNAME' | 'A', name: string) => Promise<string[]>;
  files?: FilePut;
  runtime?: () => Runtime;
  rooms?: LiveRooms;
  roomsUrl?: string;
  git?: GitSetup;
  gitSignIn?: GitSignIn;
  findConnection?: (provider: string, ref: string) => Promise<ProviderConnection | null>;
}

export interface SitesModule {
  tools: AnyTool[];
  scopedCredentials: ScopedCredentialLookup;
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
  hosts: SitesHosts;
  principals: { apps: { find(tenant: TenantContext): Promise<LinkApp | null> } };
  liveHost(host: string): Promise<boolean>;
  reviews: { fetch(request: Request): Promise<Response> };
  tracking: { fetch(request: Request): Promise<Response> };
}

export function createSites(options: SitesOptions): SitesModule {
  const now = options.now ?? Date.now;
  registerKindHooks('sites-form-answers', { timeline: answersTimeline });
  registerKindHooks(REGISTRANT_KIND, {
    loggedAs: registrantLoggedAs,
    merged: async (context, place, merge) => {
      await followSubmissionMerge(context, place, merge);
      await followRegistrantMerge(context, place, merge);
      await followDeviceMerge(context, place, merge);
    },
    mergeCheck: async (context, place, merge) => {
      const forms = await submissionMergeCheck(context, place, merge);
      const webinars = await registrantMergeCheck(context, place, merge);
      return { moves: { ...forms.moves, ...webinars.moves } };
    },
  });
  const sitesDomain = options.sitesDomain ?? 'web.mados.localhost';
  const previewDomain = options.previewDomain ?? 'preview.web.mados.localhost';
  const scheme = options.scheme ?? 'https';
  const editorDomain = options.editorDomain ?? 'editor.mados.localhost';
  const deps: PublishDeps = {
    ...(options.turnstile ? { turnstile: options.turnstile } : {}),
    now,
    db: options.db,
    codeRuntime: options.codeRuntime,
    previewDomain,
    previewKey: options.previewKey ?? randomBytes(32),
    sitesDomain,
    sitesScheme: scheme,
    formBase: options.formBase ?? `${scheme}://forms.${sitesDomain}/f/`,
  };
  const routing = createRouting({ reader: options.pools.migrator, now });
  void routing.load(options.pools.migrator).catch(() => undefined);
  const reviews = reviewEmbed({ reader: options.pools.migrator, ...(options.runtime ? { shown: reviewWidgetReader(options.runtime) } : {}) });
  return {
    tools: [...projectTools({ ...deps, network: options.network }), ...fileTools(deps), ...publishTools(deps), ...editorTools({ ...deps, editorDomain }), ...formTools(deps), ...submitTools({ ...deps, files: options.files ?? null }), ...domainTools({ ...deps, edge: options.edge ?? NO_EDGE, edgeTarget: options.edgeTarget ?? 'edge.sites-mados.example', redirectAddress: options.redirectAddress ?? null, dns: options.dns ?? systemDns, routing, reserved: [sitesDomain, previewDomain, editorDomain, new URL(deps.formBase).hostname], holder: hostHolderReader(options.pools.migrator) }), ...blogTools({ ...deps, network: options.network }), ...storeTools(deps), ...blockTools(deps), ...codeTools(deps), ...languageTools(deps), ...schemaTools(deps), ...seoTools({ ...deps, network: options.network }), ...studioTools({ ...deps, network: options.network }), ...fontTools(deps), ...shareTools(deps), ...splitTestTools(deps), ...generateTools(deps), ...webinarTools({ ...deps, rooms: options.rooms ?? null, roomsUrl: options.roomsUrl ?? null }), ...visitorTools(deps), ...gitTools({ ...deps, git: options.git ?? null, runtime: options.runtime ?? null, findConnection: options.findConnection ?? null, signIn: options.gitSignIn ?? null, linkStands: linkStandsOf(options.pools.migrator) })],
    undoTargets: { ...undoTargets(now), ...formUndoTargets(), [REGISTRANT_KIND]: registrantUndoTarget, ...domainUndoTargets, ...postUndoTargets, ...blockUndoTargets, ...shareUndoTargets(deps), ...splitUndoTargets(deps), ...visitorUndoTargets, ...gitUndoTargets, ...generationUndoTargets(deps) },
    fileOwners: exportOwners,
    scopedCredentials: editorCredentials(options.pools.migrator, now, { scheme, domain: editorDomain }),
    hosts: sitesHosts({ turnstile: !!options.turnstile, reader: options.pools.migrator, sitesDomain, previewDomain, editorDomain, formBase: deps.formBase, routing, now, previewKey: deps.previewKey, reviews, ...(options.runtime ? { catalogue: catalogueReader(options.runtime), storeReviews: storeReviewsReader(options.runtime), reviewPhoto: reviewPhotoReader(options.runtime) } : {}) }),
    principals: { apps: linkApps(options.pools.migrator) },
    liveHost: liveHostReader({ reader: options.pools.migrator, sitesDomain, previewDomain, editorDomain, formBase: deps.formBase, now }),
    reviews,
    tracking: trackEmbed({ reader: options.pools.migrator, scheme: new URL(deps.formBase).protocol === 'http:' ? 'http' : 'https' }),
  };
}

function catalogueReader(runtime: () => Runtime): (place: { subAccountId: string; accountId: string; projectId: string }) => Promise<StoreProduct[]> {
  return async (place) => {
    const out = await runtime().run('sites.store.catalogue', { projectId: place.projectId }, {
      tenant: { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'system', id: 'sites.store' }, permissionVersion: 1 },
      surface: 'workflow',
    });
    if (!out.ok) return [];
    const parsed = StoreProduct.array().safeParse((out.data as { products?: unknown }).products);
    return parsed.success ? parsed.data : [];
  };
}

function storeReviewsReader(runtime: () => Runtime): (place: { subAccountId: string; accountId: string; projectId: string }, productId: string, order: ReviewOrderName, after: string | undefined) => Promise<StoreReviews | null> {
  return async (place, productId, order, after) => {
    const out = await runtime().run('sites.store.reviews', { projectId: place.projectId, productId, order, ...(after === undefined ? {} : { cursor: after }) }, {
      tenant: { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'system', id: 'sites.store' }, permissionVersion: 1 },
      surface: 'workflow',
    });
    if (!out.ok) return null;
    const parsed = StoreReviews.safeParse(out.data);
    return parsed.success ? parsed.data : null;
  };
}

function reviewPhotoReader(runtime: () => Runtime): (place: { subAccountId: string; accountId: string; projectId: string }, productId: string, reviewId: string) => Promise<{ contentBase64: string } | null> {
  return async (place, productId, reviewId) => {
    const out = await runtime().run('sites.store.review-photo', { projectId: place.projectId, productId, reviewId }, {
      tenant: { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'system', id: 'sites.store' }, permissionVersion: 1 },
      surface: 'workflow',
    });
    const photo = out.ok ? (out.data as { contentBase64?: unknown }).contentBase64 : undefined;
    return typeof photo === 'string' ? { contentBase64: photo } : null;
  };
}

function reviewWidgetReader(runtime: () => Runtime): ReviewWidgetReader {
  return async (place, token) => {
    const out = await runtime().run('review-widgets.embed', { widget: token }, {
      tenant: { accountId: place.accountId, subAccountId: place.subAccountId, principal: { kind: 'system', id: 'sites.reviews' }, permissionVersion: 1 },
      surface: 'workflow',
    });
    return out.ok ? out.data : null;
  };
}

export { cloudflareEdge, type EdgeProvider } from '@mados/edge';
export type { LiveRooms } from '@mados/rooms';
export type { GitProvider, GitSetup, GitSignIn, RepositoryShape } from './git.ts';
export { GIT_CALLBACK_PATH } from './git.ts';
export { REVIEW_PATHS } from './review-embed.ts';
export { TRACK_PATHS } from './embed.ts';
export { sitesPortalDomains, type PortalDomain } from './tools/domains.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
