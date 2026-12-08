// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, kindOfStatus, num, obj, pause, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';
import { mediaReader } from './media.ts';

const NAME = 'x';
const LABEL = 'X';
const API = 'https://api.x.com/2';
const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access', 'media.write'];
const MAX_WEIGHT = 280;
const URL_WEIGHT = 23;
const READ_EVERY_MS = 6 * 60 * 60_000;
const SEGMENT = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_GIF_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const LINK = /https?:\/\/[^\s<>"]+/gi;

interface Staged {
  mediaIds: string[];
}

function weightOf(point: number): number {
  return (point >= 0 && point <= 4351) || (point >= 8192 && point <= 8205) || (point >= 8208 && point <= 8223) || (point >= 8242 && point <= 8247) ? 1 : 2;
}

export function weightedLength(text: string): number {
  let total = 0;
  const plain = text.normalize('NFC').replace(LINK, () => {
    total += URL_WEIGHT;
    return '';
  });
  for (const { segment } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(plain)) {
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(segment)) total += 2;
    else for (const ch of segment) total += weightOf(ch.codePointAt(0) ?? 0);
  }
  return total;
}

const withoutLinks = (text: string) => text.replace(LINK, '').replace(/\s+/g, ' ').trim();

function extension(name: string, url: string): string | null {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1];
  return ext === undefined ? null : ext.toLowerCase();
}

