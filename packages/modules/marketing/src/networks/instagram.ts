// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appSecretProof } from '@mados/networks';
import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type Grant, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, pause, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, graphNext, pagedPosts, readToOf, RESTAGE, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';

const NAME = 'instagram';
const LABEL = 'Instagram';
const SCOPES = ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights'];
const DAY_MS = 86_400_000;
const POLL_MS = 15_000;
const INSIGHTS = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'] as const;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_BYTES = 40 * 1024 * 1024;
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;

interface Staged {
  container: string;
}

interface Route {
  graph: string;
  http: (c: Call) => Promise<Answer>;
  credentials(token: string): Record<string, string>;
}

export function facebookTokens(tokens: Tokens): boolean {
  return Object.keys(tokens.extra ?? {}).some((key) => key.startsWith('page:'));
}

export function linkedPageToken(tokens: Tokens, ref: string): string | undefined {
  const page = tokens.extra?.[`ig:${ref}`];
  return page === undefined ? undefined : tokens.extra?.[`page:${page}`];
}

interface Options {
  shareToFeed?: boolean;
  coverUrl?: string;
  thumbOffset?: number;
  altText?: string;
  locationId?: string;
  collaborators?: string[];
  userTags?: { username: string; x?: number; y?: number }[];
  audioName?: string;
}

function listOf(value: unknown): string[] {
  const items = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return items.filter((c): c is string => typeof c === 'string' && c.trim() !== '').map((c) => c.trim().replace(/^@/, ''));
}

function readOptions(raw: Readonly<Record<string, unknown>> | undefined, shape: { singleImage: boolean; singleVideo: boolean; carousel: boolean }): { options: Options; problems: { key: string; message: string }[] } {
  const o = raw ?? {};
  const out: Options = {};
  const problems: { key: string; message: string }[] = [];
  const bad = (key: string, message: string) => problems.push({ key, message: `${LABEL}: ${message}` });
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  if (o['shareToFeed'] !== undefined && o['shareToFeed'] !== null) {
    if (typeof o['shareToFeed'] !== 'boolean') bad('shareToFeed', 'shareToFeed is true or false.');
    else if (!shape.singleVideo) bad('shareToFeed', 'Sharing to the feed is for a Reel (one video) only.');
    else out.shareToFeed = o['shareToFeed'];
  }
  const cover = text(o['coverUrl']);
  if (cover !== undefined) {
    if (!/^https:\/\//.test(cover)) bad('coverUrl', 'The cover is an https address.');
    else if (!shape.singleVideo) bad('coverUrl', 'A cover is for a Reel (one video) only.');
    else out.coverUrl = cover;
  }
  if (o['thumbOffset'] !== undefined && o['thumbOffset'] !== null) {
    const t = o['thumbOffset'];
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 0) bad('thumbOffset', 'The thumbnail offset is a whole number of milliseconds.');
    else if (!shape.singleVideo) bad('thumbOffset', 'A thumbnail offset is for a Reel (one video) only.');
    else out.thumbOffset = t;
  }
  const audio = text(o['audioName']);
  if (audio !== undefined) {
    if (!shape.singleVideo) bad('audioName', "A Reel's audio name is for a Reel (one video) only.");
    else out.audioName = audio;
  }
  const alt = text(o['altText']);
  if (alt !== undefined) {
    if (alt.length > 1000) bad('altText', 'Alt text is at most 1000 characters.');
    else if (!shape.singleImage) bad('altText', 'Alt text is for a post of one image only.');
    else out.altText = alt;
  }
  const location = text(o['locationId']);
  if (location !== undefined) out.locationId = location;
  const collaborators = listOf(o['collaborators']);
  if (collaborators.length > 3) bad('collaborators', 'Instagram takes at most 3 collaborators.');
  else if (collaborators.length > 0) out.collaborators = collaborators;
  const tags = listOf(o['userTags']);
  if (tags.length > 0) {
    if (shape.carousel) bad('userTags', 'People tags are not taken on a carousel.');
    else if (tags.length > 20) bad('userTags', 'Instagram takes at most 20 people tags.');
    else out.userTags = tags.map((username) => ({ username, x: 0.5, y: 0.5 }));
  }
  return { options: out, problems };
}

