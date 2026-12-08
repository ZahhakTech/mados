// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Network } from '@mados/code-runtime';
import type { TenantDatabase } from '@mados/db';
import type { SendProvider } from '@mados/engine';
import type { FilePut } from '@mados/record-core';
import type pg from 'pg';
import type { AdNetwork, ReviewSite, SocialNetwork, SocialNetworkShape } from '../providers.ts';
import { googleAds, type GoogleAdsApp } from './google-ads.ts';
import { metaAds, type MetaAdsApp } from './meta-ads.ts';
import { createComments } from './comments.ts';
import { facebook } from './facebook.ts';
import { googleBusiness } from './google-business.ts';
import { googleProfile } from './google-profile.ts';
import { googleReviews } from './google-reviews.ts';
import { createKeeper } from './grants.ts';
import { instagram } from './instagram.ts';
import { linkedin } from './linkedin.ts';
import { pinterest } from './pinterest.ts';
import { threads } from './threads.ts';
import { tiktok } from './tiktok.ts';
import { x } from './x.ts';
import { youtube } from './youtube.ts';
import type { AppCredentials, LiveNetwork } from './live.ts';
import { accountReferences, referenceHolders, socialProvider } from './provider.ts';
import { SOCIAL_SEND_SEAM, relaySocialNetwork, relaySocialSend, socialEither, socialNetworkName, socialSeam } from './relay.ts';
import { stagesOn } from './stages.ts';
import { imageVariants, type FileLinkIssuer } from './variants.ts';
import { createSignIn, relayAuthorize, type SignInConfirmation } from '@mados/networks';
import { handleOf, relaySignIn, type RelayConnector } from '@mados/relay';

export const CALLBACK_PATH = '/social/callback/:network';
export type { AppCredentials } from './live.ts';

export interface SocialApps {
  facebook?: AppCredentials;
  googleBusiness?: AppCredentials;
  instagram?: AppCredentials;
  linkedin?: AppCredentials;
  linkedinPages?: AppCredentials;
  pinterest?: AppCredentials;
  threads?: AppCredentials;
  tiktok?: AppCredentials;
  x?: AppCredentials;
  youtube?: AppCredentials;
}

export function socialAppsFromEnv(env: Readonly<Record<string, string | undefined>>): SocialApps {
  const pair = (id: string, secret: string, comments?: string): AppCredentials | undefined => {
    const clientId = env[id]?.trim();
    const clientSecret = env[secret]?.trim();
    const commenting = comments === undefined ? {} : env[comments]?.trim().toLowerCase() === 'on' ? { comments: true } : {};
    return clientId && clientSecret ? { clientId, clientSecret, ...commenting } : undefined;
  };
  const apps: SocialApps = {};
  const fb = pair('MADOS_FACEBOOK_APP_ID', 'MADOS_FACEBOOK_APP_SECRET', 'MADOS_FACEBOOK_COMMENTS');
  if (fb) apps.facebook = fb;
  const th = pair('MADOS_THREADS_APP_ID', 'MADOS_THREADS_APP_SECRET');
  if (th) apps.threads = th;
  const li = pair('MADOS_LINKEDIN_CLIENT_ID', 'MADOS_LINKEDIN_CLIENT_SECRET');
  if (li) apps.linkedin = li;
  const lp = pair('MADOS_LINKEDIN_PAGES_CLIENT_ID', 'MADOS_LINKEDIN_PAGES_CLIENT_SECRET');
  if (lp) apps.linkedinPages = lp;
  const pn = pair('MADOS_PINTEREST_APP_ID', 'MADOS_PINTEREST_APP_SECRET');
  if (pn) apps.pinterest = pn;
  const gb = pair('MADOS_GOOGLE_BUSINESS_CLIENT_ID', 'MADOS_GOOGLE_BUSINESS_CLIENT_SECRET');
  if (gb) apps.googleBusiness = gb;
  const ig = pair('MADOS_INSTAGRAM_CLIENT_ID', 'MADOS_INSTAGRAM_CLIENT_SECRET', 'MADOS_INSTAGRAM_COMMENTS');
  if (ig) apps.instagram = ig;
  const tt = pair('MADOS_TIKTOK_CLIENT_KEY', 'MADOS_TIKTOK_CLIENT_SECRET');
  if (tt) apps.tiktok = tt;
  const xa = pair('MADOS_X_CLIENT_ID', 'MADOS_X_CLIENT_SECRET');
  if (xa) apps.x = xa;
  const yt = pair('MADOS_YOUTUBE_CLIENT_ID', 'MADOS_YOUTUBE_CLIENT_SECRET', 'MADOS_YOUTUBE_COMMENTS');
  if (yt) apps.youtube = yt;
  return apps;
}