export function x(app: AppCredentials, deps: AdapterDeps): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const http = callerFor(deps.network, ['api.x.com']);
  const reader = mediaReader(deps.network);
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(app.clientId)}:${encodeURIComponent(app.clientSecret)}`).toString('base64')}`;
  const lastRead = new Map<string, number>();

  function failure(answer: Answer, what: string): Trouble {
    const body = obj(answer.json());
    const first = obj(Array.isArray(body['errors']) ? body['errors'][0] : undefined);
    const said = str(body['detail']) ?? str(first['message']) ?? str(body['error_description']) ?? str(body['title']) ?? `answered ${answer.status}`;
    const code = str(body['error']) ?? str(body['type']) ?? (num(first['code']) === undefined ? String(answer.status) : String(num(first['code'])));
    const reset = num(answer.headers.get('x-rate-limit-reset'));
    const extra = { code, retryAfterSeconds: retryAfter(answer) ?? (reset === undefined ? undefined : Math.max(1, Math.ceil(reset - now() / 1000))) };
    if (answer.status === 401 || code === 'invalid_grant' || (code === 'invalid_request' && /token/i.test(said))) {
      return new Trouble('revoked', `${LABEL} no longer accepts this account's sign-in (${said}). Connect it again.`, extra);
    }
    if (answer.status === 429) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 900 });
    if (/duplicate/i.test(said)) return new Trouble('refused', `${LABEL} refused the post as a duplicate of a recent one.`, extra);
    if (answer.status >= 500) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    return new Trouble(kindOfStatus(answer.status), `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    if (answer.status >= 200 && answer.status < 300) return obj(answer.json());
    throw failure(answer, what);
  }

  const api = (method: Call['method'], path: string, token: string, what: string, more: Partial<Call> = {}) =>
    call({ method, url: `${API}${path}`, ...more, headers: { authorization: `Bearer ${token}`, ...(more.headers ?? {}) } }, what);

  const tokensFrom = (body: Record<string, unknown>, previous: string | null): Tokens => {
    const access = str(body['access_token']);
    const seconds = num(body['expires_in']);
    if (access === undefined || seconds === undefined) throw new Trouble('unavailable', `${LABEL} handed back an incomplete sign-in.`);
    return { access, refresh: str(body['refresh_token']) ?? previous, expiresAt: now() + seconds * 1000, refreshExpiresAt: null, extra: { scope: str(body['scope']) ?? '' } };
  };

  const token = (form: Record<string, string>, what: string) =>
    call({ method: 'POST', url: `${API}/oauth2/token`, headers: { authorization: basic }, form: { ...form, client_id: app.clientId }, timeoutMs: 20_000 }, what);

  const policy: RefreshPolicy = {
    label: LABEL,
    app: fingerprint(app.clientId),
    due: (tokens, at) => tokens.expiresAt !== null && tokens.expiresAt - at < 10 * 60_000,
    async refresh(tokens) {
      if (tokens.refresh === null) throw new Trouble('revoked', `${LABEL}'s sign-in can no longer be renewed. Connect the account again.`);
      return tokensFrom(await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh }, 'renewing the sign-in'), tokens.refresh);
    },
  };

  async function tokensOf(reference: string): Promise<Tokens> {
    const got = await keeper.tokens(reference, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got.tokens;
  }

  async function upload(access: string, m: { url: string; kind: 'image' | 'video' }, name: string, signal: AbortSignal): Promise<string> {
    const gif = m.kind === 'image' && extension(name, m.url) === 'gif';
    const file = await reader.measure(m.url, "A media file's address");
    const limit = m.kind === 'video' ? MAX_VIDEO_BYTES : gif ? MAX_GIF_BYTES : MAX_IMAGE_BYTES;
    if (file.total > limit) throw new Trouble('refused', `${LABEL} takes ${m.kind === 'video' ? 'videos up to 512 MB' : gif ? 'GIFs up to 15 MB' : 'images up to 5 MB'}.`);
    const type = file.contentType.split(';')[0]?.trim() || (m.kind === 'video' ? 'video/mp4' : 'image/jpeg');
    const started = obj(
      (await api('POST', '/media/upload/initialize', access, "starting a media file's upload", {
        json: { media_type: type, total_bytes: file.total, media_category: m.kind === 'video' ? 'tweet_video' : gif ? 'tweet_gif' : 'tweet_image' },
        timeoutMs: 30_000,
      }))['data'],
    );
    const id = str(started['id']);
    if (id === undefined) throw new Trouble('unavailable', `${LABEL} gave no media to upload into.`);
    for (let at = 0, index = 0; at < file.total; at += SEGMENT, index++) {
      if (signal.aborted) throw new Trouble('unavailable', `The upload to ${LABEL} ran out of time.`);
      const form = new FormData();
      form.append('segment_index', String(index));
      form.append('media', new Blob([new Uint8Array(await reader.part(file, at, Math.min(file.total, at + SEGMENT)))]), 'media');
      const encoded = new Response(form);
      await api('POST', `/media/upload/${id}/append`, access, 'uploading a media file', {
        bytes: new Uint8Array(await encoded.arrayBuffer()),
        headers: { 'content-type': encoded.headers.get('content-type') ?? 'multipart/form-data' },
        timeoutMs: 300_000,
      });
    }
    let info = obj(obj((await api('POST', `/media/upload/${id}/finalize`, access, "finishing a media file's upload", { timeoutMs: 60_000 }))['data'])['processing_info']);
    for (;;) {
      const state = str(info['state']);
      if (state === undefined || state === 'succeeded') return id;
      if (state === 'failed') throw new Trouble('refused', `${LABEL} could not process a media file${str(obj(info['error'])['message']) === undefined ? '.' : `: ${str(obj(info['error'])['message']) ?? ''}`}`);
      await pause(Math.min(60, Math.max(1, num(info['check_after_secs']) ?? 5)) * 1000, signal);
      info = obj(obj((await api('GET', `/media/upload?${new URLSearchParams({ command: 'STATUS', media_id: id }).toString()}`, access, "checking a media file"))['data'])['processing_info']);
    }
  }

  async function recentPage(access: string, ref: string, count: number, next: string | null): Promise<PostsPage> {
    const got = await api('GET', `/users/${ref}/tweets?${new URLSearchParams({ max_results: String(count), 'tweet.fields': 'created_at,public_metrics', exclude: 'retweets,replies', ...(next === null ? {} : { pagination_token: next }) }).toString()}`, access, "reading the account's posts");
    return { items: Array.isArray(got['data']) ? got['data'].map(obj) : [], next: str(obj(got['meta'])['next_token']) ?? null };
  }

  async function recent(access: string, ref: string, count: number): Promise<Record<string, unknown>[]> {
    return (await recentPage(access, ref, count, null)).items;
  }

  const textOf = (payload: SocialPayload): string => (payload.link !== null && !payload.text.includes(payload.link) ? `${payload.text}${payload.text === '' ? '' : ' '}${payload.link}` : payload.text);

  return {
    name: NAME,
    label: LABEL,
    kind: 'profile',
    signInUrl: 'https://x.com/i/oauth2/authorize',
    rules: { maxText: 25_000, maxImages: 4, maxVideos: 1, maxVideoSeconds: 140, maxBytes: null, needsMedia: false, firstComment: true },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: ['impressions', 'likes', 'comments', 'shares'],
    competitors: false,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ response_type: 'code', client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), scope: SCOPES.join(' '), state, code_challenge: signIn.challenge(state), code_challenge_method: 'S256' });
        return `https://x.com/i/oauth2/authorize?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const text = version.link !== null && !version.text.includes(version.link) ? `${version.text} ${version.link}` : version.text;
      const weight = weightedLength(text);
      if (weight > MAX_WEIGHT) problems.push({ field: 'text', message: `${LABEL} takes 280 by its count (links count 23, emoji and most non-Latin characters 2); this version counts ${weight}.` });
      const videos = version.media.filter((m) => m.kind === 'video').length;
      const gifs = version.media.filter((m) => m.kind === 'image' && extension(m.name, m.url) === 'gif').length;
      if ((videos > 0 || gifs > 0) && version.media.length > 1) problems.push({ field: 'media', message: `${LABEL} takes up to 4 images, or one GIF or video, in a post.` });
      if (version.firstComment !== null && version.firstComment.trim() !== '' && weightedLength(version.firstComment) > MAX_WEIGHT) {
        problems.push({ field: 'firstComment', message: `${LABEL} takes a reply of 280 by its count; this one counts ${weightedLength(version.firstComment)}.` });
      }
      for (const m of version.media) {
        const what = m.name || 'A file';
        const gif = m.kind === 'image' && extension(m.name, m.url) === 'gif';
        const limit = m.kind === 'video' ? MAX_VIDEO_BYTES : gif ? MAX_GIF_BYTES : MAX_IMAGE_BYTES;
        if (m.bytes !== null && m.bytes > limit) problems.push({ field: 'media', message: `${LABEL} takes ${m.kind === 'video' ? 'videos up to 512 MB' : gif ? 'GIFs up to 15 MB' : 'images up to 5 MB'}; ${what} is larger.` });
      }
      return problems;
    },

    async connect(code, context) {
      if (!context || context.state === null) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const tokens = tokensFrom(await token({ grant_type: 'authorization_code', code, redirect_uri: signIn.redirectUri(NAME), code_verifier: signIn.verifier(context.state) }, 'the sign-in'), null);
        const granted = (tokens.extra?.['scope'] ?? '').split(/[ ,]+/).filter(Boolean);
        const me = obj((await api('GET', '/users/me?user.fields=username,name', tokens.access, 'reading who signed in'))['data']);
        const ref = str(me['id']);
        const username = str(me['username']);
        if (ref === undefined || username === undefined) return { ok: false, reason: `${LABEL} did not say which account signed in.` };
        const rights = ['read', ...(granted.length === 0 || granted.includes('tweet.write') ? ['publish'] : [])];
        const accounts = [{ ref, name: `@${username}` }];
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const reference = await keeper.keep(context.place, { network: NAME, subject: ref, refs: [ref], tokens, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token: reference, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(reference, _ref, postId) {
      try {
        await api('DELETE', `/tweets/${postId}`, (await tokensOf(reference)).access, 'deleting the post');
        return { ok: true };
      } catch (error) {
        if (error instanceof Trouble && error.kind === 'gone') return { ok: true };
        return refusalOf(error, LABEL);
      }
    },

    async posts(reference, ref, since) {
      const last = lastRead.get(ref);
      if (last !== undefined && now() - last < READ_EVERY_MS) return { ok: false, reason: `${LABEL}'s posts are read every six hours, as X charges for each read.` };
      try {
        const access = (await tokensOf(reference)).access;
        const out: NetworkPost[] = [];
        const listed = await pagedPosts((next) => recentPage(access, ref, 20, next), 20, (t) => str(t['id']), (t) => Date.parse(str(t['created_at']) ?? ''), since, 2);
        for (const t of listed.items) {
          const id = str(t['id']);
          if (id === undefined) continue;
          const metrics = obj(t['public_metrics']);
          const figures: Record<string, number> = {};
          const put = (to: string, from: string) => {
            const v = num(metrics[from]);
            if (v !== undefined) figures[to] = v;
          };
          put('impressions', 'impression_count');
          put('likes', 'like_count');
          put('comments', 'reply_count');
          const shares = (num(metrics['retweet_count']) ?? 0) + (num(metrics['quote_count']) ?? 0);
          if (metrics['retweet_count'] !== undefined || metrics['quote_count'] !== undefined) figures['shares'] = shares;
          out.push({ id, text: str(t['text']) ?? '', url: `https://x.com/i/status/${id}`, publishedAt: str(t['created_at']) ?? new Date(now()).toISOString(), figures });
        }
        lastRead.set(ref, now());
        return { ok: true, posts: out, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (_ref, id) => (/^\d+$/.test(id) ? `https://x.com/i/status/${id}` : 'https://x.com/'),

    async revoke(reference) {
      await keeper.release(reference, async (tokens) => {
        const answer = await http({
          method: 'POST',
          url: `${API}/oauth2/revoke`,
          headers: { authorization: basic },
          form: tokens.refresh === null ? { token: tokens.access, token_type_hint: 'access_token', client_id: app.clientId } : { token: tokens.refresh, token_type_hint: 'refresh_token', client_id: app.clientId },
          timeoutMs: 15_000,
        });
        if (answer.status >= 400 && failure(answer, 'giving back the sign-in').kind !== 'revoked') throw failure(answer, 'giving back the sign-in');
      });
    },

    stageSeconds(payload) {
      return payload.media.some((m) => m.kind === 'video') ? 45 : Math.max(5, 4 * payload.media.length);
    },

    async stage(access: Access, _ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      const mediaIds: string[] = [];
      for (const [i, m] of payload.media.entries()) {
        const current = (await access.renew()).access;
        mediaIds.push(await upload(current, m, payload.details?.[i]?.name ?? '', signal));
      }
      return { mediaIds };
    },

    async commit(access, _ref, staged, payload, context) {
      const body = { text: textOf(payload), ...(staged.mediaIds.length > 0 ? { media: { media_ids: staged.mediaIds } } : {}) };
      await context.remember({});
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        const made = obj((await api('POST', '/tweets', access.tokens.access, 'publishing the post', { json: body, timeoutMs: 10_000 }))['data']);
        const id = str(made['id']);
        return { result: id === undefined ? { status: 'sent' } : { status: 'sent', providerId: id } };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    async comment(access, _ref, postId, text) {
      const made = obj((await api('POST', '/tweets', access.tokens.access, 'the first comment', { json: { text, reply: { in_reply_to_tweet_id: postId } }, timeoutMs: 15_000 }))['data']);
      const id = str(made['id']);
      if (id === undefined) throw new Unreached(`${LABEL} named no reply for it.`, false);
      return { id };
    },

    async find(access, ref, _state, payload, since) {
      try {
        const text = payload === null ? null : withoutLinks(textOf(payload));
        for (const t of await recent(access.tokens.access, ref, 10)) {
          const id = str(t['id']);
          const at = Date.parse(str(t['created_at']) ?? '');
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || withoutLinks(str(t['text']) ?? '') === text) return { providerId: id };
        }
        return false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