function imageType(name: string, url: string): 'jpeg' | 'other' | null {
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1] ?? '').toLowerCase();
  if (ext === '') return null;
  return ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : 'other';
}

export function instagram(app: AppCredentials, deps: AdapterDeps, options: { version?: string; facebook?: AppCredentials | null } = {}): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const version = options.version ?? 'v24.0';
  const graph = `https://graph.instagram.com/${version}`;
  const http = callerFor(deps.network, ['graph.instagram.com', 'api.instagram.com']);
  const fbApp = options.facebook ?? null;
  const viaLogin: Route = { graph, http, credentials: (token) => ({ access_token: token }) };
  const viaFacebook: Route | null =
    fbApp === null
      ? null
      : { graph: `https://graph.facebook.com/${version}`, http: callerFor(deps.network, ['graph.facebook.com']), credentials: (token) => ({ access_token: token, appsecret_proof: appSecretProof(fbApp.clientSecret, token) }) };

  function routeOf(tokens: Tokens, ref: string): { route: Route; token: string; facebook: boolean } {
    if (!facebookTokens(tokens)) return { route: viaLogin, token: tokens.access, facebook: false };
    const token = linkedPageToken(tokens, ref);
    if (viaFacebook === null) throw new Trouble('revoked', `This server has no Facebook app to post to ${LABEL} through. Connect the account with Instagram's own sign-in.`);
    if (token === undefined) throw new Trouble('revoked', `The Facebook sign-in here no longer covers this ${LABEL} account: link it to a Page and connect the Page again.`);
    return { route: viaFacebook, token, facebook: true };
  }

  function failure(answer: Answer, what: string): Trouble {
    const e = obj(obj(answer.json())['error']);
    const code = num(e['code']);
    const sub = num(e['error_subcode']);
    const said = str(e['error_user_msg']) ?? str(e['message']) ?? `answered ${answer.status}`;
    const reason = `${LABEL} refused ${what}: ${said}`;
    const extra = { code: code === undefined ? String(answer.status) : String(code), retryAfterSeconds: retryAfter(answer) };
    if (code === 190 || (code === 102 && sub !== undefined)) return new Trouble('revoked', `${LABEL} no longer accepts this account's sign-in (${said}). Connect it again.`, extra);
    if (code !== undefined && [4, 17, 32, 613].includes(code)) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 900 });
    if (code === 9007 || code === 1 || code === 2) return new Trouble('unavailable', reason, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 30 });
    if (code === 24 || code === 803) return new Trouble('gone', reason, extra);
    if (code === undefined) return new Trouble(kindOfStatus(answer.status), reason, extra);
    return new Trouble('refused', reason, extra);
  }

  async function call(c: Call, what: string, route: Route = viaLogin): Promise<Record<string, unknown>> {
    const answer = await route.http(c);
    const body = obj(answer.json());
    if (answer.status >= 200 && answer.status < 300 && body['error'] === undefined) return body;
    throw failure(answer, what);
  }

  const get = (path: string, token: string, query: Record<string, string>, what: string, route: Route = viaLogin, timeoutMs?: number) =>
    call({ method: 'GET', url: `${route.graph}${path}?${new URLSearchParams({ ...query, ...route.credentials(token) }).toString()}`, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what, route);
  const post = (path: string, token: string, form: Record<string, string>, what: string, timeoutMs?: number, route: Route = viaLogin) =>
    call({ method: 'POST', url: `${route.graph}${path}`, form: { ...form, ...route.credentials(token) }, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what, route);

  const policy: RefreshPolicy = {
    label: LABEL,
    app: null,
    due: (tokens, at) => !facebookTokens(tokens) && tokens.expiresAt !== null && tokens.expiresAt - at < 7 * DAY_MS,
    async refresh(tokens) {
      const got = await call(
        { method: 'GET', url: `https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: tokens.access }).toString()}` },
        'renewing the sign-in',
      );
      const access = str(got['access_token']);
      const seconds = num(got['expires_in']);
      if (access === undefined || seconds === undefined) throw new Trouble('unavailable', `${LABEL} renewed the sign-in without a token.`);
      const at = now() + seconds * 1000;
      return { access, refresh: null, expiresAt: at, refreshExpiresAt: at };
    },
  };

  async function tokensOf(token: string): Promise<{ grant: Grant; tokens: Tokens }> {
    const got = await keeper.tokens(token, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got;
  }

  async function ready(route: Route, token: string, container: string, signal: AbortSignal, first = 3_000): Promise<void> {
    let wait = first;
    for (;;) {
      await pause(wait, signal);
      const status = await get(`/${container}`, token, { fields: 'status_code,status' }, "checking the post's media", route);
      const code = str(status['status_code']);
      if (code === 'FINISHED' || code === 'PUBLISHED') return;
      if (code === 'ERROR' || code === 'EXPIRED') throw new Trouble('refused', `${LABEL} could not take the post's media: ${str(status['status']) ?? code}.`, { code: `container-${code.toLowerCase()}` });
      wait = POLL_MS;
    }
  }

  const postId = (id: string, permalink: string | undefined): string => {
    const m = permalink === undefined ? null : /instagram\.com\/(p|reel|tv)\/([A-Za-z0-9_-]+)/.exec(permalink);
    return m ? `${id}~${m[1] === 'tv' ? 'p' : m[1]}/${m[2]}` : id;
  };

  async function recentPage(route: Route, token: string, ref: string, limit: number, cursor: string | null): Promise<PostsPage> {
    const got = await get(`/${ref}/media`, token, { fields: 'id,caption,permalink,timestamp,like_count,comments_count,media_type,media_product_type', limit: String(limit), ...(cursor === null ? {} : { after: cursor }) }, "reading the account's posts", route);
    return { items: Array.isArray(got['data']) ? got['data'].map(obj) : [], next: graphNext(got) };
  }

  async function recent(route: Route, token: string, ref: string, limit: number): Promise<Record<string, unknown>[]> {
    return (await recentPage(route, token, ref, limit, null)).items;
  }

  const linkedOnly = app.clientId === '' && fbApp !== null;

  return {
    name: NAME,
    label: LABEL,
    kind: 'profile',
    signInUrl: 'https://api.instagram.com/oauth/authorize',
    ...(linkedOnly ? { connectsThrough: 'Facebook' } : {}),
    rules: { maxText: 2200, maxImages: 10, maxVideos: 10, maxVideoSeconds: 15 * 60, maxBytes: null, needsMedia: true, firstComment: app.comments === true },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: ['impressions', 'reach', 'engagement', 'likes', 'comments', 'shares'],
    competitors: false,
    policy,
    ...(linkedOnly
      ? {}
      : {
          signIn: {
            authorize(place, origin) {
              const state = signIn.state(place, NAME, origin);
              const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), response_type: 'code', scope: [...SCOPES, ...(app.comments === true ? ['instagram_business_manage_comments'] : [])].join(','), state });
              return `https://api.instagram.com/oauth/authorize?${query.toString()}`;
            },
            checkState: (state, place) => signIn.check(state, place, NAME),
          },
        }),

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const total = version.media.length;
      if (total > 10) problems.push({ field: 'media', message: `${LABEL} takes at most 10 items in one post.` });
      for (const m of version.media) {
        const what = m.name || 'A file';
        if (m.kind === 'image') {
          if (!deps.variants && imageType(m.name, m.url) === 'other') problems.push({ field: 'media', message: `${LABEL} takes JPEG images only; ${what} is not one.` });
          if (m.bytes !== null && m.bytes > (deps.variants ? MAX_SOURCE_BYTES : MAX_IMAGE_BYTES)) problems.push({ field: 'media', message: `${LABEL} takes images up to ${deps.variants ? 40 : 8} MB; ${what} is larger.` });
        } else {
          if (m.bytes !== null && m.bytes > MAX_VIDEO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes videos up to 1 GB; ${what} is larger.` });
          if (m.seconds !== null && m.seconds < 3) problems.push({ field: 'media', message: `${LABEL} takes videos of at least 3 seconds; ${what} is shorter.` });
        }
      }
      const hashtags = version.text.match(/(^|\s)#[\p{L}\p{N}_]+/gu)?.length ?? 0;
      const mentions = version.text.match(/(^|\s)@[A-Za-z0-9._]+/g)?.length ?? 0;
      if (hashtags > 30) problems.push({ field: 'text', message: `${LABEL} takes at most 30 hashtags; this version has ${hashtags}.` });
      if (mentions > 20) problems.push({ field: 'text', message: `${LABEL} takes at most 20 mentions; this version has ${mentions}.` });
      const carousel = total > 1;
      const shape = { singleImage: total === 1 && version.media[0]?.kind === 'image', singleVideo: total === 1 && version.media[0]?.kind === 'video', carousel };
      for (const p of readOptions(version.options, shape).problems) problems.push({ field: 'options', key: p.key, message: p.message });
      return problems;
    },

    async connect(code, context) {
      if (linkedOnly) return { ok: false, reason: `${LABEL} accounts connect here through Facebook: connect the Facebook Page the account is linked to.` };
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const exchanged = await call(
          {
            method: 'POST',
            url: 'https://api.instagram.com/oauth/access_token',
            form: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code', redirect_uri: signIn.redirectUri(NAME), code: code.replace(/#_$/, '') },
            timeoutMs: 30_000,
          },
          'the sign-in',
        );
        const first = Array.isArray(exchanged['data']) ? obj(exchanged['data'][0]) : exchanged;
        const short = str(first['access_token']);
        if (short === undefined) return { ok: false, reason: `${LABEL} handed back no token.` };
        const granted = Array.isArray(first['permissions']) ? first['permissions'].filter((p): p is string => typeof p === 'string') : typeof first['permissions'] === 'string' ? first['permissions'].split(',') : SCOPES;
        const long = await call(
          { method: 'GET', url: `https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: app.clientSecret, access_token: short }).toString()}`, timeoutMs: 30_000 },
          'the long-lived sign-in',
        );
        const access = str(long['access_token']);
        const seconds = num(long['expires_in']);
        if (access === undefined || seconds === undefined) return { ok: false, reason: `${LABEL} handed back no long-lived token.` };
        const me = await get('/me', access, { fields: 'user_id,id,username,name' }, "reading the account's profile");
        const ref = str(me['user_id']) ?? (typeof me['user_id'] === 'number' ? String(me['user_id']) : undefined) ?? str(me['id']);
        const username = str(me['username']);
        if (ref === undefined || username === undefined) return { ok: false, reason: `${LABEL} did not say which account signed in.` };
        const rights = ['read', ...(granted.includes('instagram_business_content_publish') ? ['publish'] : [])];
        const accounts = [{ ref, name: `@${username}` }];
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const at = now() + seconds * 1000;
        const token = await keeper.keep(context.place, { network: NAME, subject: ref, refs: [ref], tokens: { access, refresh: null, expiresAt: at, refreshExpiresAt: at }, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    remove: () => Promise.resolve({ ok: false, reason: `${LABEL} does not let apps delete posts; delete it in the Instagram app.` }),

    async posts(token, ref, since) {
      try {
        const { route, token: access } = routeOf((await tokensOf(token)).tokens, ref);
        const media = await pagedPosts((cursor) => recentPage(route, access, ref, 20, cursor), 20, (m) => str(m['id']), (m) => Date.parse(str(m['timestamp']) ?? ''), since);
        const out: NetworkPost[] = [];
        for (const m of media.items) {
          const id = str(m['id']);
          if (id === undefined) continue;
          const permalink = str(m['permalink']);
          const publishedAt = str(m['timestamp']) ?? new Date(now()).toISOString();
          const figures: Record<string, number> = {};
          const likes = num(m['like_count']);
          const comments = num(m['comments_count']);
          if (likes !== undefined) figures['likes'] = likes;
          if (comments !== undefined) figures['comments'] = comments;
          if (now() - Date.parse(publishedAt) < 30 * DAY_MS) {
            try {
              const got = await get(`/${id}/insights`, access, { metric: INSIGHTS.join(',') }, "reading a post's figures", route);
              const values = new Map<string, number>();
              for (const entry of Array.isArray(got['data']) ? got['data'].map(obj) : []) {
                const name = str(entry['name']);
                const total = num(obj(entry['total_value'])['value']);
                const first = Array.isArray(entry['values']) ? num(obj(entry['values'][0])['value']) : undefined;
                const value = total ?? first;
                if (name !== undefined && value !== undefined) values.set(name, value);
              }
              const put = (to: string, from: string) => {
                const v = values.get(from);
                if (v !== undefined) figures[to] = v;
              };
              put('impressions', 'views');
              put('reach', 'reach');
              put('likes', 'likes');
              put('comments', 'comments');
              put('shares', 'shares');
              put('saved', 'saved');
              put('engagement', 'total_interactions');
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          out.push({ id: postId(id, permalink), sentAs: id, text: str(m['caption']) ?? '', url: permalink ?? 'https://www.instagram.com/', publishedAt, figures });
        }
        return { ok: true, posts: out, ...readToOf(out, media.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl(_ref, id) {
      const path = id.split('~')[1];
      return path === undefined ? 'https://www.instagram.com/' : `https://www.instagram.com/${path}/`;
    },

    revoke: (token) =>
      keeper.release(token, async (tokens) => {
        if (!facebookTokens(tokens) || viaFacebook === null) return;
        const answer = await viaFacebook.http({ method: 'DELETE', url: `${viaFacebook.graph}/me/permissions?${new URLSearchParams(viaFacebook.credentials(tokens.access)).toString()}`, timeoutMs: 15_000 });
        if (answer.status >= 400 && failure(answer, 'giving back the sign-in').kind !== 'revoked') throw failure(answer, 'giving back the sign-in');
      }),

    stageSeconds(payload) {
      const videos = payload.media.filter((m) => m.kind === 'video').length;
      return payload.media.length > 1 ? 15 * payload.media.length : videos > 0 ? 45 : 10;
    },

    async stage(access: Access, ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      const { route, token } = routeOf(await access.renew(), ref);
      const images = payload.media.filter((m) => m.kind === 'image');
      const videos = payload.media.filter((m) => m.kind === 'video');
      const carousel = payload.media.length > 1;
      const read = readOptions(payload.options, { singleImage: images.length === 1 && !carousel, singleVideo: videos.length === 1 && !carousel, carousel });
      if (read.problems.length > 0) throw new Trouble('refused', read.problems.map((p) => p.message).join(' '));
      const opts = read.options;
      if (payload.media.length === 0) throw new Trouble('refused', `${LABEL} needs an image or a video.`);
      const limit = await get(`/${ref}/content_publishing_limit`, token, { fields: 'quota_usage,config' }, 'reading the daily posting limit', route);
      const quota = obj(Array.isArray(limit['data']) ? limit['data'][0] : undefined);
      const used = num(quota['quota_usage']);
      const total = num(obj(quota['config'])['quota_total']);
      if (used !== undefined && total !== undefined && used >= total) {
        throw new Trouble('throttled', `${LABEL} allows ${total} posts a day for this account, and they are used; it goes once the day's count allows.`, { retryAfterSeconds: 3600 });
      }
      const media = deps.variants
        ? await Promise.all(payload.media.map(async (m) => (m.kind === 'image' && deps.variants ? { ...m, url: await deps.variants.jpeg(access.grant.place, m.url, { maxBytes: MAX_IMAGE_BYTES }) } : m)))
        : payload.media;
      const caption = cut(payload.text, 2200);
      const shared: Record<string, string> = {
        ...(opts.collaborators ? { collaborators: JSON.stringify(opts.collaborators) } : {}),
        ...(opts.locationId ? { location_id: opts.locationId } : {}),
      };
      const tags = opts.userTags ? { user_tags: JSON.stringify(opts.userTags) } : {};
      if (!carousel) {
        const item = media[0];
        if (!item) throw new Trouble('refused', `${LABEL} needs an image or a video.`);
        const form: Record<string, string> =
          item.kind === 'image'
            ? { image_url: item.url, caption, ...shared, ...tags, ...(opts.altText ? { alt_text: opts.altText } : {}) }
            : {
                media_type: 'REELS',
                video_url: item.url,
                caption,
                ...shared,
                ...tags,
                ...(opts.shareToFeed === undefined ? {} : { share_to_feed: opts.shareToFeed ? 'true' : 'false' }),
                ...(opts.coverUrl ? { cover_url: opts.coverUrl } : {}),
                ...(opts.thumbOffset === undefined ? {} : { thumb_offset: String(opts.thumbOffset) }),
                ...(opts.audioName ? { audio_name: opts.audioName } : {}),
              };
        const made = await post(`/${ref}/media`, token, form, "the post's media", undefined, route);
        const container = str(made['id']);
        if (container === undefined) throw new Trouble('unavailable', `${LABEL} made no container for the post.`);
        await ready(route, token, container, signal, item.kind === 'image' ? 3_000 : 10_000);
        return { container };
      }
      const children: string[] = [];
      for (const item of media) {
        const made = await post(`/${ref}/media`, token, item.kind === 'image' ? { image_url: item.url, is_carousel_item: 'true' } : { media_type: 'VIDEO', video_url: item.url, is_carousel_item: 'true' }, "a carousel item's media", undefined, route);
        const child = str(made['id']);
        if (child === undefined) throw new Trouble('unavailable', `${LABEL} made no container for a carousel item.`);
        await ready(route, token, child, signal, item.kind === 'image' ? 3_000 : 10_000);
        children.push(child);
      }
      const made = await post(`/${ref}/media`, token, { media_type: 'CAROUSEL', children: children.join(','), caption, ...shared }, 'the carousel', undefined, route);
      const container = str(made['id']);
      if (container === undefined) throw new Trouble('unavailable', `${LABEL} made no container for the carousel.`);
      await ready(route, token, container, signal);
      return { container };
    },

    async commit(access, ref, staged, _payload, context) {
      const { route, token } = routeOf(access.tokens, ref);
      await context.remember({ container: staged.container });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      let published: Record<string, unknown>;
      try {
        published = await post(`/${ref}/media_publish`, token, { creation_id: staged.container }, 'publishing the post', 10_000, route);
      } catch (error) {
        if (error instanceof Trouble && /expired/i.test(error.message)) throw new Trouble('unavailable', error.message, { code: RESTAGE });
        return { result: afterWrite(error) };
      }
      const id = str(published['id']);
      if (id === undefined) return { result: { status: 'sent' } };
      let permalink: string | undefined;
      try {
        permalink = str((await get(`/${id}`, token, { fields: 'permalink' }, "reading the post's link", route, 800))['permalink']);
      } catch {
        permalink = undefined;
      }
      return { result: { status: 'sent', providerId: postId(id, permalink) } };
    },

    ...(app.comments === true
      ? {
          async comment(access: Access, ref: string, postId: string, text: string) {
            if (routeOf(access.tokens, ref).facebook) throw new Trouble('refused', `An ${LABEL} account connected through Facebook takes no first comment here: connect it with Instagram's own sign-in for that.`);
            const made = await post(`/${postId.split('~')[0] ?? postId}/comments`, access.tokens.access, { message: cut(text, 2200) }, 'the first comment', 15_000);
            const id = str(made['id']);
            if (id === undefined) throw new Unreached(`${LABEL} named no comment for it.`, false);
            return { id };
          },
        }
      : {}),

    async find(access, ref, state, payload, since) {
      try {
        const { route, token } = routeOf(access.tokens, ref);
        const container = str(state['container']);
        if (container !== undefined) {
          const status = str((await get(`/${container}`, token, { fields: 'status_code' }, "checking the post's media", route))['status_code']);
          if (status !== 'PUBLISHED') return false;
        }
        const text = payload?.text.trim() ?? null;
        for (const m of await recent(route, token, ref, 10)) {
          const at = Date.parse(str(m['timestamp']) ?? '');
          const id = str(m['id']);
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || (str(m['caption']) ?? '').trim() === text) return { providerId: postId(id, str(m['permalink'])) };
        }
        return container !== undefined;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