export function socialAvailabilityFromEnv(env: Readonly<Record<string, string | undefined>>): readonly string[] | null {
  const names = (env['MADOS_SOCIAL_NETWORKS'] ?? '')
    .split(/[\s,;]+/)
    .map((n) => n.toLowerCase())
    .filter((n) => n !== '');
  if (names.length === 0) return null;
  if (!names.every((n) => /^[a-z0-9-]{1,63}$/.test(n))) return [];
  return [...new Set(names)];
}

export interface AdApps {
  meta?: MetaAdsApp;
  google?: GoogleAdsApp;
}

export function adAppsFromEnv(env: Readonly<Record<string, string | undefined>>): AdApps {
  const value = (key: string) => env[key]?.trim() || undefined;
  const createPaused = value('MADOS_ADS_CREATE_PAUSED')?.toLowerCase() !== 'off';
  const apps: AdApps = {};
  const metaId = value('MADOS_META_ADS_APP_ID');
  const metaSecret = value('MADOS_META_ADS_APP_SECRET');
  const configId = value('MADOS_META_ADS_CONFIG_ID');
  if (metaId && metaSecret) apps.meta = { clientId: metaId, clientSecret: metaSecret, sharedMessagingApp: metaId === (value('MADOS_META_APP_ID') ?? value('MADOS_FACEBOOK_APP_ID')), createPaused, ...(configId ? { configId } : {}) };
  const googleId = value('MADOS_GOOGLE_ADS_CLIENT_ID');
  const googleSecret = value('MADOS_GOOGLE_ADS_CLIENT_SECRET');
  const loginCustomerId = value('MADOS_GOOGLE_ADS_LOGIN_CUSTOMER_ID')?.replace(/-/g, '');
  const managerId = loginCustomerId !== undefined && /^\d{10}$/.test(loginCustomerId) ? loginCustomerId : undefined;
  if (googleId && googleSecret) apps.google = { clientId: googleId, clientSecret: googleSecret, createPaused, ...(managerId ? { loginCustomerId: managerId } : {}) };
  return apps;
}

export interface LiveSocialOptions {
  apps: SocialApps;
  adApps?: AdApps;
  system: pg.Pool;
  db: TenantDatabase;
  side: TenantDatabase;
  network: Network;
  signInKey: Buffer;
  signInConfirmation: SignInConfirmation | null;
  hookBase: string;
  verifiedMedia?: readonly string[];
  now: () => number;
  onError?: (error: unknown) => void;
  files?: FilePut;
  links?: FileLinkIssuer;
  relay?: { connector: RelayConnector; serves(seam: string): boolean };
}

export interface LiveSocial {
  networks: readonly SocialNetwork[];
  known: readonly SocialNetworkShape[];
  ads: readonly AdNetwork[];
  reviewSites: readonly ReviewSite[];
  offered(): readonly SocialNetwork[];
  get(name: string): SocialNetwork | undefined;
  provider: SendProvider;
  callback(request: Request): Promise<Response>;
}

