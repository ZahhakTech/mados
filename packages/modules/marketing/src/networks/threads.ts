// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, pause, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, graphNext, pagedPosts, readToOf, RESTAGE, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';

const NAME = 'threads';
const LABEL = 'Threads';
const SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_insights'];
const DAY_MS = 86_400_000;
const POLL_MS = 10_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;

interface Staged {
  container: string;
}

function extension(name: string, url: string): string | null {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1];
  return ext === undefined ? null : ext.toLowerCase();
}

export function threads(app: AppCredentials, deps: AdapterDeps, options: { version?: string } = {}): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const api = `https://graph.threads.net/${options.version ?? 'v1.0'}`;
  const http = callerFor(deps.network, ['graph.threads.net']);

  function failure(answer: Answer, what: string): Trouble {
    const e = obj(obj(answer.json())['error']);
    const code = num(e['code']);
    const sub = num(e['error_subcode']);
    const said = str(e['error_user_msg']) ?? str(e['message']) ?? `answered ${answer.status}`;
    const reason = `${LABEL} refused ${what}: ${said}`;
    const extra = { code: sub !== undefined ? String(sub) : code === undefined ? String(answer.status) : String(code), retryAfterSeconds: retryAfter(answer) };
    if (code === 190 || (sub !== undefined && [458, 460, 463, 467].includes(sub))) return new Trouble('revoked', `${LABEL} no longer accepts this profile's sign-in (${said}). Connect it again.`, extra);
    if (code !== undefined && [4, 17, 32, 613].includes(code)) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 900 });
    if (sub === 4279009 || code === 1 || code === 2) return new Trouble('unavailable', reason, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 30 });
    if (sub === 2207051 || sub === 4279013) return new Trouble('refused', `${LABEL} is restricting this profile's posts: ${said}`, extra);
    if (code === undefined) return new Trouble(kindOfStatus(answer.status), reason, extra);
    return new Trouble('refused', reason, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    const body = obj(answer.json());
    if (answer.status >= 200 && answer.status < 300 && body['error'] === undefined) return body;
    throw failure(answer, what);
  }

  const get = (path: string, token: string, query: Record<string, string>, what: string, timeoutMs?: number) =>
    call({ method: 'GET', url: `${api}${path}?${new URLSearchParams({ ...query, access_token: token }).toString()}`, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what);
  const post = (path: string, token: string, form: Record<string, string>, what: string, timeoutMs?: number) =>
    call({ method: 'POST', url: `${api}${path}`, form: { ...form, access_token: token }, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what);

  const longLived = (body: Record<string, unknown>): Tokens => {
    const access = str(body['access_token']);
    const seconds = num(body['expires_in']);
    if (access === undefined || seconds === undefined) throw new Trouble('unavailable', `${LABEL} handed back an incomplete sign-in.`);
    const at = now() + seconds * 1000;
    return { access, refresh: null, expiresAt: at, refreshExpiresAt: at };
  };

  const policy: RefreshPolicy = {
    label: LABEL,
    app: null,
    due: (tokens, at) => tokens.expiresAt !== null && tokens.expiresAt - at < 7 * DAY_MS,
    async refresh(tokens) {
      const got = await call(
        { method: 'GET', url: `https://graph.threads.net/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: tokens.access }).toString()}`, timeoutMs: 20_000 },
        'renewing the sign-in',
      );
      return longLived(got);
    },
  };

  async function tokensOf(reference: string): Promise<Tokens> {
    const got = await keeper.tokens(reference, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got.tokens;
  }

  async function ready(token: string, container: string, signal: AbortSignal, first: number): Promise<void> {
    let wait = first;
    for (;;) {
      await pause(wait, signal);
      const status = await get(`/${container}`, token, { fields: 'status,error_message' }, "checking the post's media");
      const code = str(status['status']);
      if (code === 'FINISHED' || code === 'PUBLISHED') return;
      if (code === 'ERROR' || code === 'EXPIRED') throw new Trouble('refused', `${LABEL} could not take the post's media: ${str(status['error_message']) ?? code}.`, { code: `container-${code.toLowerCase()}` });
      wait = POLL_MS;
    }
  }

  const postId = (id: string, permalink: string | undefined): string => {
    const m = permalink === undefined ? null : /threads\.(?:net|com)\/(@[A-Za-z0-9._]+\/post\/[A-Za-z0-9_-]+)/.exec(permalink);
    return m ? `${id}~${m[1] ?? ''}` : id;
  };

  async function recentPage(token: string, ref: string, limit: number, cursor: string | null): Promise<PostsPage> {
    const got = await get(`/${ref}/threads`, token, { fields: 'id,text,permalink,timestamp,media_type', limit: String(limit), ...(cursor === null ? {} : { after: cursor }) }, "reading the profile's posts");
    return { items: Array.isArray(got['data']) ? got['data'].map(obj) : [], next: graphNext(got) };
  }

  async function recent(token: string, ref: string, limit: number): Promise<Record<string, unknown>[]> {
    return (await recentPage(token, ref, limit, null)).items;
  }

  return {
    name: NAME,
    label: LABEL,
    kind: 'profile',
    signInUrl: 'https://threads.net/oauth/authorize',
    rules: { maxText: 500, maxImages: 20, maxVideos: 20, maxVideoSeconds: 5 * 60, maxBytes: null, needsMedia: false, firstComment: false },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: ['impressions', 'likes', 'comments', 'shares'],
    competitors: false,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), response_type: 'code', scope: SCOPES.join(','), state });
        return `https://threads.net/oauth/authorize?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      if (version.media.length > 20) problems.push({ field: 'media', message: `${LABEL} takes at most 20 items in one post.` });
      for (const m of version.media) {
        const what = m.name || 'A file';
        const ext = extension(m.name, m.url);
        if (m.kind === 'image') {
          if (!deps.variants && ext !== null && !['jpg', 'jpeg', 'png'].includes(ext)) problems.push({ field: 'media', message: `${LABEL} takes JPEG or PNG images only; ${what} is not one.` });
          if (m.bytes !== null && m.bytes > (deps.variants ? 40 * 1024 * 1024 : MAX_IMAGE_BYTES)) problems.push({ field: 'media', message: `${LABEL} takes images up to ${deps.variants ? 40 : 8} MB; ${what} is larger.` });
        } else {
          if (ext !== null && !['mp4', 'mov'].includes(ext)) problems.push({ field: 'media', message: `${LABEL} takes MP4 or MOV videos only; ${what} is not one.` });
          if (m.bytes !== null && m.bytes > MAX_VIDEO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes videos up to 1 GB; ${what} is larger.` });
        }
      }
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const exchanged = await call(
          {
            method: 'POST',
            url: 'https://graph.threads.net/oauth/access_token',
            form: { client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'authorization_code', redirect_uri: signIn.redirectUri(NAME), code: code.replace(/#_$/, '') },
            timeoutMs: 30_000,
          },
          'the sign-in',
        );
        const short = str(exchanged['access_token']);
        if (short === undefined) return { ok: false, reason: `${LABEL} handed back no token.` };
        const tokens = longLived(
          await call(
            { method: 'GET', url: `https://graph.threads.net/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: app.clientSecret, access_token: short }).toString()}`, timeoutMs: 30_000 },
            'the long-lived sign-in',
          ),
        );
        const me = await get('/me', tokens.access, { fields: 'id,username,name' }, "reading the profile");
        const ref = str(me['id']);
        const username = str(me['username']);
        if (ref === undefined || username === undefined) return { ok: false, reason: `${LABEL} did not say which profile signed in.` };
        const rights = ['read', 'publish'];
        const token = await keeper.keep(context.place, { network: NAME, subject: ref, refs: [ref], tokens, app: fingerprint(app.clientId) });
        return { ok: true, accounts: [{ ref, name: `@${username}` }], token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    remove: () => Promise.resolve({ ok: false, reason: `${LABEL} does not let this app delete posts; delete it in the Threads app.` }),

    async posts(token, ref, since) {
      try {
        const access = (await tokensOf(token)).access;
        const out: NetworkPost[] = [];
        const listed = await pagedPosts((cursor) => recentPage(access, ref, 20, cursor), 20, (m) => str(m['id']), (m) => Date.parse(str(m['timestamp']) ?? ''), since);
        for (const m of listed.items) {
          const id = str(m['id']);
          if (id === undefined) continue;
          const publishedAt = str(m['timestamp']) ?? new Date(now()).toISOString();
          const figures: Record<string, number> = {};
          if (now() - Date.parse(publishedAt) < 30 * DAY_MS) {
            try {
              const got = await get(`/${id}/insights`, access, { metric: 'views,likes,replies,reposts,quotes' }, "reading a post's figures");
              const values = new Map<string, number>();
              for (const entry of Array.isArray(got['data']) ? got['data'].map(obj) : []) {
                const name = str(entry['name']);
                const value = num(obj(entry['total_value'])['value']) ?? (Array.isArray(entry['values']) ? num(obj(entry['values'][0])['value']) : undefined);
                if (name !== undefined && value !== undefined) values.set(name, value);
              }
              const views = values.get('views');
              const likes = values.get('likes');
              const replies = values.get('replies');
              if (views !== undefined) figures['impressions'] = views;
              if (likes !== undefined) figures['likes'] = likes;
              if (replies !== undefined) figures['comments'] = replies;
              const reposts = values.get('reposts');
              const quotes = values.get('quotes');
              if (reposts !== undefined || quotes !== undefined) figures['shares'] = (reposts ?? 0) + (quotes ?? 0);
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          const permalink = str(m['permalink']);
          out.push({ id: postId(id, permalink), sentAs: id, text: str(m['text']) ?? '', url: permalink ?? 'https://www.threads.net/', publishedAt, figures });
        }
        return { ok: true, posts: out, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl(_ref, id) {
      const path = id.split('~')[1];
      return path === undefined ? 'https://www.threads.net/' : `https://www.threads.net/${path}`;
    },

    revoke: (token) => keeper.release(token, () => Promise.resolve()),

    stageSeconds(payload) {
      const videos = payload.media.filter((m) => m.kind === 'video').length;
      return payload.media.length > 1 ? 10 * payload.media.length : videos > 0 ? 40 : 5;
    },

    async stage(access: Access, ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      const token = (await access.renew()).access;
      const limit = await get(`/${ref}/threads_publishing_limit`, token, { fields: 'quota_usage,config' }, 'reading the daily posting limit');
      const quota = obj(Array.isArray(limit['data']) ? limit['data'][0] : undefined);
      const used = num(quota['quota_usage']);
      const total = num(obj(quota['config'])['quota_total']);
      if (used !== undefined && total !== undefined && used >= total) {
        throw new Trouble('throttled', `${LABEL} allows ${total} posts a day for this profile, and they are used; it goes once the day's count allows.`, { retryAfterSeconds: 3600 });
      }
      const text = cut(payload.text, 500);
      const variants = deps.variants;
      const media = variants
        ? await Promise.all(payload.media.map(async (m) => (m.kind === 'image' ? { ...m, url: await variants.jpeg(access.grant.place, m.url, { maxBytes: MAX_IMAGE_BYTES, keep: ['png'] }) } : m)))
        : payload.media;
      const item = (m: { url: string; kind: 'image' | 'video' }) => (m.kind === 'image' ? { media_type: 'IMAGE', image_url: m.url } : { media_type: 'VIDEO', video_url: m.url });
      if (media.length <= 1) {
        const m = media[0];
        const form: Record<string, string> = m
          ? { ...item(m), text }
          : { media_type: 'TEXT', text, ...(payload.link !== null ? { link_attachment: payload.link } : {}) };
        const made = await post(`/${ref}/threads`, token, form, "the post's container");
        const container = str(made['id']);
        if (container === undefined) throw new Trouble('unavailable', `${LABEL} made no container for the post.`);
        await ready(token, container, signal, m?.kind === 'video' ? 10_000 : 2_000);
        return { container };
      }
      const children: string[] = [];
      for (const m of media) {
        const made = await post(`/${ref}/threads`, token, { ...item(m), is_carousel_item: 'true' }, "a carousel item's container");
        const child = str(made['id']);
        if (child === undefined) throw new Trouble('unavailable', `${LABEL} made no container for a carousel item.`);
        await ready(token, child, signal, m.kind === 'video' ? 10_000 : 2_000);
        children.push(child);
      }
      const made = await post(`/${ref}/threads`, token, { media_type: 'CAROUSEL', children: children.join(','), text }, 'the carousel');
      const container = str(made['id']);
      if (container === undefined) throw new Trouble('unavailable', `${LABEL} made no container for the carousel.`);
      await ready(token, container, signal, 2_000);
      return { container };
    },

    async commit(access, ref, staged, _payload, context) {
      await context.remember({ container: staged.container });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      let published: Record<string, unknown>;
      try {
        published = await post(`/${ref}/threads_publish`, access.tokens.access, { creation_id: staged.container }, 'publishing the post', 10_000);
      } catch (error) {
        if (error instanceof Trouble && /expired/i.test(error.message)) throw new Trouble('unavailable', error.message, { code: RESTAGE });
        return { result: afterWrite(error) };
      }
      const id = str(published['id']);
      if (id === undefined) return { result: { status: 'sent' } };
      let permalink: string | undefined;
      try {
        permalink = str((await call({ method: 'GET', url: `${api}/${id}?${new URLSearchParams({ fields: 'permalink', access_token: access.tokens.access }).toString()}`, timeoutMs: 800 }, "reading the post's link"))['permalink']);
      } catch {
        permalink = undefined;
      }
      return { result: { status: 'sent', providerId: postId(id, permalink) } };
    },

    async find(access, ref, state, payload, since) {
      try {
        const token = access.tokens.access;
        const container = str(state['container']);
        if (container !== undefined) {
          const status = str((await get(`/${container}`, token, { fields: 'status' }, "checking the post's media"))['status']);
          if (status !== 'PUBLISHED') return false;
        }
        const text = payload?.text.trim() ?? null;
        for (const m of await recent(token, ref, 10)) {
          const at = Date.parse(str(m['timestamp']) ?? '');
          const id = str(m['id']);
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || (str(m['text']) ?? '').trim() === text) return { providerId: postId(id, str(m['permalink'])) };
        }
        return container !== undefined;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
