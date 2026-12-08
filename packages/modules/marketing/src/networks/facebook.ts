// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { appSecretProof } from '@mados/networks';
import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, graphNext, pagedPosts, readToOf, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';

const NAME = 'facebook';
const LABEL = 'Facebook';
const SCOPES = [
  'pages_show_list',
  'pages_manage_posts',
  'pages_read_engagement',
  'read_insights',
  'business_management',
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_insights',
];
const DAY_MS = 86_400_000;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const PHOTO_TYPES = new Set(['jpg', 'jpeg', 'png', 'gif', 'tif', 'tiff', 'heif', 'heic', 'webp', 'bmp']);
const POST_FIELDS = 'id,message,permalink_url,created_time,attachments{media_type,target{id}},shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)';

interface Staged {
  photos: string[];
}

function extension(name: string, url: string): string | null {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1];
  return ext === undefined ? null : ext.toLowerCase();
}

export function facebook(app: AppCredentials, deps: AdapterDeps, options: { version?: string } = {}): LiveNetwork<Staged> {
  const { keeper, signIn, stages, now } = deps;
  const graph = `https://graph.facebook.com/${options.version ?? 'v24.0'}`;
  const http = callerFor(deps.network, ['graph.facebook.com']);

  function failure(answer: Answer, what: string): Trouble {
    const e = obj(obj(answer.json())['error']);
    const code = num(e['code']);
    const sub = num(e['error_subcode']);
    const said = str(e['error_user_msg']) ?? str(e['message']) ?? `answered ${answer.status}`;
    const reason = `${LABEL} refused ${what}: ${said}`;
    const extra = { code: code === undefined ? String(answer.status) : String(code), retryAfterSeconds: retryAfter(answer) };
    if (code === 190 || code === 102 || (sub !== undefined && [458, 459, 460, 463, 464, 467, 492].includes(sub))) {
      return new Trouble('revoked', `${LABEL} no longer accepts this Page's sign-in (${said}). Connect it again.`, extra);
    }
    if (code !== undefined && [4, 17, 32, 613, 80001].includes(code)) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 900 });
    if (code === 368) return new Trouble('throttled', `${LABEL} is holding posts from this Page for now: ${said}`, { ...extra, retryAfterSeconds: 3600 });
    if (code === 1 || code === 2) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 60 });
    if (code === 100 && sub === 33) return new Trouble('gone', `${LABEL} has no such post or Page any more.`, extra);
    if (code === 506) return new Trouble('refused', `${LABEL} refused the post as a duplicate of one the Page just made.`, extra);
    if (code === 10 || code === 200) return new Trouble('refused', `${LABEL} does not allow this with the Page's sign-in here (${said}); connect the Page again and allow posting.`, extra);
    if (code === undefined) return new Trouble(kindOfStatus(answer.status), reason, extra);
    return new Trouble('refused', reason, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    const body = obj(answer.json());
    if (answer.status >= 200 && answer.status < 300 && body['error'] === undefined) return body;
    throw failure(answer, what);
  }

  const credentials = (token: string) => ({ access_token: token, appsecret_proof: appSecretProof(app.clientSecret, token) });
  const get = (path: string, token: string, query: Record<string, string>, what: string, timeoutMs?: number) =>
    call({ method: 'GET', url: `${graph}${path}?${new URLSearchParams({ ...query, ...credentials(token) }).toString()}`, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what);
  const bare = (path: string, query: Record<string, string>, what: string) => call({ method: 'GET', url: `${graph}${path}?${new URLSearchParams(query).toString()}`, timeoutMs: 30_000 }, what);
  const post = (path: string, token: string, form: Record<string, string>, what: string, timeoutMs?: number) =>
    call({ method: 'POST', url: `${graph}${path}`, form: { ...form, ...credentials(token) }, ...(timeoutMs === undefined ? {} : { timeoutMs }) }, what);

  const policy: RefreshPolicy = {
    label: LABEL,
    app: fingerprint(app.clientId),
    due: () => false,
    refresh: () => Promise.reject(new Trouble('revoked', `${LABEL}'s sign-in cannot be renewed here. Connect the Page again.`)),
  };

  function pageToken(access: { tokens: { extra?: Readonly<Record<string, string>> } }, page: string): string {
    const token = access.tokens.extra?.[`page:${page}`];
    if (token === undefined) throw new Trouble('revoked', `${LABEL}'s sign-in here no longer covers this Page. Connect it again.`);
    return token;
  }

  async function tokensOf(reference: string) {
    const got = await keeper.tokens(reference, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got;
  }

  async function pagesOf(userToken: string): Promise<{ id: string; name: string; token: string }[]> {
    const pages = new Map<string, { id: string; name: string; token: string }>();
    let url: string | undefined = `${graph}/me/accounts?${new URLSearchParams({ fields: 'id,name,access_token,tasks', limit: '100', ...credentials(userToken) }).toString()}`;
    for (let page = 0; url !== undefined && page < 20; page++) {
      const got: Record<string, unknown> = await call({ method: 'GET', url, timeoutMs: 30_000 }, "reading the Pages shared");
      for (const p of Array.isArray(got['data']) ? got['data'].map(obj) : []) {
        const id = str(p['id']);
        const token = str(p['access_token']);
        const tasks = Array.isArray(p['tasks']) ? p['tasks'].filter((t): t is string => typeof t === 'string') : null;
        if (id === undefined || token === undefined || (tasks !== null && !tasks.includes('CREATE_CONTENT') && !tasks.includes('MANAGE'))) continue;
        pages.set(id, { id, name: str(p['name']) ?? id, token });
      }
      const next = str(obj(got['paging'])['next']);
      if (next === undefined) break;
      const nextPage = new URL(next);
      if (nextPage.origin !== 'https://graph.facebook.com') break;
      for (const [key, value] of Object.entries(credentials(userToken))) nextPage.searchParams.set(key, value);
      url = nextPage.toString();
    }
    return [...pages.values()];
  }

  async function linkedInstagram(pages: readonly { id: string; token: string }[]): Promise<{ ref: string; name: string; page: string }[]> {
    const out = new Map<string, { ref: string; name: string; page: string }>();
    for (const page of pages) {
      let got: Record<string, unknown>;
      try {
        got = await get(`/${page.id}`, page.token, { fields: 'instagram_business_account{id,username,name,profile_picture_url}' }, "reading the Page's Instagram account", 30_000);
      } catch (error) {
        if (error instanceof Trouble && error.kind === 'revoked') throw error;
        continue;
      }
      const ig = obj(got['instagram_business_account']);
      const ref = str(ig['id']);
      const username = str(ig['username']);
      if (ref === undefined || out.has(ref)) continue;
      out.set(ref, { ref, name: username === undefined ? (str(ig['name']) ?? ref) : `@${username}`, page: page.id });
    }
    return [...out.values()];
  }

  const urlOf = (page: string, id: string): string => {
    const [owner, item] = id.includes('_') ? id.split('_') : [page, id];
    return `https://www.facebook.com/${owner ?? page}/posts/${item ?? id}`;
  };

  async function recentPage(token: string, page: string, limit: number, cursor: string | null): Promise<PostsPage> {
    const got = await get(`/${page}/published_posts`, token, { fields: POST_FIELDS, limit: String(limit), ...(cursor === null ? {} : { after: cursor }) }, "reading the Page's posts");
    return { items: Array.isArray(got['data']) ? got['data'].map(obj) : [], next: graphNext(got) };
  }

  async function recent(token: string, page: string, limit: number): Promise<Record<string, unknown>[]> {
    return (await recentPage(token, page, limit, null)).items;
  }

  const videoOf = (p: Record<string, unknown>): string | undefined => {
    for (const a of Array.isArray(obj(p['attachments'])['data']) ? (obj(p['attachments'])['data'] as unknown[]).map(obj) : []) {
      const type = str(a['media_type']);
      if (type === 'video' || type === 'reel') return str(obj(a['target'])['id']);
    }
    return undefined;
  };

  return {
    name: NAME,
    label: LABEL,
    kind: 'page',
    signInUrl: 'https://www.facebook.com/dialog/oauth',
    rules: { maxText: 63_206, maxImages: 10, maxVideos: 1, maxVideoSeconds: 240 * 60, maxBytes: null, needsMedia: false, firstComment: app.comments === true },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: ['impressions', 'reach', 'engagement', 'likes', 'comments', 'shares', 'clicks'],
    competitors: false,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), response_type: 'code', scope: [...SCOPES, ...(app.comments === true ? ['pages_manage_engagement'] : [])].join(','), state });
        return `https://www.facebook.com/${options.version ?? 'v24.0'}/dialog/oauth?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const videos = version.media.filter((m) => m.kind === 'video');
      if (videos.length > 0 && version.media.length > videos.length) problems.push({ field: 'media', message: `${LABEL} takes photos or one video in a post, not both.` });
      for (const m of version.media) {
        if (m.kind !== 'image') continue;
        const what = m.name || 'A photo';
        const ext = extension(m.name, m.url);
        if (ext !== null && !PHOTO_TYPES.has(ext)) problems.push({ field: 'media', message: `${LABEL} takes JPEG, PNG, GIF, TIFF, HEIF or WebP photos; ${what} is not one.` });
        if (m.bytes !== null && m.bytes > MAX_PHOTO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes photos up to 4 MB; ${what} is larger.` });
      }
      if (videos.length > 0 && version.firstComment !== null && version.firstComment.trim() !== '') problems.push({ field: 'firstComment', message: `${LABEL} takes a first comment on text and photo posts, not on a video.` });
      const title = version.options?.['title'];
      if (title !== undefined && title !== null && (typeof title !== 'string' || videos.length === 0)) problems.push({ field: 'options', key: 'title', message: `${LABEL}'s title is text, for a post with a video.` });
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const exchanged = await bare('/oauth/access_token', { client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: signIn.redirectUri(NAME), code }, 'the sign-in');
        const short = str(exchanged['access_token']);
        if (short === undefined) return { ok: false, reason: `${LABEL} handed back no token.` };
        const long = await bare('/oauth/access_token', { grant_type: 'fb_exchange_token', client_id: app.clientId, client_secret: app.clientSecret, fb_exchange_token: short }, 'the long-lived sign-in');
        const user = str(long['access_token']);
        if (user === undefined) return { ok: false, reason: `${LABEL} handed back no long-lived token.` };
        const seconds = num(long['expires_in']);
        const permissions = await get('/me/permissions', user, {}, 'reading what the sign-in granted');
        const granted = (Array.isArray(permissions['data']) ? permissions['data'].map(obj) : []).filter((p) => p['status'] === 'granted').map((p) => str(p['permission']) ?? '');
        const me = await get('/me', user, { fields: 'id,name' }, 'reading who signed in');
        const subject = str(me['id']);
        if (subject === undefined) return { ok: false, reason: `${LABEL} did not say who signed in.` };
        const pages = await pagesOf(user);
        if (pages.length === 0) return { ok: false, reason: `The sign-in shared no Page this person can post to. Sign in again and choose the Pages to connect.` };
        const rights = ['read', ...(granted.includes('pages_manage_posts') ? ['publish'] : [])];
        const instagram = rights.includes('publish') && granted.includes('instagram_basic') && granted.includes('instagram_content_publish') ? await linkedInstagram(pages) : [];
        const accounts = [...pages.map((p) => ({ ref: p.id, name: p.name })), ...instagram.map((i) => ({ ref: i.ref, name: i.name, network: 'instagram' }))];
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const extra: Record<string, string> = { scope: granted.join(',') };
        for (const p of pages) extra[`page:${p.id}`] = p.token;
        for (const i of instagram) extra[`ig:${i.ref}`] = i.page;
        const token = await keeper.keep(context.place, {
          network: NAME,
          subject,
          refs: [...pages.map((p) => p.id), ...instagram.map((i) => i.ref)],
          tokens: { access: user, refresh: null, expiresAt: seconds === undefined ? null : now() + seconds * 1000, refreshExpiresAt: null, extra },
          app: fingerprint(app.clientId),
        });
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(token, ref, postId) {
      try {
        const got = await tokensOf(token);
        await call({ method: 'DELETE', url: `${graph}/${postId}?${new URLSearchParams(credentials(pageToken(got, ref))).toString()}` }, 'deleting the post');
        return { ok: true };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async posts(token, ref, since) {
      try {
        const got = await tokensOf(token);
        const access = pageToken(got, ref);
        const out = new Map<string, NetworkPost>();
        const byVideo = new Map<string, NetworkPost>();
        const listed = await pagedPosts((cursor) => recentPage(access, ref, 20, cursor), 20, (p) => str(p['id']), (p) => Date.parse(str(p['created_time']) ?? ''), since);
        for (const p of listed.items) {
          const id = str(p['id']);
          if (id === undefined) continue;
          const publishedAt = str(p['created_time']) ?? new Date(now()).toISOString();
          const figures: Record<string, number> = {};
          const likes = num(obj(obj(p['reactions'])['summary'])['total_count']);
          const comments = num(obj(obj(p['comments'])['summary'])['total_count']);
          const shares = num(obj(p['shares'])['count']) ?? 0;
          if (likes !== undefined) figures['likes'] = likes;
          if (comments !== undefined) figures['comments'] = comments;
          figures['shares'] = shares;
          if (now() - Date.parse(publishedAt) < 30 * DAY_MS) {
            try {
              const insights = await get(`/${id}/insights`, access, { metric: 'post_media_view,post_total_media_view_unique,post_clicks' }, "reading a post's figures");
              for (const entry of Array.isArray(insights['data']) ? insights['data'].map(obj) : []) {
                const value = Array.isArray(entry['values']) ? num(obj(entry['values'][0])['value']) : undefined;
                const name = str(entry['name']);
                if (value === undefined) continue;
                if (name === 'post_media_view') figures['impressions'] = value;
                if (name === 'post_total_media_view_unique') figures['reach'] = value;
                if (name === 'post_clicks') figures['clicks'] = value;
              }
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          const parts = ['likes', 'comments', 'shares', 'clicks'].map((name) => figures[name]).filter((v): v is number => v !== undefined);
          if (parts.length > 0) figures['engagement'] = parts.reduce((a, b) => a + b, 0);
          const video = videoOf(p);
          const item: NetworkPost = { id, ...(video === undefined ? {} : { sentAs: video }), text: str(p['message']) ?? '', url: str(p['permalink_url']) ?? urlOf(ref, id), publishedAt, figures };
          out.set(id, item);
          if (video !== undefined) byVideo.set(video, item);
        }
        const fromList = [...out.values()];
        const failed: { sentAs: string; reason: string }[] = [];
        for (const stage of await stages.open(got.grant.place, NAME, ref)) {
          if (byVideo.has(stage.sentAs)) {
            if (stage.status === 'processing') await stages.mark(stage.id, { status: 'published', postId: byVideo.get(stage.sentAs)?.id ?? null });
            continue;
          }
          let status = stage.status;
          let reason = stage.reason;
          if (status === 'processing') {
            try {
              const v = obj((await get(`/${stage.sentAs}`, access, { fields: 'status' }, "reading the video's progress"))['status']);
              const said = str(v['video_status']);
              if (said === 'error' || said === 'expired') {
                const phase = obj(v['processing_phase']);
                const why = str(obj(Array.isArray(phase['errors']) ? phase['errors'][0] : undefined)['message']);
                status = 'failed';
                reason = `${LABEL} could not finish the video${why === undefined ? '.' : `: ${why}`}`;
                await stages.mark(stage.id, { status: 'failed', reason });
              }
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
              if (error instanceof Trouble && error.kind === 'gone') {
                status = 'failed';
                reason = `${LABEL} no longer has the video.`;
                await stages.mark(stage.id, { status: 'failed', reason });
              }
            }
          }
          if (status === 'failed') {
            failed.push({ sentAs: stage.sentAs, reason: reason ?? `${LABEL} could not finish the video.` });
            continue;
          }
          out.set(stage.sentAs, { id: stage.sentAs, sentAs: stage.sentAs, text: '', url: `https://www.facebook.com/${ref}/videos/${stage.sentAs}`, publishedAt: new Date(stage.createdAt).toISOString(), figures: {} });
        }
        return { ok: true, posts: [...out.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)), failed, ...readToOf(fromList, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (ref, id) => (/^\d+_\d+$/.test(id) ? urlOf(ref, id) : /^\d+$/.test(id) ? `https://www.facebook.com/${ref}/videos/${id}` : `https://www.facebook.com/${ref}`),

    async revoke(token) {
      await keeper.release(token, async (tokens) => {
        const answer = await http({ method: 'DELETE', url: `${graph}/me/permissions?${new URLSearchParams(credentials(tokens.access)).toString()}`, timeoutMs: 15_000 });
        if (answer.status >= 400 && failure(answer, 'giving back the sign-in').kind !== 'revoked') throw failure(answer, 'giving back the sign-in');
      });
    },

    stageSeconds(payload) {
      return Math.max(5, 4 * payload.media.filter((m) => m.kind === 'image').length);
    },

    async stage(access: Access, ref: string, payload: SocialPayload): Promise<Staged> {
      const token = pageToken(access, ref);
      const photos: string[] = [];
      for (const m of payload.media) {
        if (m.kind !== 'image') continue;
        const made = await post(`/${ref}/photos`, token, { url: m.url, published: 'false' }, 'a photo of the post', 60_000);
        const id = str(made['id']);
        if (id === undefined) throw new Trouble('unavailable', `${LABEL} kept no photo for the post.`);
        photos.push(id);
      }
      return { photos };
    },

    async commit(access, ref, staged, payload, context) {
      const token = pageToken(access, ref);
      const video = payload.media.find((m) => m.kind === 'video');
      const text = payload.text;
      await context.remember({ kind: video ? 'video' : 'feed' });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        if (video) {
          const title = typeof payload.options?.['title'] === 'string' ? payload.options['title'].trim() : '';
          const made = await post(`/${ref}/videos`, token, { file_url: video.url, description: text, published: 'true', ...(title === '' ? {} : { title: cut(title, 255) }) }, 'publishing the video', 10_000);
          const id = str(made['id']);
          if (id === undefined) return { result: { status: 'sent' } };
          return { result: { status: 'sent', providerId: id }, processing: true };
        }
        const link = payload.link;
        const message = link !== null && staged.photos.length > 0 && !text.includes(link) ? `${text}${text === '' ? '' : '\n\n'}${link}` : text;
        const form: Record<string, string> = {
          message,
          published: 'true',
          fields: 'id,permalink_url',
          ...(staged.photos.length > 0 ? { attached_media: JSON.stringify(staged.photos.map((id) => ({ media_fbid: id }))) } : {}),
          ...(link !== null && staged.photos.length === 0 ? { link } : {}),
        };
        const made = await post(`/${ref}/feed`, token, form, 'publishing the post', 10_000);
        const id = str(made['id']);
        return { result: id === undefined ? { status: 'sent' } : { status: 'sent', providerId: id } };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    ...(app.comments === true
      ? {
          async comment(access: Access, ref: string, postId: string, text: string) {
            const made = await post(`/${postId}/comments`, pageToken(access, ref), { message: cut(text, 8000) }, 'the first comment', 15_000);
            const id = str(made['id']);
            if (id === undefined) throw new Unreached(`${LABEL} named no comment for it.`, false);
            return { id };
          },
        }
      : {}),

    async find(access, ref, state, payload, since) {
      try {
        const token = pageToken(access, ref);
        const text = payload?.text.trim() ?? null;
        for (const p of await recent(token, ref, 15)) {
          const id = str(p['id']);
          const at = Date.parse(str(p['created_time']) ?? '');
          if (id === undefined || !(at >= since - 60_000)) continue;
          const message = (str(p['message']) ?? '').trim();
          if (text === null || message === text || message.startsWith(text)) return { providerId: state['kind'] === 'video' ? (videoOf(p) ?? id) : id };
        }
        return state['kind'] === 'video' && now() - since < 60 * 60_000 ? null : false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