export function liveSocial(options: LiveSocialOptions): LiveSocial {
  const keeper = createKeeper({ system: options.system, db: options.side, now: options.now, ...(options.onError ? { onError: options.onError } : {}) });
  const signIn = createSignIn({ key: options.signInKey, hookBase: options.hookBase, now: options.now, confirmation: options.signInConfirmation });
  const variants = options.files && options.links ? imageVariants({ network: options.network, db: options.db, files: options.files, links: options.links }) : undefined;
  const deps = { network: options.network, keeper, signIn, stages: stagesOn(options.system), now: options.now, ...(variants ? { variants } : {}) };
  const none: AppCredentials = { clientId: '', clientSecret: '' };
  const known = [
    facebook(none, deps),
    googleBusiness(none, deps),
    instagram(none, deps),
    linkedin(none, deps, { pages: false }),
    linkedin(none, deps, { pages: true }),
    pinterest(none, deps),
    threads(none, deps),
    tiktok(none, deps, {}),
    x(none, deps),
    youtube(none, deps),
  ].map((n): SocialNetworkShape => ({ name: n.name, label: n.label, kind: n.kind }));
  const live: LiveNetwork[] = [];
  if (options.apps.facebook) live.push(facebook(options.apps.facebook, deps));
  if (options.apps.googleBusiness) live.push(googleBusiness(options.apps.googleBusiness, deps));
  if (options.apps.instagram) live.push(instagram(options.apps.instagram, deps, { facebook: options.apps.facebook ?? null }));
  const linked: LiveNetwork[] = !options.apps.instagram && options.apps.facebook ? [instagram(none, deps, { facebook: options.apps.facebook })] : [];
  if (options.apps.linkedin) live.push(linkedin(options.apps.linkedin, deps, { pages: false }));
  if (options.apps.linkedinPages) live.push(linkedin(options.apps.linkedinPages, deps, { pages: true }));
  if (options.apps.pinterest) live.push(pinterest(options.apps.pinterest, deps));
  if (options.apps.threads) live.push(threads(options.apps.threads, deps));
  if (options.apps.tiktok) live.push(tiktok(options.apps.tiktok, deps, options.verifiedMedia === undefined ? {} : { verifiedMedia: options.verifiedMedia }));
  if (options.apps.x) live.push(x(options.apps.x, deps));
  if (options.apps.youtube) live.push(youtube(options.apps.youtube, deps));
  const adDeps = { network: options.network, keeper, signIn, now: options.now };
  const ads: AdNetwork[] = [];
  if (options.adApps?.meta) ads.push(metaAds(options.adApps.meta, adDeps, options.onError ? { onError: options.onError } : {}));
  if (options.adApps?.google) ads.push(googleAds(options.adApps.google, adDeps));
  const reviewSites: ReviewSite[] = [];
  if (options.apps.googleBusiness) {
    const google = googleReviews(options.apps.googleBusiness, adDeps);
    reviewSites.push({ ...google, profile: googleProfile(google.locations) });
  }
  const comments = createComments({ system: options.system, keeper, ...(options.onError ? { onError: options.onError } : {}) });
  const networks = live.map((n) => comments.wrap(n));
  const own = socialProvider({ system: options.system, db: options.db, keeper, networks: [...live, ...linked], now: options.now, comments, ...(options.onError ? { onError: options.onError } : {}) });
  const { relay } = options;
  const ownByName = new Map(networks.map((n) => [n.name, n]));
  const linkedByName = new Map(linked.map((n) => [n.name, comments.wrap(n)]));
  const portOf = (name: string): SocialNetwork | undefined => ownByName.get(name) ?? linkedByName.get(name);
  if (!relay) return { networks, known, ads, reviewSites, offered: () => networks, get: portOf, provider: own, callback: (request) => signIn.callback(request) };

  const asked = relaySignIn(relay.connector);
  const ended = (handle: string) => asked.status({ handle }).then((status) => status.state === 'ended');
  const holders = referenceHolders(options.system, options.db);
  const shapes: LiveNetwork[] = [
    facebook(options.apps.facebook ?? none, deps),
    instagram(options.apps.instagram ?? none, deps),
    pinterest(options.apps.pinterest ?? none, deps),
    threads(options.apps.threads ?? none, deps),
    tiktok(options.apps.tiktok ?? none, deps, options.verifiedMedia === undefined ? {} : { verifiedMedia: options.verifiedMedia }),
  ];
  const relayed = new Map(
    shapes.map((shape) => [
      shape.name,
      relaySocialNetwork(relay.connector, shape, {
        signIn: {
          authorize: (place, origin) => relayAuthorize(asked, signIn, { place, network: socialNetworkName(shape.name), callback: shape.name, origin }),
          checkState: (state, place) => signIn.check(state, place, shape.name),
        },
        relay: { finish: (code, state) => asked.finish({ code, state }), disconnect: (handle) => asked.disconnect({ handle }), ended, holders },
      }),
    ]),
  );
  const serves = (name: string) => relay.serves(socialSeam(name).name);
  const get = (name: string): SocialNetwork | undefined => {
    const through = relayed.get(name);
    return through ? socialEither(portOf(name), through, serves(name)) : portOf(name);
  };
  const references = accountReferences(options.system, options.db);
  const through = relaySocialSend(relay.connector, { handle: async (subAccountId, network, ref) => (await references(subAccountId, network, ref))?.reference ?? null });
  return {
    networks,
    known,
    ads,
    reviewSites,
    offered: () => [...networks.filter((n) => !relayed.has(n.name)), ...[...relayed.keys()].filter((name) => serves(name) || ownByName.has(name)).flatMap((name) => get(name) ?? [])],
    get,
    provider: {
      ...own,
      async send(request, sendOptions) {
        let network: unknown;
        try {
          ({ network } = JSON.parse(request.body) as { network?: unknown });
        } catch {
        }
        const kept = typeof network === 'string' && relayed.has(network) && request.subAccountId !== undefined && request.account !== undefined ? await references(request.subAccountId, network, request.account) : null;
        return handleOf(kept?.reference) !== null ? through.send(request, sendOptions) : own.send(request, sendOptions);
      },
      async lookup(ref) {
        const found = await own.lookup(ref);
        return found === false && relay.serves(SOCIAL_SEND_SEAM.name) ? through.lookup(ref) : found;
      },
    },
    callback: (request) => signIn.callback(request),
  };
}
