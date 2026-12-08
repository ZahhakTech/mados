// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes } from 'node:crypto';
import { fakeGoogleAds } from './fakes-google-ads.ts';
import type { FakeHttp, HttpAnswer } from './fakes-http.ts';

export const MEDIA_HOST = 'media.example';
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DQAMIMMAYAOOgF/REzMMkAAAAASUVORK5CYII=';
const TINY_JPEG =
  '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKQAI2f/2Q==';
function pictureBytes(type: string, bytes: number): Uint8Array | null {
  const image = type === 'image/jpeg' ? TINY_JPEG : type === 'image/png' ? TINY_PNG : null;
  if (image === null) return null;
  const head = Buffer.from(image, 'base64');
  return head.length >= bytes ? head : Buffer.concat([head, Buffer.alloc(bytes - head.length)]);
}

interface Post {
  id: string;
  caption: string;
  permalink: string;
  createdAt: number;
  figures: Record<string, number>;
}

interface Account {
  ref: string;
  name: string;
  tokens: Set<string>;
  posts: Post[];
}

export interface FakeSocialNetworkApi {
  account(options?: { name?: string; withoutPublish?: boolean }): { ref: string; code: string };
  code(ref: string, options?: { withoutPublish?: boolean }): string;
  posts(ref: string): readonly Post[];
  revoke(ref: string): void;
  failNext(reason: string): void;
  readonly calls: string[];
}

export interface FakeSocialApis {
  instagram: FakeSocialNetworkApi;
  tiktok: FakeSocialNetworkApi & {
    processing(): readonly string[];
    finish(publishId: string, outcome: 'public' | 'private' | { failed: string }): void;
  };
  youtube: FakeSocialNetworkApi;
  facebook: FakeSocialNetworkApi & {
    processing(): readonly string[];
    finish(videoId: string, outcome: 'ready' | { failed: string }): void;
    linkInstagram(pageRef: string, instagramRef: string, options?: { id?: string }): void;
    instagramPublishTakenThen(answer: { code: number; status: number }): void;
    instagramPublishesTakenThen(): number;
    instagramFigures(mediaId: string, figures: Readonly<Record<string, number>>): void;
  };
  threads: FakeSocialNetworkApi;
  linkedin: FakeSocialNetworkApi & {
    page(ref: string): { id: string; posts: readonly Post[] };
    postOnPage(ref: string, caption: string): string;
    setFigures(urn: string, figures: { likes?: number; comments?: number }): void;
  };
  x: FakeSocialNetworkApi & {
    postOutside(ref: string, text: string): string;
  };
  pinterest: FakeSocialNetworkApi & {
    boards(ref: string): readonly { id: string; name: string; pins: readonly Post[] }[];
  };
  googleAds: FakeSocialNetworkApi & Pick<ReturnType<typeof fakeGoogleAds>, 'rows' | 'mutates'>;
  googleBusiness: FakeSocialNetworkApi & {
    location(ref: string): string;
    reject(postName: string): void;
    places(ref: string, places: readonly { title: string; town: string; verified?: boolean; placeId?: string | null }[]): string[];
    leave(location: string, review: { rating: number; body: string; author: string }): string;
    reviewsAt(location: string): readonly { id: string; rating: number; body: string; reply: string | null }[];
  };
  media(name: string, bytes: number, type: string): string;
  readonly comments: { network: string; postId: string; text: string }[];
  failComments(reason: string | null): void;
  commentsTakenThen(answer: { code: number; status: number } | 'no-id' | null): void;
  picture(name: string): string;
  readonly apps: Readonly<Record<'facebook' | 'googleAds' | 'googleBusiness' | 'instagram' | 'linkedin' | 'linkedinPages' | 'pinterest' | 'threads' | 'tiktok' | 'x' | 'youtube', { clientId: string; clientSecret: string; comments?: boolean }>>;
  reset(): void;
}

const json = (status: number, body: unknown, headers?: Record<string, string>): HttpAnswer => ({ status, body, ...(headers === undefined ? {} : { headers }) });

async function formOf(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await request.text());
}

async function jsonOf(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

const rec = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const field = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

const id = (prefix: string) => `${prefix}${randomBytes(6).toString('hex')}`;
const digits = () => String(7_000_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e15)));

const sizeOf = (asked: unknown, fallback: number): number => {
  const n = Math.floor(Number(asked ?? fallback));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};

const cursorOf = (itemId: string): string => Buffer.from(itemId).toString('base64url');

function listPage<T extends { id: string }>(items: readonly T[], size: number, cursor: string | null): { page: T[]; next: string | null } {
  let from = 0;
  if (cursor !== null && cursor !== '') {
    const after = Buffer.from(cursor, 'base64url').toString();
    const at = items.findIndex((i) => i.id === after);
    if (at < 0) return { page: [], next: null };
    from = at + 1;
  }
  const page = items.slice(from, from + size);
  const last = page.at(-1);
  return { page, next: last !== undefined && from + page.length < items.length ? cursorOf(last.id) : null };
}

function graphPaging(url: URL, page: readonly { id: string }[], next: string | null): Record<string, unknown> {
  const first = page[0];
  const last = page.at(-1);
  if (first === undefined || last === undefined) return {};
  const more = new URL(url);
  more.searchParams.delete('access_token');
  if (next !== null) more.searchParams.set('after', next);
  return { paging: { cursors: { before: cursorOf(first.id), after: cursorOf(last.id) }, ...(next === null ? {} : { next: more.toString() }) } };
}

export function installSocialApis(http: FakeHttp, now: () => number): FakeSocialApis {
  const apps = {
    instagram: { clientId: 'ig-client', clientSecret: 'ig-secret', comments: true },
    tiktok: { clientId: 'tt-client', clientSecret: 'tt-secret' },
    youtube: { clientId: 'yt-client.apps.googleusercontent.com', clientSecret: 'yt-secret', comments: true },
    facebook: { clientId: 'fb-app', clientSecret: 'fb-secret', comments: true },
    threads: { clientId: 'th-app', clientSecret: 'th-secret' },
    linkedin: { clientId: 'li-app', clientSecret: 'li-secret' },
    linkedinPages: { clientId: 'li-app', clientSecret: 'li-secret' },
    x: { clientId: 'x-client', clientSecret: 'x-secret' },
    pinterest: { clientId: '1500000', clientSecret: 'pn-secret' },
    googleAds: { clientId: 'ads-client.apps.googleusercontent.com', clientSecret: 'ads-secret' },
    googleBusiness: { clientId: 'gb-client.apps.googleusercontent.com', clientSecret: 'gb-secret' },
  };
  const files = new Map<string, { bytes: string | Uint8Array; type: string }>();
  const comments: { network: string; postId: string; text: string }[] = [];
  let commentFailure: string | null = null;
  let takenThen: { code: number; status: number } | 'no-id' | null = null;
  const afterTaking = (error: (code: number, message: string, status: number) => HttpAnswer): HttpAnswer | null => {
    if (takenThen === null) return null;
    if (takenThen === 'no-id') return json(200, {});
    return error(takenThen.code, 'An unexpected error has occurred. Please retry your request later.', takenThen.status);
  };
  const handlers: [string, (request: Request) => HttpAnswer | Promise<HttpAnswer>][] = [];
  const serve = (host: string, handler: (request: Request) => HttpAnswer | Promise<HttpAnswer>) => {
    handlers.push([host, handler]);
    http.serve(host, handler);
  };

  function network(prefix: string) {
    const accounts = new Map<string, Account>();
    const codes = new Map<string, { ref: string; publish: boolean }>();
    const tokens = new Map<string, string>();
    const calls: string[] = [];
    let failing: string | null = null;
    const owner = (token: string | null): Account | undefined => {
      const ref = token === null ? undefined : tokens.get(token);
      const account = ref === undefined ? undefined : accounts.get(ref);
      return account && token !== null && account.tokens.has(token) ? account : undefined;
    };
    const issue = (ref: string): string => {
      const token = id(`${prefix}tok-`);
      tokens.set(token, ref);
      accounts.get(ref)?.tokens.add(token);
      return token;
    };
    const api: FakeSocialNetworkApi = {
      account(options = {}) {
        const ref = prefix === 'yt' ? `UC${randomBytes(11).toString('hex')}` : digits();
        accounts.set(ref, { ref, name: options.name ?? `${prefix}_user_${accounts.size + 1}`, tokens: new Set(), posts: [] });
        const code = id(`${prefix}code-`);
        codes.set(code, { ref, publish: options.withoutPublish !== true });
        return { ref, code };
      },
      code(ref, options = {}) {
        if (!accounts.has(ref)) throw new Error(`the fake ${prefix} network has no account ${ref}`);
        const code = id(`${prefix}code-`);
        codes.set(code, { ref, publish: options.withoutPublish !== true });
        return code;
      },
      posts: (ref) => [...(accounts.get(ref)?.posts ?? [])].reverse(),
      revoke(ref) {
        accounts.get(ref)?.tokens.clear();
      },
      failNext(reason) {
        failing = reason;
      },
      calls,
    };
    const takeFailure = (): string | null => {
      const reason = failing;
      failing = null;
      return reason;
    };
    return { api, accounts, codes, tokens, calls, owner, issue, takeFailure };
  }

  const ig = network('ig');
  const containers = new Map<string, { ref: string; caption: string; status: string; children: string[] }>();
  const igError = (code: number, message: string, status = 400): HttpAnswer => json(status, { error: { message, type: code === 190 ? 'OAuthException' : 'IGApiException', code } });
  serve('api.instagram.com', async (request) => {
    const url = new URL(request.url);
    ig.calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === '/oauth/access_token') {
      const form = await formOf(request);
      const granted = ig.codes.get(form.get('code') ?? '');
      if (!granted || form.get('client_secret') !== apps.instagram.clientSecret) return igError(100, 'Invalid authorization code');
      ig.codes.delete(form.get('code') ?? '');
      return json(200, { access_token: `short-${ig.issue(granted.ref)}`, user_id: Number(granted.ref), permissions: ['instagram_business_basic', ...(granted.publish ? ['instagram_business_content_publish'] : [])] });
    }
    return igError(100, 'Unknown path', 404);
  });
  serve('graph.instagram.com', async (request) => {
    const url = new URL(request.url);
    ig.calls.push(`${request.method} ${url.pathname}`);
    const form = request.method === 'POST' ? await formOf(request) : new URLSearchParams();
    const token = url.searchParams.get('access_token') ?? form.get('access_token');
    if (url.pathname === '/access_token') {
      const short = token?.replace(/^short-/, '') ?? null;
      const account = ig.owner(short);
      if (!account || url.searchParams.get('client_secret') !== apps.instagram.clientSecret) return igError(190, 'Invalid OAuth access token');
      return json(200, { access_token: ig.issue(account.ref), token_type: 'bearer', expires_in: 5_184_000 });
    }
    if (url.pathname === '/refresh_access_token') {
      const account = ig.owner(token);
      if (!account) return igError(190, 'Invalid OAuth access token');
      return json(200, { access_token: ig.issue(account.ref), token_type: 'bearer', expires_in: 5_184_000 });
    }
    const account = ig.owner(token);
    if (!account) return igError(190, 'Error validating access token: the user has not authorized application');
    const path = url.pathname.replace(/^\/v[0-9.]+/, '');
    const parts = path.split('/').filter(Boolean);
    if (path === '/me') return json(200, { user_id: account.ref, id: `app-scoped-${account.ref}`, username: account.name, name: account.name });
    if (parts[1] === 'comments' && request.method === 'POST') {
      if (commentFailure !== null) return igError(100, commentFailure);
      if (!account.posts.some((p) => p.id === parts[0])) return igError(100, 'Unsupported post request', 400);
      comments.push({ network: 'instagram', postId: parts[0] ?? '', text: form.get('message') ?? '' });
      return json(200, { id: digits() });
    }
    return instagramGraph(account, request.method, url, form, parts, igError) ?? igError(100, 'Unsupported get request', 400);
  });

  let igPublishThen: { code: number; status: number } | null = null;
  let igPublishesTakenThen = 0;
  function instagramGraph(account: Account, method: string, url: URL, form: URLSearchParams, parts: string[], igError: (code: number, message: string, status?: number) => HttpAnswer, throughFacebook = false): HttpAnswer | null {
    if (parts[1] === 'content_publishing_limit') return json(200, { data: [{ quota_usage: 0, config: { quota_total: 100, quota_duration: 86_400 } }] });
    if (parts[1] === 'media' && method === 'POST') {
      const failure = ig.takeFailure();
      const container = id('17');
      containers.set(container, {
        ref: account.ref,
        caption: form.get('caption') ?? '',
        status: failure !== null ? `ERROR:${failure}` : /\.(png|webp|gif|bmp|tiff?|heic)$/i.test(form.get('image_url') ?? '') ? 'ERROR:Only JPEG images are supported' : 'FINISHED',
        children: (form.get('children') ?? '').split(',').filter(Boolean),
      });
      return json(200, { id: container });
    }
    if (parts[1] === 'media_publish') {
      const container = containers.get(form.get('creation_id') ?? '');
      if (!container || container.ref !== account.ref) return igError(100, 'Media ID is not available');
      if (container.status !== 'FINISHED') return igError(9007, 'Media ID is not available');
      container.status = 'PUBLISHED';
      const media = digits();
      const code = randomBytes(5).toString('base64url');
      account.posts.push({ id: media, caption: container.caption, permalink: `https://www.instagram.com/p/${code}/`, createdAt: now(), figures: {} });
      const then = throughFacebook ? igPublishThen : null;
      if (then !== null) {
        igPublishThen = null;
        igPublishesTakenThen++;
        return igError(then.code, 'An unexpected error has occurred. Please retry your request later.', then.status);
      }
      return json(200, { id: media });
    }
    if (parts[1] === 'media' && method === 'GET') {
      const { page: posts, next } = listPage([...account.posts].reverse(), sizeOf(url.searchParams.get('limit'), 25), url.searchParams.get('after'));
      return json(200, {
        data: posts.map((p) => ({ id: p.id, caption: p.caption, permalink: p.permalink, timestamp: new Date(p.createdAt).toISOString(), like_count: p.figures['likes'] ?? 0, comments_count: p.figures['comments'] ?? 0, media_type: 'IMAGE' })),
        ...graphPaging(url, posts, next),
      });
    }
    if (parts[1] === 'insights') {
      const post = account.posts.find((p) => p.id === parts[0]);
      if (!post) return igError(100, 'Unsupported get request');
      const extra = Object.fromEntries(['likes', 'comments', 'saved', 'shares'].filter((k) => post.figures[k] !== undefined).map((k) => [k, post.figures[k] ?? 0]));
      return json(200, { data: Object.entries({ views: post.figures['impressions'] ?? 0, reach: post.figures['reach'] ?? 0, total_interactions: post.figures['engagement'] ?? 0, ...extra }).map(([name, value]) => ({ name, values: [{ value }] })) });
    }
    const container = containers.get(parts[0] ?? '');
    if (container && container.ref === account.ref) {
      const [status, why] = container.status.split(':');
      return json(200, { id: parts[0], status_code: status, ...(why === undefined ? {} : { status: why }) });
    }
    const post = account.posts.find((p) => p.id === parts[0]);
    if (post) return json(200, { id: post.id, permalink: post.permalink });
    return null;
  }

  const tt = network('tt');
  const publishes = new Map<string, { ref: string; caption: string; status: string; postId: string | null; fail: string | null }>();
  const ttError = (code: string, message: string, status = 400): HttpAnswer => json(status, { data: {}, error: { code, message, log_id: id('log') } });
  serve('open.tiktokapis.com', async (request) => {
    const url = new URL(request.url);
    tt.calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === '/v2/oauth/token/') {
      const form = await formOf(request);
      if (form.get('client_secret') !== apps.tiktok.clientSecret) return json(400, { error: 'invalid_client', error_description: 'Client secret is wrong.' });
      let ref: string | undefined;
      let publish = true;
      if (form.get('grant_type') === 'authorization_code') {
        const granted = tt.codes.get(form.get('code') ?? '');
        if (!granted) return json(400, { error: 'invalid_grant', error_description: 'Authorization code is expired.' });
        tt.codes.delete(form.get('code') ?? '');
        ref = granted.ref;
        publish = granted.publish;
      } else {
        const refresh = form.get('refresh_token') ?? '';
        ref = tt.tokens.get(refresh);
        if (ref === undefined || !tt.accounts.get(ref)?.tokens.has(refresh)) return json(400, { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' });
        tt.accounts.get(ref)?.tokens.delete(refresh);
      }
      const scope = ['user.info.basic', 'video.list', ...(publish ? ['video.publish'] : [])].join(',');
      return json(200, { access_token: tt.issue(ref), expires_in: 86_400, open_id: ref, refresh_token: tt.issue(ref), refresh_expires_in: 31_536_000, scope, token_type: 'Bearer' });
    }
    if (url.pathname === '/v2/oauth/revoke/') return json(200, {});
    const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const account = tt.owner(token);
    if (!account) return ttError('access_token_invalid', 'The access token is invalid or not found in the request.', 401);
    const ok = (data: unknown) => json(200, { data, error: { code: 'ok', message: '', log_id: id('log') } });
    if (url.pathname === '/v2/user/info/') return ok({ user: { open_id: account.ref, display_name: account.name, username: account.name } });
    if (url.pathname === '/v2/post/publish/creator_info/query/') {
      return ok({ creator_username: account.name, creator_nickname: account.name, privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'], comment_disabled: false, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 600 });
    }
    if (url.pathname === '/v2/post/publish/video/init/' || url.pathname === '/v2/post/publish/content/init/') {
      const failure = tt.takeFailure();
      if (failure !== null) return ttError('invalid_params', failure);
      const body = await jsonOf(request);
      const info = (body['post_info'] ?? {}) as Record<string, unknown>;
      const publishId = `v_pub_url~v2-1.${digits()}`;
      publishes.set(publishId, { ref: account.ref, caption: text(info['description'] ?? info['title']), status: 'PROCESSING_DOWNLOAD', postId: null, fail: null });
      return ok({ publish_id: publishId });
    }
    if (url.pathname === '/v2/post/publish/status/fetch/') {
      const body = await jsonOf(request);
      const p = publishes.get(text(body['publish_id']));
      if (!p || p.ref !== account.ref) return ttError('invalid_params', 'publish_id is invalid');
      const data = { status: p.status, ...(p.fail === null ? {} : { fail_reason: p.fail }), ...(p.postId === null ? {} : { publicaly_available_post_id: ['@post-id@'] }) };
      if (p.postId === null) return ok(data);
      const raw = JSON.stringify({ data, error: { code: 'ok', message: '', log_id: id('log') } }).replace('"@post-id@"', p.postId);
      return { status: 200, body: raw, headers: { 'content-type': 'application/json' } };
    }
    if (url.pathname === '/v2/video/list/') {
      const body = await jsonOf(request);
      const all = [...account.posts].reverse();
      const from = Math.max(0, Math.floor(Number(body['cursor'] ?? 0)) || 0);
      const posts = all.slice(from, from + sizeOf(body['max_count'], 20));
      return ok({
        videos: posts.map((p) => ({ id: p.id, create_time: Math.floor(p.createdAt / 1000), share_url: p.permalink, video_description: p.caption, title: p.caption, view_count: p.figures['impressions'] ?? 0, like_count: p.figures['likes'] ?? 0, comment_count: 0, share_count: 0 })),
        cursor: from + posts.length,
        has_more: from + posts.length < all.length,
      });
    }
    return ttError('invalid_params', 'Unknown path', 404);
  });

  const yt = network('yt');
  const sessions = new Map<string, { ref: string; total: number; held: number; title: string; description: string; videoId: string | null }>();
  const videos = new Map<string, { ref: string; title: string; description: string; publishedAt: number; uploadStatus: string }>();
  const gError = (status: number, reason: string, message: string): HttpAnswer => json(status, { error: { code: status, message, errors: [{ reason, message }] } });
  const gb = network('gb');
  const ga = network('ga');
  const ads = fakeGoogleAds();
  serve('googleads.googleapis.com', (req) => {
    ga.calls.push(`${req.method} ${new URL(req.url).pathname}`);
    return ads.serve(req, ga.owner(req.headers.get('authorization')?.replace(/^Bearer /, '') ?? null), req.url.endsWith(':mutate') ? ga.takeFailure() : null);
  });
  const googleApps = () => [
    { app: apps.youtube, n: yt, scopes: ['https://www.googleapis.com/auth/youtube.readonly'], publish: 'https://www.googleapis.com/auth/youtube.upload' },
    { app: apps.googleAds, n: ga, scopes: [], publish: 'https://www.googleapis.com/auth/adwords' },
    { app: apps.googleBusiness, n: gb, scopes: [], publish: 'https://www.googleapis.com/auth/business.manage' },
  ];
  serve('oauth2.googleapis.com', async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/revoke') {
      yt.calls.push(`${request.method} ${url.pathname}`);
      return json(200, {});
    }
    const form = await formOf(request);
    const google = googleApps().find((g) => g.app.clientId === form.get('client_id'));
    (google?.n ?? yt).calls.push(`${request.method} ${url.pathname}`);
    if (!google || form.get('client_secret') !== google.app.clientSecret) return json(401, { error: 'invalid_client', error_description: 'Unauthorized' });
    const { n } = google;
    if (form.get('grant_type') === 'authorization_code') {
      const granted = n.codes.get(form.get('code') ?? '');
      if (!granted || form.get('code_verifier') === null) return json(400, { error: 'invalid_grant', error_description: 'Bad Request' });
      n.codes.delete(form.get('code') ?? '');
      const scope = [...google.scopes, ...(granted.publish ? [google.publish] : [])].join(' ');
      return json(200, { access_token: n.issue(granted.ref), expires_in: 3599, refresh_token: `1//${n.issue(granted.ref)}`, scope, token_type: 'Bearer' });
    }
    const refresh = (form.get('refresh_token') ?? '').replace(/^1\/\//, '');
    const ref = n.tokens.get(refresh);
    if (ref === undefined || !n.accounts.get(ref)?.tokens.has(refresh)) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    return json(200, { access_token: n.issue(ref), expires_in: 3599, scope: [...google.scopes, google.publish].join(' '), token_type: 'Bearer' });
  });
  serve('www.googleapis.com', async (request) => {
    const url = new URL(request.url);
    yt.calls.push(`${request.method} ${url.pathname}`);
    const upload = url.searchParams.get('upload_id');
    if (upload !== null && request.method === 'PUT') {
      const session = sessions.get(upload);
      if (!session) return gError(404, 'notFound', 'Upload session not found');
      const range = request.headers.get('content-range') ?? '';
      const bytes = (await request.arrayBuffer()).byteLength;
      const finished = () => {
        if (session.videoId === null) {
          const failure = yt.takeFailure();
          session.videoId = id('v');
          videos.set(session.videoId, { ref: session.ref, title: session.title, description: session.description, publishedAt: now(), uploadStatus: failure === null ? 'uploaded' : 'rejected' });
          const account = yt.accounts.get(session.ref);
          account?.posts.push({ id: session.videoId, caption: session.description, permalink: `https://www.youtube.com/watch?v=${session.videoId}`, createdAt: now(), figures: {} });
        }
        return json(200, { kind: 'youtube#video', id: session.videoId, snippet: { title: session.title }, status: { uploadStatus: 'uploaded' } });
      };
      if (/^bytes \*\//.test(range)) return session.held >= session.total ? finished() : json(308, '', session.held > 0 ? { range: `bytes=0-${session.held - 1}` } : {});
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (!m || Number(m[1]) !== session.held || Number(m[2]) - Number(m[1]) + 1 !== bytes) return gError(400, 'badContent', 'Content-Range does not match');
      session.held = Number(m[2]) + 1;
      return session.held >= session.total ? finished() : json(308, '', { range: `bytes=0-${session.held - 1}` });
    }
    const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const account = yt.owner(token);
    if (!account) return gError(401, 'authError', 'Invalid Credentials');
    if (url.pathname === '/upload/youtube/v3/videos' && request.method === 'POST') {
      const body = await jsonOf(request);
      const snippet = (body['snippet'] ?? {}) as Record<string, unknown>;
      const session = id('up');
      sessions.set(session, { ref: account.ref, total: Number(request.headers.get('x-upload-content-length') ?? '0'), held: 0, title: text(snippet['title']), description: text(snippet['description']), videoId: null });
      return json(200, '', { location: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${session}` });
    }
    if (url.pathname === '/youtube/v3/commentThreads' && request.method === 'POST') {
      if (commentFailure !== null) return gError(403, 'commentsDisabled', commentFailure);
      const snippet = rec((await jsonOf(request))['snippet']);
      const videoId = field(snippet['videoId']) ?? '';
      if (!videos.has(videoId)) return gError(404, 'videoNotFound', 'The video identified by the videoId parameter could not be found.');
      comments.push({ network: 'youtube', postId: videoId, text: field(rec(rec(snippet['topLevelComment'])['snippet'])['textOriginal']) ?? '' });
      return json(200, { kind: 'youtube#commentThread', id: id('Ug') });
    }
    if (url.pathname === '/youtube/v3/channels') {
      const asked = url.searchParams.get('id');
      if (asked !== null && asked !== account.ref) return json(200, { items: [] });
      return json(200, { items: [{ id: account.ref, snippet: { title: account.name }, contentDetails: { relatedPlaylists: { uploads: `UU${account.ref.slice(2)}` } } }] });
    }
    if (url.pathname === '/youtube/v3/playlistItems') {
      const { page, next } = listPage([...account.posts].reverse(), sizeOf(url.searchParams.get('maxResults'), 5), url.searchParams.get('pageToken'));
      return json(200, { items: page.map((p) => ({ contentDetails: { videoId: p.id } })), pageInfo: { resultsPerPage: page.length }, ...(next === null ? {} : { nextPageToken: next }) });
    }
    if (url.pathname === '/youtube/v3/videos' && request.method === 'GET') {
      const ids = (url.searchParams.get('id') ?? '').split(',');
      return json(200, {
        items: ids.flatMap((v) => {
          const video = videos.get(v);
          const post = account.posts.find((p) => p.id === v);
          return video && post
            ? [{ id: v, snippet: { title: video.title, description: video.description, publishedAt: new Date(video.publishedAt).toISOString() }, statistics: { viewCount: String(post.figures['impressions'] ?? 0), likeCount: String(post.figures['likes'] ?? 0), commentCount: '0' }, status: { uploadStatus: video.uploadStatus, privacyStatus: 'public', ...(video.uploadStatus === 'rejected' ? { rejectionReason: 'copyright' } : {}) } }]
            : [];
        }),
      });
    }
    if (url.pathname === '/youtube/v3/videos' && request.method === 'DELETE') return gError(403, 'insufficientPermissions', 'Request had insufficient authentication scopes.');
    return gError(404, 'notFound', 'Unknown path');
  });

  const fb = network('fb');
  const photos = new Map<string, { page: string; url: string }>();
  const fbVideos = new Map<string, { page: string; description: string; status: 'processing' | 'ready' | 'error'; why: string | null }>();
  const fbAttached = new Map<string, string>();
  const fbPublish = new Map<string, boolean>();
  const fbInstagram = new Map<string, { ref: string; id: string }>();
  const fbError = (code: number, message: string, status = 400, subcode?: number): HttpAnswer =>
    json(status, { error: { message, type: code === 190 ? 'OAuthException' : 'GraphMethodException', code, ...(subcode === undefined ? {} : { error_subcode: subcode }), fbtrace_id: id('tr') } });
  const fbPost = (page: string, message: string, video?: string): Post => {
    const post = { id: `${page}_${digits()}`, caption: message, permalink: '', createdAt: now(), figures: {} };
    post.permalink = `https://www.facebook.com/${page}/posts/${post.id.split('_')[1] ?? ''}`;
    if (video !== undefined) fbAttached.set(post.id, video);
    fb.accounts.get(page)?.posts.push(post);
    return post;
  };
  serve('graph.facebook.com', async (request) => {
    const url = new URL(request.url);
    fb.calls.push(`${request.method} ${url.pathname}`);
    const form = request.method === 'POST' ? await formOf(request) : new URLSearchParams();
    const path = url.pathname.replace(/^\/v[0-9.]+/, '');
    if (path === '/oauth/access_token') {
      if (url.searchParams.get('client_secret') !== apps.facebook.clientSecret) return fbError(1, 'Error validating client secret.');
      if (url.searchParams.get('grant_type') === 'fb_exchange_token') {
        const page = fb.owner((url.searchParams.get('fb_exchange_token') ?? '').replace(/^short-/, ''));
        if (!page) return fbError(190, 'Error validating access token: Session has expired.');
        return json(200, { access_token: `user-${fb.issue(page.ref)}`, token_type: 'bearer', expires_in: 5_183_944 });
      }
      const granted = fb.codes.get(url.searchParams.get('code') ?? '');
      if (!granted) return fbError(100, 'Invalid verification code format.');
      fb.codes.delete(url.searchParams.get('code') ?? '');
      fbPublish.set(granted.ref, granted.publish);
      return json(200, { access_token: `short-${fb.issue(granted.ref)}`, token_type: 'bearer', expires_in: 5_400 });
    }
    const token = url.searchParams.get('access_token') ?? form.get('access_token') ?? '';
    const proof = url.searchParams.get('appsecret_proof') ?? form.get('appsecret_proof');
    if (proof !== createHmac('sha256', apps.facebook.clientSecret).update(token).digest('hex')) return fbError(100, 'App secret proof required.');
    const page = fb.owner(token.replace(/^user-/, ''));
    if (!page) return fbError(190, 'Error validating access token: The user has not authorized application.', 400, 458);
    const parts = path.split('/').filter(Boolean);
    if (path === '/me/permissions' && request.method === 'DELETE') {
      page.tokens.clear();
      return json(200, { success: true });
    }
    if (path === '/me/permissions') {
      const publish = fbPublish.get(page.ref) !== false;
      const instagram = publish ? ['instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'] : ['instagram_basic'];
      return json(200, { data: ['pages_show_list', 'pages_read_engagement', 'read_insights', 'business_management', ...(publish ? ['pages_manage_posts'] : []), ...instagram].map((permission) => ({ permission, status: 'granted' })) });
    }
    if (path === '/me') return json(200, { id: `user-of-${page.ref}`, name: `Owner of ${page.name}` });
    if (path === '/me/accounts') return json(200, { data: [{ id: page.ref, name: page.name, access_token: fb.issue(page.ref), tasks: ['ADVERTISE', 'ANALYZE', 'CREATE_CONTENT', 'MESSAGING', 'MODERATE', 'MANAGE'] }], paging: { cursors: {} } });
    const linked = fbInstagram.get(page.ref);
    const instagramAccount = linked === undefined ? undefined : ig.accounts.get(linked.ref);
    if (path === `/${page.ref}` && request.method === 'GET' && (url.searchParams.get('fields') ?? '').includes('instagram_business_account')) {
      return json(200, { id: page.ref, ...(instagramAccount && linked ? { instagram_business_account: { id: linked.id, username: instagramAccount.name, name: instagramAccount.name, profile_picture_url: `https://${MEDIA_HOST}/avatars/${linked.id}.jpg` } } : {}) });
    }
    if (instagramAccount && linked && (parts[0] === linked.id || containers.get(parts[0] ?? '')?.ref === instagramAccount.ref || instagramAccount.posts.some((p) => p.id === parts[0]))) {
      const answered = instagramGraph(instagramAccount, request.method, url, form, parts, (code, message, status) => fbError(code, message, status), true);
      if (answered !== null) return answered;
    }
    if (parts[0] !== page.ref && parts[1] !== undefined && ['photos', 'feed', 'videos', 'published_posts'].includes(parts[1])) return fbError(200, 'Permissions error');
    if (parts[1] === 'comments' && request.method === 'POST') {
      if (commentFailure !== null) return fbError(100, commentFailure);
      if (!page.posts.some((p) => p.id === parts[0])) return fbError(100, 'Unsupported post request. Object does not exist.', 400, 33);
      comments.push({ network: 'facebook', postId: parts[0] ?? '', text: form.get('message') ?? '' });
      const then = afterTaking((code, message, status) => fbError(code, message, status));
      if (then !== null) return then;
      return json(200, { id: `${parts[0] ?? ''}_${digits()}` });
    }
    if (parts[1] === 'photos' && request.method === 'POST') {
      const failure = fb.takeFailure();
      if (failure !== null) return fbError(324, failure);
      const photo = digits();
      photos.set(photo, { page: page.ref, url: form.get('url') ?? '' });
      return json(200, { id: photo });
    }
    if (parts[1] === 'feed' && request.method === 'POST') {
      const failure = fb.takeFailure();
      if (failure !== null) return fbError(100, failure);
      const attached = JSON.parse(form.get('attached_media') ?? '[]') as { media_fbid: string }[];
      if (attached.some((a) => photos.get(a.media_fbid)?.page !== page.ref)) return fbError(100, 'Invalid attached media');
      const post = fbPost(page.ref, form.get('message') ?? '');
      return json(200, { id: post.id, permalink_url: post.permalink });
    }
    if (parts[1] === 'videos' && request.method === 'POST') {
      const failure = fb.takeFailure();
      if (failure !== null) return fbError(100, failure);
      const video = digits();
      fbVideos.set(video, { page: page.ref, description: form.get('description') ?? '', status: 'processing', why: null });
      return json(200, { id: video });
    }
    if (parts[1] === 'published_posts') {
      const { page: posts, next } = listPage([...page.posts].reverse(), sizeOf(url.searchParams.get('limit'), 25), url.searchParams.get('after'));
      return json(200, {
        ...graphPaging(url, posts, next),
        data: posts.map((p) => {
          const video = fbAttached.get(p.id);
          return {
            id: p.id,
            message: p.caption,
            permalink_url: p.permalink,
            created_time: new Date(p.createdAt).toISOString().replace(/\.\d{3}Z$/, '+0000'),
            ...(video === undefined ? {} : { attachments: { data: [{ media_type: 'video', target: { id: video } }] } }),
            shares: { count: p.figures['shares'] ?? 0 },
            reactions: { data: [], summary: { total_count: p.figures['likes'] ?? 0 } },
            comments: { data: [], summary: { total_count: p.figures['comments'] ?? 0 } },
          };
        }),
      });
    }
    if (parts[1] === 'insights') {
      const post = page.posts.find((p) => p.id === parts[0]);
      if (!post) return fbError(100, 'Unsupported get request', 400, 33);
      return json(200, { data: Object.entries({ post_media_view: post.figures['impressions'] ?? 0, post_total_media_view_unique: post.figures['reach'] ?? 0, post_clicks: post.figures['clicks'] ?? 0 }).map(([name, value]) => ({ name, period: 'lifetime', values: [{ value }] })) });
    }
    const video = fbVideos.get(parts[0] ?? '');
    if (video && video.page === page.ref) return json(200, { id: parts[0], status: { video_status: video.status, ...(video.why === null ? {} : { processing_phase: { status: 'error', errors: [{ code: 1363008, message: video.why }] } }) } });
    const post = page.posts.find((p) => p.id === parts[0]);
    if (post && request.method === 'DELETE') {
      page.posts.splice(page.posts.indexOf(post), 1);
      return json(200, { success: true });
    }
    return fbError(100, 'Unsupported get request. Object does not exist.', 400, 33);
  });

  const th = network('th');
  const thContainers = new Map<string, { ref: string; text: string; status: string; why: string | null }>();
  const thError = (code: number, message: string, status = 400, subcode?: number): HttpAnswer =>
    json(status, { error: { message, type: code === 190 ? 'OAuthException' : 'THApiException', code, ...(subcode === undefined ? {} : { error_subcode: subcode }) } });
  const longToken = (ref: string) => json(200, { access_token: th.issue(ref), token_type: 'bearer', expires_in: 5_184_000 });
  serve('graph.threads.net', async (request) => {
    const url = new URL(request.url);
    th.calls.push(`${request.method} ${url.pathname}`);
    const form = request.method === 'POST' ? await formOf(request) : new URLSearchParams();
    if (url.pathname === '/oauth/access_token') {
      const granted = th.codes.get(form.get('code') ?? '');
      if (!granted || form.get('client_secret') !== apps.threads.clientSecret) return thError(100, 'Invalid authorization code');
      th.codes.delete(form.get('code') ?? '');
      return json(200, { access_token: `short-${th.issue(granted.ref)}`, user_id: granted.ref });
    }
    const token = url.searchParams.get('access_token') ?? form.get('access_token');
    if (url.pathname === '/access_token') {
      const account = th.owner(token?.replace(/^short-/, '') ?? null);
      if (!account || url.searchParams.get('client_secret') !== apps.threads.clientSecret) return thError(190, 'Invalid OAuth access token');
      return longToken(account.ref);
    }
    if (url.pathname === '/refresh_access_token') {
      const account = th.owner(token);
      return account ? longToken(account.ref) : thError(190, 'Invalid OAuth access token');
    }
    const account = th.owner(token);
    if (!account) return thError(190, 'Error validating access token: the session was invalidated');
    const path = url.pathname.replace(/^\/v[0-9.]+/, '');
    const parts = path.split('/').filter(Boolean);
    if (path === '/me') return json(200, { id: account.ref, username: account.name, name: account.name });
    if (parts[1] === 'threads_publishing_limit') return json(200, { data: [{ quota_usage: 0, config: { quota_total: 250, quota_duration: 86_400 } }] });
    if (parts[1] === 'threads' && request.method === 'POST') {
      const failure = th.takeFailure();
      const container = digits();
      thContainers.set(container, { ref: account.ref, text: form.get('text') ?? '', status: failure === null ? 'FINISHED' : 'ERROR', why: failure });
      return json(200, { id: container });
    }
    if (parts[1] === 'threads_publish') {
      const container = thContainers.get(form.get('creation_id') ?? '');
      if (!container || container.ref !== account.ref) return thError(100, 'The media container was not found', 400, 4279009);
      if (container.status !== 'FINISHED') return thError(100, 'The media is not ready to be published', 400, 4279009);
      container.status = 'PUBLISHED';
      const media = digits();
      account.posts.push({ id: media, caption: container.text, permalink: `https://www.threads.net/@${account.name}/post/${randomBytes(5).toString('base64url')}`, createdAt: now(), figures: {} });
      return json(200, { id: media });
    }
    if (parts[1] === 'threads' && request.method === 'GET') {
      const { page: posts, next } = listPage([...account.posts].reverse(), sizeOf(url.searchParams.get('limit'), 25), url.searchParams.get('after'));
      return json(200, { data: posts.map((p) => ({ id: p.id, text: p.caption, permalink: p.permalink, timestamp: new Date(p.createdAt).toISOString().replace(/\.\d{3}Z$/, '+0000'), media_type: 'TEXT_POST' })), ...graphPaging(url, posts, next) });
    }
    if (parts[1] === 'insights') {
      const post = account.posts.find((p) => p.id === parts[0]);
      if (!post) return thError(100, 'Unsupported get request');
      return json(200, { data: Object.entries({ views: post.figures['impressions'] ?? 0, likes: post.figures['likes'] ?? 0, replies: post.figures['comments'] ?? 0, reposts: 0, quotes: 0 }).map(([name, value]) => ({ name, period: 'lifetime', values: [{ value }] })) });
    }
    const container = thContainers.get(parts[0] ?? '');
    if (container) return json(200, { id: parts[0], status: container.status, ...(container.why === null ? {} : { error_message: container.why }) });
    const post = account.posts.find((p) => p.id === parts[0]);
    if (post) return json(200, { id: post.id, permalink: post.permalink });
    return thError(100, 'Unsupported get request');
  });

  const li = network('li');
  const liPages = new Map<string, { id: string; name: string; posts: Post[] }>();
  const liUploads = new Map<string, { urn: string; size: number; held: number; etags: string[] }>();
  const liMedia = new Map<string, { status: string; owner: string }>();
  const liError = (status: number, message: string, code?: string): HttpAnswer => json(status, { status, message, ...(code === undefined ? {} : { code, serviceErrorCode: 65_600 }) });
  const pageOf = (member: string) => {
    let page = liPages.get(member);
    if (!page) {
      page = { id: String(10_000_000 + liPages.size + 1), name: `${li.accounts.get(member)?.name ?? 'Member'}'s company`, posts: [] };
      liPages.set(member, page);
    }
    return page;
  };
  const liAuthor = (urn: string): Post[] | undefined => {
    const person = /^urn:li:person:(.+)$/.exec(urn)?.[1];
    if (person !== undefined) return li.accounts.get(person)?.posts;
    const org = /^urn:li:organization:(\d+)$/.exec(urn)?.[1];
    return [...liPages.values()].find((p) => p.id === org)?.posts;
  };
  const liTokens = (ref: string, publish: boolean) =>
    json(200, {
      access_token: li.issue(ref),
      expires_in: 5_184_000,
      refresh_token: `r-${li.issue(ref)}`,
      refresh_token_expires_in: 31_536_000,
      scope: ['openid', 'profile', 'r_organization_social', 'rw_organization_admin', ...(publish ? ['w_member_social', 'w_organization_social'] : [])].join(','),
    });
  serve('www.linkedin.com', async (request) => {
    const url = new URL(request.url);
    li.calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === '/oauth/v2/accessToken') {
      const form = await formOf(request);
      if (form.get('client_secret') !== apps.linkedin.clientSecret) return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
      if (form.get('grant_type') === 'refresh_token') {
        const refresh = (form.get('refresh_token') ?? '').replace(/^r-/, '');
        const member = li.owner(refresh);
        return member ? liTokens(member.ref, true) : json(400, { error: 'invalid_grant', error_description: 'The provided authorization grant or refresh token is invalid, expired or revoked' });
      }
      const granted = li.codes.get(form.get('code') ?? '');
      if (!granted) return json(400, { error: 'invalid_grant', error_description: 'Unable to retrieve access token: authorization code not found' });
      li.codes.delete(form.get('code') ?? '');
      return liTokens(granted.ref, granted.publish);
    }
    if (url.pathname === '/oauth/v2/revoke') return json(200, '');
    const upload = liUploads.get(url.pathname);
    if (upload && request.method === 'PUT') {
      const bytes = (await request.arrayBuffer()).byteLength;
      upload.held += bytes;
      const etag = `etag-${upload.etags.length + 1}-${bytes}`;
      upload.etags.push(etag);
      return { status: 201, body: '', headers: { etag } };
    }
    return liError(404, 'Not found');
  });
  serve('api.linkedin.com', async (request) => {
    const url = new URL(request.url);
    li.calls.push(`${request.method} ${url.pathname}${url.search.startsWith('?action=') ? url.search : ''}`);
    const member = li.owner((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!member) return liError(401, 'Invalid access token', 'REVOKED_ACCESS_TOKEN');
    if (url.pathname === '/v2/userinfo') return json(200, { sub: member.ref, name: member.name, email_verified: true });
    if (!/^\d{6}$/.test(request.headers.get('linkedin-version') ?? '')) return liError(426, 'A version header is required');
    const page = pageOf(member.ref);
    if (url.pathname === '/rest/organizationAcls') return json(200, { elements: [{ organization: `urn:li:organization:${page.id}`, roleAssignee: `urn:li:person:${member.ref}`, role: 'ADMINISTRATOR', state: 'APPROVED' }], paging: { count: 100, start: 0 } });
    if (url.pathname === `/rest/organizations/${page.id}`) return json(200, { id: Number(page.id), localizedName: page.name });
    if ((url.pathname === '/rest/images' || url.pathname === '/rest/videos') && url.searchParams.get('action') === 'initializeUpload') {
      const body = rec((await jsonOf(request))['initializeUploadRequest']);
      const video = url.pathname === '/rest/videos';
      const urn = `urn:li:${video ? 'video' : 'image'}:${id('C4')}`;
      const failure = li.takeFailure();
      liMedia.set(urn, { status: failure === null ? 'WAITING_UPLOAD' : 'PROCESSING_FAILED', owner: text(body['owner']) });
      if (!video) {
        const path = `/dms-uploads/${id('img')}`;
        liUploads.set(path, { urn, size: 0, held: 0, etags: [] });
        return json(200, { value: { uploadUrl: `https://www.linkedin.com${path}`, image: urn, uploadUrlExpiresAt: now() + 3_600_000 } });
      }
      const size = Number(body['fileSizeBytes'] ?? 0);
      const part = 4 * 1024 * 1024;
      const instructions: { uploadUrl: string; firstByte: number; lastByte: number }[] = [];
      for (let first = 0; first < size; first += part) {
        const path = `/dms-uploads/${id('vid')}`;
        liUploads.set(path, { urn, size, held: 0, etags: [] });
        instructions.push({ uploadUrl: `https://www.linkedin.com${path}`, firstByte: first, lastByte: Math.min(size, first + part) - 1 });
      }
      return json(200, { value: { video: urn, uploadToken: '', uploadInstructions: instructions } });
    }
    if (url.pathname === '/rest/videos' && url.searchParams.get('action') === 'finalizeUpload') {
      const body = rec((await jsonOf(request))['finalizeUploadRequest']);
      const urn = text(body['video']);
      const parts = [...liUploads.values()].filter((u) => u.urn === urn);
      const etags = Array.isArray(body['uploadedPartIds']) ? body['uploadedPartIds'] : [];
      if (parts.length === 0 || etags.length !== parts.length) return liError(400, 'Uploaded parts do not match');
      const media = liMedia.get(urn);
      if (media && media.status === 'WAITING_UPLOAD') media.status = 'AVAILABLE';
      return json(200, {});
    }
    const mediaUrn = /^\/rest\/(?:images|videos)\/(.+)$/.exec(url.pathname)?.[1];
    if (mediaUrn !== undefined && request.method === 'GET') {
      const media = liMedia.get(decodeURIComponent(mediaUrn));
      if (!media) return liError(404, 'Not found');
      if (media.status === 'WAITING_UPLOAD' && [...liUploads.values()].some((u) => u.urn === decodeURIComponent(mediaUrn) && u.held > 0)) media.status = 'AVAILABLE';
      return json(200, { id: decodeURIComponent(mediaUrn), status: media.status });
    }
    if (url.pathname === '/rest/posts' && request.method === 'POST') {
      const body = await jsonOf(request);
      const posts = liAuthor(text(body['author']));
      if (!posts) return liError(403, 'Not enough permissions to post as this author');
      const content = rec(body['content']);
      const ids = [field(rec(content['media'])['id']), ...(Array.isArray(rec(content['multiImage'])['images']) ? (rec(content['multiImage'])['images'] as unknown[]).map((i) => field(rec(i)['id'])) : [])].filter((i): i is string => i !== undefined);
      if (ids.some((i) => liMedia.get(i)?.status !== 'AVAILABLE')) return liError(400, 'Media is not available yet');
      const urn = `urn:li:share:${digits()}`;
      posts.push({ id: urn, caption: text(body['commentary']), permalink: `https://www.linkedin.com/feed/update/${urn}/`, createdAt: now(), figures: {} });
      return { status: 201, body: '', headers: { 'x-restli-id': urn } };
    }
    if (url.pathname === '/rest/posts' && request.method === 'GET') {
      const authorUrn = url.searchParams.get('author') ?? '';
      if (!authorUrn.startsWith('urn:li:organization:')) return liError(403, 'Not enough permissions to read this member\'s posts');
      const posts = liAuthor(authorUrn) ?? [];
      const start = Math.max(0, Math.floor(Number(url.searchParams.get('start') ?? 0)) || 0);
      const count = sizeOf(url.searchParams.get('count'), 10);
      const listed = [...posts].reverse().slice(start, start + count);
      return json(200, {
        elements: listed.map((p) => ({ id: p.id, author: authorUrn, commentary: p.caption, createdAt: p.createdAt, publishedAt: p.createdAt, lifecycleState: 'PUBLISHED', visibility: 'PUBLIC' })),
        paging: { start, count, total: posts.length, links: [] },
      });
    }
    const commented = /^\/rest\/socialActions\/(.+)\/comments$/.exec(url.pathname)?.[1];
    if (commented !== undefined && request.method === 'POST') {
      if (commentFailure !== null) return liError(422, commentFailure);
      const body = await jsonOf(request);
      comments.push({ network: 'linkedin', postId: decodeURIComponent(commented), text: field(rec(body['message'])['text']) ?? '' });
      const urn = `urn:li:comment:(${decodeURIComponent(commented)},${digits()})`;
      return { status: 201, body: '', headers: { 'x-restli-id': urn } };
    }
    const social = /^\/rest\/socialActions\/(.+)$/.exec(url.pathname)?.[1];
    if (social !== undefined) {
      const post = [...li.accounts.values(), ...liPages.values()].flatMap((a) => a.posts).find((p) => p.id === decodeURIComponent(social));
      if (!post) return liError(404, 'Not found');
      return json(200, { likesSummary: { totalLikes: post.figures['likes'] ?? 0 }, commentsSummary: { aggregatedTotalComments: post.figures['comments'] ?? 0 } });
    }
    const removed = /^\/rest\/posts\/(.+)$/.exec(url.pathname)?.[1];
    if (removed !== undefined && request.method === 'DELETE') {
      for (const owner of [...li.accounts.values(), ...liPages.values()]) {
        const at = owner.posts.findIndex((p) => p.id === decodeURIComponent(removed));
        if (at >= 0) owner.posts.splice(at, 1);
      }
      return { status: 204 };
    }
    return liError(404, 'Not found');
  });

  const xn = network('x');
  const xMedia = new Map<string, { ref: string; total: number; held: number; video: boolean; checks: number; failure: string | null }>();
  const xError = (status: number, detail: string, title = 'Forbidden'): HttpAnswer => json(status, { title, detail, type: 'about:blank', status });
  const xTokens = (ref: string, publish: boolean) =>
    json(200, { token_type: 'bearer', expires_in: 7200, access_token: xn.issue(ref), scope: ['tweet.read', 'users.read', 'offline.access', 'media.write', ...(publish ? ['tweet.write'] : [])].join(' '), refresh_token: `rt-${xn.issue(ref)}` });
  serve('api.x.com', async (request) => {
    const url = new URL(request.url);
    xn.calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === '/2/oauth2/token' || url.pathname === '/2/oauth2/revoke') {
      const expected = `Basic ${Buffer.from(`${apps.x.clientId}:${apps.x.clientSecret}`).toString('base64')}`;
      if (request.headers.get('authorization') !== expected) return json(401, { error: 'unauthorized_client', error_description: 'Missing valid authorization header' });
      const form = await formOf(request);
      if (url.pathname === '/2/oauth2/revoke') {
        const owner = xn.owner((form.get('token') ?? '').replace(/^rt-/, ''));
        owner?.tokens.clear();
        return json(200, { revoked: true });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const refresh = (form.get('refresh_token') ?? '').replace(/^rt-/, '');
        const owner = xn.owner(refresh);
        if (!owner) return json(400, { error: 'invalid_request', error_description: 'Value passed for the token was invalid.' });
        owner.tokens.delete(refresh);
        return xTokens(owner.ref, true);
      }
      const granted = xn.codes.get(form.get('code') ?? '');
      if (!granted || (form.get('code_verifier') ?? '').length < 43) return json(400, { error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' });
      xn.codes.delete(form.get('code') ?? '');
      return xTokens(granted.ref, granted.publish);
    }
    const owner = xn.owner((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!owner) return json(401, { title: 'Unauthorized', type: 'about:blank', status: 401, detail: 'Unauthorized' });
    if (url.pathname === '/2/users/me') return json(200, { data: { id: owner.ref, name: owner.name, username: owner.name } });
    if (url.pathname === '/2/media/upload/initialize') {
      const body = await jsonOf(request);
      const mediaId = digits();
      xMedia.set(mediaId, { ref: owner.ref, total: Number(body['total_bytes'] ?? 0), held: 0, video: body['media_category'] === 'tweet_video', checks: 0, failure: xn.takeFailure() });
      return json(200, { data: { id: mediaId, media_key: `3_${mediaId}`, expires_after_secs: 86_400 } });
    }
    const step = /^\/2\/media\/upload\/(\d+)\/(append|finalize)$/.exec(url.pathname);
    if (step) {
      const media = xMedia.get(step[1] ?? '');
      if (!media || media.ref !== owner.ref) return xError(400, 'Invalid media id', 'Invalid Request');
      if (step[2] === 'append') {
        const form = await request.formData();
        const part = form.get('media');
        if (!(part instanceof Blob) || form.get('segment_index') === null) return xError(400, 'A segment needs media and segment_index', 'Invalid Request');
        media.held += part.size;
        return { status: 204 };
      }
      if (media.held !== media.total) return xError(400, `Expected ${media.total} bytes, got ${media.held}`, 'Invalid Request');
      return json(200, { data: { id: step[1], size: media.total, ...(media.video ? { processing_info: { state: 'pending', check_after_secs: 1 } } : {}) } });
    }
    if (url.pathname === '/2/media/upload' && url.searchParams.get('command') === 'STATUS') {
      const media = xMedia.get(url.searchParams.get('media_id') ?? '');
      if (!media) return xError(400, 'Invalid media id', 'Invalid Request');
      media.checks++;
      const state = media.failure !== null ? 'failed' : media.checks > 1 ? 'succeeded' : 'in_progress';
      return json(200, { data: { id: url.searchParams.get('media_id'), processing_info: { state, ...(state === 'in_progress' ? { check_after_secs: 1, progress_percent: 50 } : {}), ...(media.failure === null ? {} : { error: { code: 1, name: 'InvalidMedia', message: media.failure } }) } } });
    }
    if (url.pathname === '/2/tweets' && request.method === 'POST') {
      const failure = xn.takeFailure();
      if (failure !== null) return xError(403, failure);
      const body = await jsonOf(request);
      const replyTo = field(rec(body['reply'])['in_reply_to_tweet_id']);
      if (replyTo !== undefined) {
        if (commentFailure !== null) return xError(403, commentFailure);
        comments.push({ network: 'x', postId: replyTo, text: text(body['text']) });
        return json(201, { data: { id: digits(), text: text(body['text']) } });
      }
      const ids = Array.isArray(rec(body['media'])['media_ids']) ? (rec(body['media'])['media_ids'] as unknown[]) : [];
      if (ids.some((m) => { const media = xMedia.get(text(m)); return !media || (media.video && media.checks < 2); })) return xError(400, 'Your media IDs are invalid.', 'Invalid Request');
      const shown = text(body['text']).replace(/https?:\/\/\S+/g, () => `https://t.co/${randomBytes(5).toString('base64url')}`);
      const tweet = digits();
      owner.posts.push({ id: tweet, caption: shown, permalink: `https://x.com/${owner.name}/status/${tweet}`, createdAt: now(), figures: {} });
      return json(201, { data: { id: tweet, text: shown, edit_history_tweet_ids: [tweet] } });
    }
    const timeline = /^\/2\/users\/([^/]+)\/tweets$/.exec(url.pathname);
    if (timeline) {
      const { page: posts, next } = listPage(timeline[1] === owner.ref ? [...owner.posts].reverse() : [], sizeOf(url.searchParams.get('max_results'), 10), url.searchParams.get('pagination_token'));
      return json(200, {
        data: posts.map((p) => ({ id: p.id, text: p.caption, created_at: new Date(p.createdAt).toISOString(), public_metrics: { retweet_count: 0, reply_count: p.figures['comments'] ?? 0, like_count: p.figures['likes'] ?? 0, quote_count: 0, impression_count: p.figures['impressions'] ?? 0 } })),
        meta: { result_count: posts.length, ...(next === null ? {} : { next_token: next }) },
      });
    }
    const removed = /^\/2\/tweets\/(\d+)$/.exec(url.pathname);
    if (removed && request.method === 'DELETE') {
      const at = owner.posts.findIndex((p) => p.id === removed[1]);
      if (at >= 0) owner.posts.splice(at, 1);
      return json(200, { data: { deleted: true } });
    }
    return xError(404, 'Not found', 'Not Found');
  });

  const pn = network('pn');
  const pnBoards = new Map<string, { id: string; name: string; owner: string; pins: Post[] }>();
  const pnMedia = new Map<string, { owner: string; status: 'registered' | 'succeeded' | 'failed'; key: string }>();
  const PN_UPLOAD = 'pinterest-media-upload.s3-accelerate.amazonaws.com';
  const pnError = (status: number, message: string, code = 1): HttpAnswer => json(status, { code, message });
  const boardsOf = (owner: string) => {
    const mine = [...pnBoards.values()].filter((b) => b.owner === owner);
    if (mine.length > 0) return mine;
    for (const name of ['Recipes', 'Shop']) {
      const board = { id: digits().slice(0, 18), name, owner, pins: [] };
      pnBoards.set(board.id, board);
    }
    return [...pnBoards.values()].filter((b) => b.owner === owner);
  };
  const pnTokens = (ref: string, publish: boolean) =>
    json(200, { access_token: `pina_${pn.issue(ref)}`, refresh_token: `pinr_${pn.issue(ref)}`, response_type: 'authorization_code', token_type: 'bearer', expires_in: 2_592_000, refresh_token_expires_in: 5_184_000, scope: ['boards:read', 'pins:read', 'user_accounts:read', ...(publish ? ['pins:write'] : [])].join(',') });
  serve('api.pinterest.com', async (request) => {
    const url = new URL(request.url);
    pn.calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === '/v5/oauth/token') {
      if (request.headers.get('authorization') !== `Basic ${Buffer.from(`${apps.pinterest.clientId}:${apps.pinterest.clientSecret}`).toString('base64')}`) return pnError(401, 'Authentication failed.', 2);
      const form = await formOf(request);
      if (form.get('grant_type') === 'refresh_token') {
        const refresh = (form.get('refresh_token') ?? '').replace(/^pinr_/, '');
        const owner = pn.owner(refresh);
        if (!owner) return pnError(400, 'Invalid refresh token.', 3);
        owner.tokens.delete(refresh);
        return pnTokens(owner.ref, true);
      }
      const granted = pn.codes.get(form.get('code') ?? '');
      if (!granted) return pnError(400, 'Invalid authorization code.', 3);
      pn.codes.delete(form.get('code') ?? '');
      return pnTokens(granted.ref, granted.publish);
    }
    const owner = pn.owner((request.headers.get('authorization') ?? '').replace(/^Bearer pina_/, ''));
    if (!owner) return pnError(401, 'Authentication failed.', 2);
    if (url.pathname === '/v5/user_account') return json(200, { id: owner.ref, username: owner.name, account_type: 'BUSINESS' });
    if (url.pathname === '/v5/boards') return json(200, { items: boardsOf(owner.ref).map((b) => ({ id: b.id, name: b.name, privacy: 'PUBLIC' })), bookmark: null });
    if (url.pathname === '/v5/media' && request.method === 'POST') {
      const media = digits();
      const key = `uploads/${media}`;
      pnMedia.set(media, { owner: owner.ref, status: 'registered', key });
      return json(201, { media_id: media, media_type: 'video', upload_url: `https://${PN_UPLOAD}/`, upload_parameters: { key, policy: 'eyJ', 'x-amz-algorithm': 'AWS4-HMAC-SHA256', 'x-amz-signature': randomBytes(8).toString('hex'), 'Content-Type': 'multipart/form-data' } });
    }
    const mediaStatus = /^\/v5\/media\/(\d+)$/.exec(url.pathname);
    if (mediaStatus) {
      const media = pnMedia.get(mediaStatus[1] ?? '');
      return media && media.owner === owner.ref ? json(200, { media_id: mediaStatus[1], media_type: 'video', status: media.status }) : pnError(404, 'Media not found.');
    }
    if (url.pathname === '/v5/pins' && request.method === 'POST') {
      const failure = pn.takeFailure();
      if (failure !== null) return pnError(400, failure);
      const body = await jsonOf(request);
      const board = pnBoards.get(text(body['board_id']));
      if (!board || board.owner !== owner.ref) return pnError(404, 'Board not found.');
      const source = rec(body['media_source']);
      if (source['source_type'] === 'video_id' && pnMedia.get(text(source['media_id']))?.status !== 'succeeded') return pnError(400, 'Media is not ready.');
      const pin = digits().slice(0, 18);
      board.pins.push({ id: pin, caption: text(body['description']), permalink: `https://www.pinterest.com/pin/${pin}/`, createdAt: now(), figures: {} });
      return json(201, { id: pin, board_id: board.id, description: text(body['description']), title: text(body['title']), created_at: new Date(now()).toISOString().slice(0, 19) });
    }
    const boardPins = /^\/v5\/boards\/(\d+)\/pins$/.exec(url.pathname);
    if (boardPins) {
      const board = pnBoards.get(boardPins[1] ?? '');
      if (!board || board.owner !== owner.ref) return pnError(404, 'Board not found.');
      const { page, next } = listPage([...board.pins].reverse(), sizeOf(url.searchParams.get('page_size'), 25), url.searchParams.get('bookmark'));
      return json(200, { items: page.map((p) => ({ id: p.id, description: p.caption, board_id: board.id, created_at: new Date(p.createdAt).toISOString().slice(0, 19) })), bookmark: next });
    }
    const analytics = /^\/v5\/pins\/(\d+)\/analytics$/.exec(url.pathname);
    if (analytics) {
      const pin = [...pnBoards.values()].flatMap((b) => b.pins).find((p) => p.id === analytics[1]);
      if (!pin) return pnError(404, 'Pin not found.');
      return json(200, { all: { summary_metrics: { IMPRESSION: pin.figures['impressions'] ?? 0, PIN_CLICK: pin.figures['clicks'] ?? 0, OUTBOUND_CLICK: 0, SAVE: pin.figures['shares'] ?? 0 } } });
    }
    const removed = /^\/v5\/pins\/(\d+)$/.exec(url.pathname);
    if (removed && request.method === 'DELETE') {
      for (const board of pnBoards.values()) {
        const at = board.pins.findIndex((p) => p.id === removed[1]);
        if (at >= 0) board.pins.splice(at, 1);
      }
      return { status: 204 };
    }
    return pnError(404, 'Not found.');
  });
  serve(PN_UPLOAD, async (request) => {
    pn.calls.push(`${request.method} upload`);
    const form = await request.formData();
    const file = form.get('file');
    const media = [...pnMedia.values()].find((m) => m.key === form.get('key'));
    if (!media || !(file instanceof Blob) || file.size === 0) return { status: 400, body: '<Error><Code>InvalidArgument</Code></Error>' };
    media.status = pn.takeFailure() === null ? 'succeeded' : 'failed';
    return { status: 204 };
  });

  const gbPosts = new Map<string, { name: string; summary: string; createdAt: number; state: string; location: string }>();
  const gbError = (status: number, message: string, reason: string): HttpAnswer => json(status, { error: { code: status, message, status: reason } });
  const gbOwner = (request: Request) => gb.owner((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  const gbLocation = (ref: string) => `accounts/${ref}/locations/${ref.split('').reverse().join('')}`;
  interface GbReview { id: string; rating: number; comment: string; author: string; createTime: string; updateTime: string; reply: { comment: string; updateTime: string } | null }
  interface GbPlace { id: string; title: string; town: string; verified: boolean; placeId: string | null; reviews: GbReview[] }
  const gbPlaces = new Map<string, GbPlace[]>();
  const STARS = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE'];
  const gbPlace = (location: string): { owner: string; place: GbPlace } | null => {
    const m = /^accounts\/([^/]+)\/locations\/([^/]+)$/.exec(location);
    const place = m ? gbPlaces.get(m[1] ?? '')?.find((p) => p.id === m[2]) : undefined;
    return m && place ? { owner: m[1] ?? '', place } : null;
  };
  const gbReviewOut = (location: string, r: GbReview) => ({
    name: `${location}/reviews/${r.id}`,
    reviewId: r.id,
    reviewer: { displayName: r.author },
    starRating: STARS[r.rating],
    comment: r.comment,
    createTime: r.createTime,
    updateTime: r.updateTime,
    ...(r.reply === null ? {} : { reviewReply: r.reply }),
  });
  serve('mybusinessaccountmanagement.googleapis.com', (request) => {
    const url = new URL(request.url);
    gb.calls.push(`${request.method} ${url.pathname}`);
    const owner = gbOwner(request);
    if (!owner) return gbError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
    if (url.pathname === '/v1/accounts') return json(200, { accounts: [{ name: `accounts/${owner.ref}`, accountName: owner.name, type: 'PERSONAL' }] });
    return gbError(404, 'Not found', 'NOT_FOUND');
  });
  serve('mybusinessbusinessinformation.googleapis.com', (request) => {
    const url = new URL(request.url);
    gb.calls.push(`${request.method} ${url.pathname}`);
    const owner = gbOwner(request);
    if (!owner) return gbError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
    if (url.pathname === `/v1/accounts/${owner.ref}/locations`) {
      if (!url.searchParams.get('readMask')) return gbError(400, 'Request must contain a read mask', 'INVALID_ARGUMENT');
      const places = gbPlaces.get(owner.ref);
      if (places) {
        return json(200, {
          locations: places.map((p) => ({
            name: `locations/${p.id}`,
            title: p.title,
            storefrontAddress: { locality: p.town, addressLines: ['1 Harbour Road'] },
            metadata: { hasVoiceOfMerchant: p.verified, ...(p.placeId === null ? {} : { placeId: p.placeId, newReviewUri: `https://g.page/r/${p.placeId}/review` }) },
          })),
        });
      }
      return json(200, { locations: [{ name: gbLocation(owner.ref).replace(/^accounts\/[^/]+\//, ''), title: `${owner.name} Bakery`, storefrontAddress: { locality: 'Leeds', addressLines: ['1 High St'] } }] });
    }
    return gbError(404, 'Not found', 'NOT_FOUND');
  });
  serve('mybusiness.googleapis.com', async (request) => {
    const url = new URL(request.url);
    gb.calls.push(`${request.method} ${url.pathname}`);
    const owner = gbOwner(request);
    if (!owner) return gbError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
    const reviewsAt = /^\/v4\/(accounts\/[^/]+\/locations\/[^/]+)\/reviews(?:\/([^/]+)\/reply)?$/.exec(url.pathname);
    if (reviewsAt) {
      const at = gbPlace(reviewsAt[1] ?? '');
      if (!at) return gbError(404, 'Requested entity was not found.', 'NOT_FOUND');
      if (at.owner !== owner.ref) return gbError(403, 'The caller does not have permission', 'PERMISSION_DENIED');
      const reviewId = reviewsAt[2] === undefined ? undefined : decodeURIComponent(reviewsAt[2]);
      if (reviewId === undefined && request.method === 'GET') {
        const sorted = [...at.place.reviews].sort((a, b) => b.updateTime.localeCompare(a.updateTime));
        const { page, next } = listPage(sorted, sizeOf(url.searchParams.get('pageSize'), 50), url.searchParams.get('pageToken'));
        const average = sorted.length === 0 ? 0 : sorted.reduce((sum, r) => sum + r.rating, 0) / sorted.length;
        return json(200, { reviews: page.map((r) => gbReviewOut(reviewsAt[1] ?? '', r)), totalReviewCount: sorted.length, averageRating: average, ...(next === null ? {} : { nextPageToken: next }) });
      }
      const review = at.place.reviews.find((r) => r.id === reviewId);
      if (!review) return gbError(404, 'Requested entity was not found.', 'NOT_FOUND');
      if (request.method === 'PUT') {
        const body = await jsonOf(request);
        const comment = text(body['comment']);
        if (comment === '') return gbError(400, 'Request contains an invalid argument.', 'INVALID_ARGUMENT');
        review.reply = { comment, updateTime: new Date(now()).toISOString() };
        return json(200, review.reply);
      }
      if (request.method === 'DELETE') {
        review.reply = null;
        return json(200, {});
      }
      return gbError(404, 'Not found', 'NOT_FOUND');
    }
    const location = gbLocation(owner.ref);
    if (url.pathname === `/v4/${location}/localPosts` && request.method === 'POST') {
      const failure = gb.takeFailure();
      if (failure !== null) return gbError(400, failure, 'INVALID_ARGUMENT');
      const body = await jsonOf(request);
      const action = rec(body['callToAction']);
      if (body['callToAction'] !== undefined && action['actionType'] !== 'CALL' && !field(action['url'])) return gbError(400, 'Call to action needs a url', 'INVALID_ARGUMENT');
      const post = { name: `${location}/localPosts/${digits()}`, summary: text(body['summary']), createdAt: now(), state: 'LIVE', location };
      gbPosts.set(post.name, post);
      owner.posts.push({ id: post.name, caption: post.summary, permalink: `https://local.google.com/place?id=${owner.ref}&use=posts&lpsid=${post.name.split('/').pop() ?? ''}`, createdAt: now(), figures: {} });
      return json(200, { name: post.name, summary: post.summary, state: 'LIVE', createTime: new Date(post.createdAt).toISOString(), searchUrl: owner.posts[owner.posts.length - 1]?.permalink });
    }
    if (url.pathname === `/v4/${location}/localPosts` && request.method === 'GET') {
      const { page: posts, next } = listPage([...owner.posts].reverse(), sizeOf(url.searchParams.get('pageSize'), 20), url.searchParams.get('pageToken'));
      return json(200, { localPosts: posts.map((p) => ({ name: p.id, summary: p.caption, searchUrl: p.permalink, createTime: new Date(p.createdAt).toISOString(), state: gbPosts.get(p.id)?.state ?? 'LIVE' })), ...(next === null ? {} : { nextPageToken: next }) });
    }
    if (url.pathname.startsWith(`/v4/${location}/localPosts/`) && request.method === 'DELETE') {
      const name = url.pathname.slice('/v4/'.length);
      const at = owner.posts.findIndex((p) => p.id === name);
      if (at < 0) return gbError(404, 'Not found', 'NOT_FOUND');
      owner.posts.splice(at, 1);
      return json(200, {});
    }
    return gbError(404, 'Not found', 'NOT_FOUND');
  });

  serve(MEDIA_HOST, (request) => {
    const file = files.get(new URL(request.url).pathname);
    if (!file) return { status: 404, body: 'Not found.' };
    const range = /^bytes=(\d+)-(\d+)?$/.exec(request.headers.get('range') ?? '');
    if (!range) return { status: 200, body: file.bytes, headers: { 'content-type': file.type } };
    const from = Number(range[1]);
    const to = Math.min(file.bytes.length - 1, range[2] === undefined ? file.bytes.length - 1 : Number(range[2]));
    return { status: 206, body: file.bytes.slice(from, to + 1), headers: { 'content-type': file.type, 'content-range': `bytes ${from}-${to}/${file.bytes.length}` } };
  });

  const tiktokApi = Object.assign(tt.api, {
    processing: () => [...publishes.entries()].filter(([, p]) => p.status.startsWith('PROCESSING')).map(([publishId]) => publishId),
    finish(publishId: string, outcome: 'public' | 'private' | { failed: string }) {
      const p = publishes.get(publishId);
      if (!p) throw new Error(`TikTok has no publish ${publishId}`);
      if (typeof outcome === 'object') {
        p.status = 'FAILED';
        p.fail = outcome.failed;
        return;
      }
      p.status = 'PUBLISH_COMPLETE';
      if (outcome === 'public') {
        p.postId = digits();
        tt.accounts.get(p.ref)?.posts.push({ id: p.postId, caption: p.caption, permalink: `https://www.tiktok.com/@${tt.accounts.get(p.ref)?.name ?? ''}/video/${p.postId}`, createdAt: now(), figures: {} });
      }
    },
  });

  return {
    instagram: ig.api,
    tiktok: tiktokApi,
    youtube: yt.api,
    facebook: Object.assign(fb.api, {
      processing: () => [...fbVideos.entries()].filter(([, v]) => v.status === 'processing').map(([video]) => video),
      finish(videoId: string, outcome: 'ready' | { failed: string }) {
        const v = fbVideos.get(videoId);
        if (!v) throw new Error(`Facebook has no video ${videoId}`);
        if (typeof outcome === 'object') {
          v.status = 'error';
          v.why = outcome.failed;
          return;
        }
        v.status = 'ready';
        fbPost(v.page, v.description, videoId);
      },
      linkInstagram(pageRef: string, instagramRef: string, options: { id?: string } = {}) {
        if (!fb.accounts.has(pageRef)) throw new Error(`Facebook has no Page ${pageRef}`);
        if (!ig.accounts.has(instagramRef)) throw new Error(`Instagram has no account ${instagramRef}`);
        fbInstagram.set(pageRef, { ref: instagramRef, id: options.id ?? instagramRef });
      },
      instagramPublishTakenThen(answer: { code: number; status: number }) {
        igPublishThen = answer;
      },
      instagramPublishesTakenThen: () => igPublishesTakenThen,
      instagramFigures(mediaId: string, figures: Readonly<Record<string, number>>) {
        const post = [...ig.accounts.values()].flatMap((a) => a.posts).find((p) => p.id === mediaId);
        if (!post) throw new Error(`Instagram has no post ${mediaId}`);
        Object.assign(post.figures, figures);
      },
    }),
    threads: th.api,
    x: Object.assign(xn.api, {
      postOutside(ref: string, caption: string) {
        const owner = xn.accounts.get(ref);
        if (!owner) throw new Error(`X has no account ${ref}`);
        const tweet = digits();
        owner.posts.push({ id: tweet, caption, permalink: `https://x.com/${owner.name}/status/${tweet}`, createdAt: now(), figures: {} });
        return tweet;
      },
    }),
    googleAds: Object.assign(ga.api, { rows: ads.rows, mutates: ads.mutates }),
    googleBusiness: Object.assign(gb.api, {
      location: (ref: string) => gbLocation(ref),
      reject(postName: string) {
        const post = gbPosts.get(postName);
        if (!post) throw new Error(`Google has no post ${postName}`);
        post.state = 'REJECTED';
      },
      places(ref: string, places: readonly { title: string; town: string; verified?: boolean; placeId?: string | null }[]) {
        if (!gb.accounts.has(ref)) throw new Error(`Google has no account ${ref}`);
        const made = places.map((p) => ({ id: digits(), title: p.title, town: p.town, verified: p.verified !== false, placeId: p.placeId === undefined ? `ChIJ${randomBytes(9).toString('hex')}` : p.placeId, reviews: [] }));
        gbPlaces.set(ref, made);
        return made.map((p) => `accounts/${ref}/locations/${p.id}`);
      },
      leave(location: string, review: { rating: number; body: string; author: string }) {
        const at = gbPlace(location);
        if (!at) throw new Error(`Google has no location ${location}`);
        const when = new Date(now()).toISOString();
        const made = { id: id('rv'), rating: review.rating, comment: review.body, author: review.author, createTime: when, updateTime: when, reply: null };
        at.place.reviews.push(made);
        return made.id;
      },
      reviewsAt(location: string) {
        const at = gbPlace(location);
        if (!at) throw new Error(`Google has no location ${location}`);
        return [...at.place.reviews].reverse().map((r) => ({ id: r.id, rating: r.rating, body: r.comment, reply: r.reply?.comment ?? null }));
      },
    }),
    pinterest: Object.assign(pn.api, {
      boards: (ref: string) => boardsOf(ref).map((b) => ({ id: b.id, name: b.name, pins: [...b.pins].reverse() })),
    }),
    linkedin: Object.assign(li.api, {
      page(ref: string) {
        const page = pageOf(ref);
        return { id: page.id, posts: [...page.posts].reverse() };
      },
      postOnPage(ref: string, caption: string) {
        const urn = `urn:li:share:${digits()}`;
        pageOf(ref).posts.push({ id: urn, caption, permalink: `https://www.linkedin.com/feed/update/${urn}/`, createdAt: now(), figures: {} });
        return urn;
      },
      setFigures(urn: string, figures: { likes?: number; comments?: number }) {
        const post = [...li.accounts.values(), ...liPages.values()].flatMap((a) => a.posts).find((p) => p.id === urn);
        if (!post) throw new Error(`LinkedIn has no post ${urn}`);
        Object.assign(post.figures, figures);
      },
    }),
    media(name, bytes, type) {
      const path = `/files/${randomBytes(4).toString('hex')}/${name}`;
      files.set(path, { bytes: pictureBytes(type, bytes) ?? 'x'.repeat(bytes), type });
      return `https://${MEDIA_HOST}${path}`;
    },
    comments,
    failComments(reason) {
      commentFailure = reason;
    },
    commentsTakenThen(answer) {
      takenThen = answer;
    },
    picture(name) {
      const path = `/files/${randomBytes(4).toString('hex')}/${name}`;
      files.set(path, { bytes: Buffer.from(TINY_PNG, 'base64'), type: 'image/png' });
      return `https://${MEDIA_HOST}${path}`;
    },
    apps,
    reset() {
      for (const [host, handler] of handlers) http.serve(host, handler);
      files.clear();
      ads.reset();
      gbPlaces.clear();
      containers.clear();
      publishes.clear();
      sessions.clear();
      videos.clear();
      photos.clear();
      fbVideos.clear();
      fbAttached.clear();
      fbPublish.clear();
      fbInstagram.clear();
      igPublishThen = null;
      igPublishesTakenThen = 0;
      thContainers.clear();
      liPages.clear();
      liUploads.clear();
      liMedia.clear();
      xMedia.clear();
      pnBoards.clear();
      pnMedia.clear();
      gbPosts.clear();
      comments.length = 0;
      commentFailure = null;
      takenThen = null;
      for (const n of [ig, tt, yt, fb, th, li, xn, pn, gb, ga]) {
        n.accounts.clear();
        n.codes.clear();
        n.tokens.clear();
        n.calls.length = 0;
      }
    },
  };
}
