// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, pause, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';
import { mediaReader } from './media.ts';

const NAME = 'pinterest';
const LABEL = 'Pinterest';
const API = 'https://api.pinterest.com/v5';
const SCOPES = ['boards:read', 'pins:read', 'pins:write', 'user_accounts:read'];
const DAY_MS = 86_400_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const IMAGE_TYPES = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff']);

interface Staged {
  video: string | null;
}

function extension(name: string, url: string): string | null {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1];
  return ext === undefined ? null : ext.toLowerCase();
}

function signedForm(fields: Record<string, unknown>, contentType: string): { boundary: string; head: Uint8Array; tail: Uint8Array } {
  const boundary = `mados-${randomUUID()}`;
  const name = (value: string) => value.replace(/\r\n|\r|\n/g, '%0D%0A').replace(/"/g, '%22');
  const value = (text: string) => text.replace(/\r\n|\r|\n/g, '\r\n');
  let head = '';
  for (const [key, field] of Object.entries(fields)) if (typeof field === 'string') head += `--${boundary}\r\ncontent-disposition: form-data; name="${name(key)}"\r\n\r\n${value(field)}\r\n`;
  head += `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="video"\r\ncontent-type: ${contentType.replace(/[\r\n]/g, '')}\r\n\r\n`;
  return { boundary, head: Buffer.from(head, 'utf8'), tail: Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8') };
}

function uploadHost(url: string): string {
  const host = new URL(url).hostname;
  if (!/^pinterest-media-upload(?:-[a-z0-9-]+)?\.s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/.test(host)) throw new Trouble('unavailable', `${LABEL} gave an upload address we do not send to.`);
  return host;
}

export function pinterest(app: AppCredentials, deps: AdapterDeps): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const http = callerFor(deps.network, ['api.pinterest.com']);
  const reader = mediaReader(deps.network);
  const basic = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}`;

  function failure(answer: Answer, what: string, refreshing = false): Trouble {
    const body = obj(answer.json());
    const said = str(body['message']) ?? str(body['error_description']) ?? `answered ${answer.status}`;
    const extra = { code: num(body['code']) === undefined ? String(answer.status) : String(num(body['code'])), retryAfterSeconds: retryAfter(answer) };
    if (refreshing && answer.status === 401) return new Trouble('unavailable', `${LABEL} refused this server's app renewing a sign-in (${said}); fix its client id and secret.`, { ...extra, code: 'invalid_client' });
    if (answer.status === 401 || (refreshing && answer.status === 400)) return new Trouble('revoked', `${LABEL} no longer accepts this sign-in (${said}). Connect it again.`, extra);
    if (answer.status === 429) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 600 });
    if (answer.status >= 500) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    if (answer.status === 404) return new Trouble('gone', `${LABEL} has no such Pin or board any more.`, extra);
    return new Trouble(kindOfStatus(answer.status), `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string, refreshing = false): Promise<Record<string, unknown>> {
    const answer = await http(c);
    if (answer.status >= 200 && answer.status < 300) return obj(answer.json());
    throw failure(answer, what, refreshing);
  }

  const api = (method: Call['method'], path: string, token: string, what: string, more: Partial<Call> = {}) =>
    call({ method, url: `${API}${path}`, ...more, headers: { authorization: `Bearer ${token}`, ...(more.headers ?? {}) } }, what);

  const tokensFrom = (body: Record<string, unknown>, previous: string | null): Tokens => {
    const access = str(body['access_token']);
    const seconds = num(body['expires_in']);
    if (access === undefined || seconds === undefined) throw new Trouble('unavailable', `${LABEL} handed back an incomplete sign-in.`);
    const refreshSeconds = num(body['refresh_token_expires_in']);
    return {
      access,
      refresh: str(body['refresh_token']) ?? previous,
      expiresAt: now() + seconds * 1000,
      refreshExpiresAt: refreshSeconds === undefined ? null : now() + refreshSeconds * 1000,
      extra: { scope: str(body['scope']) ?? '' },
    };
  };

  const tokenCall = (form: Record<string, string>, what: string, refreshing: boolean) =>
    call({ method: 'POST', url: `${API}/oauth/token`, headers: { authorization: basic }, form, timeoutMs: 20_000 }, what, refreshing);

  const policy: RefreshPolicy = {
    label: LABEL,
    app: fingerprint(app.clientId),
    due: (tokens, at) => tokens.expiresAt !== null && tokens.expiresAt - at < 2 * DAY_MS,
    async refresh(tokens) {
      if (tokens.refresh === null) throw new Trouble('revoked', `${LABEL}'s sign-in can no longer be renewed. Connect it again.`);
      if (tokens.refreshExpiresAt !== null && tokens.refreshExpiresAt <= now()) throw new Trouble('revoked', `${LABEL}'s sign-in has ended. Connect it again.`);
      return tokensFrom(await tokenCall({ grant_type: 'refresh_token', refresh_token: tokens.refresh, continuous_refresh: 'true' }, 'renewing the sign-in', true), tokens.refresh);
    },
  };

  async function tokensOf(reference: string): Promise<Tokens> {
    const got = await keeper.tokens(reference, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got.tokens;
  }

  async function boardsOf(access: string): Promise<{ id: string; name: string }[]> {
    const boards: { id: string; name: string }[] = [];
    let bookmark: string | undefined;
    for (let page = 0; page < 20; page++) {
      const got = await api('GET', `/boards?${new URLSearchParams({ page_size: '100', ...(bookmark === undefined ? {} : { bookmark }) }).toString()}`, access, 'reading the boards');
      for (const b of Array.isArray(got['items']) ? got['items'].map(obj) : []) {
        const id = str(b['id']);
        if (id !== undefined) boards.push({ id, name: str(b['name']) ?? id });
      }
      bookmark = str(got['bookmark']);
      if (bookmark === undefined) break;
    }
    return boards;
  }

  async function pinsPage(access: string, board: string, count: number, bookmark: string | null): Promise<PostsPage> {
    const got = await api('GET', `/boards/${board}/pins?${new URLSearchParams({ page_size: String(count), ...(bookmark === null ? {} : { bookmark }) }).toString()}`, access, "reading the board's Pins");
    const next = str(got['bookmark']);
    return { items: Array.isArray(got['items']) ? got['items'].map(obj) : [], next: next === undefined || next === '' ? null : next };
  }

  async function pinsOf(access: string, board: string, count: number): Promise<Record<string, unknown>[]> {
    return (await pinsPage(access, board, count, null)).items;
  }

  const day = (at: number) => new Date(at).toISOString().slice(0, 10);

  const pinTime = (at: string | undefined): number => (at === undefined ? Number.NaN : Date.parse(at.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(at) ? at : `${at}Z`));

  async function uploadVideo(access: string, url: string, signal: AbortSignal): Promise<string> {
    const registered = await api('POST', '/media', access, "starting the video's upload", { json: { media_type: 'video' } });
    const media = str(registered['media_id']);
    const target = str(registered['upload_url']);
    if (media === undefined || target === undefined) throw new Trouble('unavailable', `${LABEL} gave no upload for the video.`);
    const file = await reader.measure(url, "The video's address");
    if (file.total > MAX_VIDEO_BYTES) throw new Trouble('refused', `${LABEL} takes videos up to ${MAX_VIDEO_BYTES / 1024 / 1024} MB here.`);
    const form = signedForm(obj(registered['upload_parameters']), file.contentType);
    const body = new Uint8Array(form.head.length + file.total + form.tail.length);
    body.set(form.head, 0);
    await reader.into(file, body, form.head.length);
    body.set(form.tail, form.head.length + file.total);
    const sent = await callerFor(deps.network, [uploadHost(target)])({
      method: 'POST',
      url: target,
      headers: { 'content-type': `multipart/form-data; boundary=${form.boundary}` },
      bytes: body,
      timeoutMs: 600_000,
    });
    if (sent.status < 200 || sent.status >= 300) throw new Trouble(sent.status >= 500 ? 'unavailable' : 'refused', `${LABEL}'s upload refused the video (${sent.status}).`);
    let wait = 5_000;
    for (;;) {
      await pause(wait, signal);
      const status = str((await api('GET', `/media/${media}`, access, "checking the video"))['status']);
      if (status === 'succeeded') return media;
      if (status === 'failed') throw new Trouble('refused', `${LABEL} could not process the video.`);
      wait = 15_000;
    }
  }

  return {
    name: NAME,
    label: LABEL,
    kind: 'page',
    signInUrl: 'https://www.pinterest.com/oauth/',
    rules: { maxText: 800, maxImages: 5, maxVideos: 1, maxVideoSeconds: 15 * 60, maxBytes: null, needsMedia: true, firstComment: false },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: ['impressions', 'clicks', 'shares'],
    competitors: false,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), response_type: 'code', scope: SCOPES.join(','), state });
        return `https://www.pinterest.com/oauth/?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const videos = version.media.filter((m) => m.kind === 'video').length;
      if (videos > 0 && version.media.length > 1) problems.push({ field: 'media', message: `${LABEL} takes images or one video in a Pin, not both.` });
      if (videos === 0 && version.media.length > 5) problems.push({ field: 'media', message: `${LABEL} takes at most 5 images in a carousel Pin.` });
      for (const m of version.media) {
        if (m.kind !== 'image') continue;
        const what = m.name || 'An image';
        const ext = extension(m.name, m.url);
        if (ext !== null && !IMAGE_TYPES.has(ext)) problems.push({ field: 'media', message: `${LABEL} takes JPEG, PNG, WebP, GIF, BMP or TIFF images; ${what} is not one.` });
        if (m.bytes !== null && m.bytes > MAX_IMAGE_BYTES) problems.push({ field: 'media', message: `${LABEL} takes images up to 20 MB; ${what} is larger.` });
      }
      const title = version.options?.['title'];
      if (title !== undefined && title !== null && (typeof title !== 'string' || [...title].length > 100)) problems.push({ field: 'options', key: 'title', message: `${LABEL}'s title is text of at most 100 characters.` });
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const tokens = tokensFrom(await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: signIn.redirectUri(NAME), continuous_refresh: 'true' }, 'the sign-in', false), null);
        const granted = (tokens.extra?.['scope'] ?? '').split(/[ ,]+/).filter(Boolean);
        const user = await api('GET', '/user_account', tokens.access, 'reading who signed in');
        const username = str(user['username']);
        if (username === undefined) return { ok: false, reason: `${LABEL} did not say who signed in.` };
        const boards = await boardsOf(tokens.access);
        if (boards.length === 0) return { ok: false, reason: `This ${LABEL} account has no board to post to. Make a board on Pinterest, then connect again.` };
        const rights = ['read', ...(granted.length === 0 || granted.includes('pins:write') ? ['publish'] : [])];
        const accounts = boards.map((b) => ({ ref: b.id, name: `${b.name} (${username})` }));
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const reference = await keeper.keep(context.place, { network: NAME, subject: str(user['id']) ?? username, refs: boards.map((b) => b.id), tokens, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token: reference, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(reference, _ref, postId) {
      try {
        await api('DELETE', `/pins/${postId}`, (await tokensOf(reference)).access, 'deleting the Pin');
        return { ok: true };
      } catch (error) {
        if (error instanceof Trouble && error.kind === 'gone') return { ok: true };
        return refusalOf(error, LABEL);
      }
    },

    async posts(reference, ref, since) {
      try {
        const access = (await tokensOf(reference)).access;
        const out: NetworkPost[] = [];
        const listed = await pagedPosts((bookmark) => pinsPage(access, ref, 25, bookmark), 25, (p) => str(p['id']), (p) => pinTime(str(p['created_at'])), since);
        for (const p of listed.items) {
          const id = str(p['id']);
          if (id === undefined) continue;
          const publishedAt = str(p['created_at']) ?? new Date(now()).toISOString();
          const figures: Record<string, number> = {};
          const created = pinTime(publishedAt);
          if (now() - created < 30 * DAY_MS) {
            try {
              const query = new URLSearchParams({ start_date: day(now() - 29 * DAY_MS), end_date: day(now()), metric_types: 'IMPRESSION,PIN_CLICK,OUTBOUND_CLICK,SAVE' });
              const got = obj((await api('GET', `/pins/${id}/analytics?${query.toString()}`, access, "reading a Pin's figures"))['all']);
              const summary = obj(got['summary_metrics']);
              const impressions = num(summary['IMPRESSION']);
              const clicks = (num(summary['PIN_CLICK']) ?? 0) + (num(summary['OUTBOUND_CLICK']) ?? 0);
              const saves = num(summary['SAVE']);
              if (impressions !== undefined) figures['impressions'] = impressions;
              if (summary['PIN_CLICK'] !== undefined || summary['OUTBOUND_CLICK'] !== undefined) figures['clicks'] = clicks;
              if (saves !== undefined) figures['shares'] = saves;
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          out.push({ id, text: str(p['description']) ?? '', url: `https://www.pinterest.com/pin/${id}/`, publishedAt: new Date(Number.isFinite(created) ? created : now()).toISOString(), figures });
        }
        return { ok: true, posts: out, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (_ref, id) => (/^\d+$/.test(id) ? `https://www.pinterest.com/pin/${id}/` : 'https://www.pinterest.com/'),

    revoke: (reference) => keeper.release(reference, () => Promise.resolve()),

    stageSeconds(payload) {
      return payload.media.some((m) => m.kind === 'video') ? 60 : 5;
    },

    async stage(access: Access, _ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      if (payload.media.length === 0) throw new Trouble('refused', `${LABEL} needs an image or a video for a Pin.`);
      const video = payload.media.find((m) => m.kind === 'video');
      return { video: video ? await uploadVideo((await access.renew()).access, video.url, signal) : null };
    },

    async commit(access, ref, staged, payload, context) {
      const given = payload.options?.['title'];
      const title = cut(typeof given === 'string' && given.trim() !== '' ? given.trim() : (payload.text.trim().split('\n')[0] ?? '').trim(), 100);
      const images = payload.media.filter((m) => m.kind === 'image');
      const source =
        staged.video !== null
          ? { source_type: 'video_id', media_id: staged.video, cover_image_key_frame_time: 0 }
          : images.length === 1
            ? { source_type: 'image_url', url: images[0]?.url }
            : { source_type: 'multiple_image_urls', items: images.map((m) => ({ url: m.url })) };
      const body = { board_id: ref, description: cut(payload.text, 800), ...(title === '' ? {} : { title }), ...(payload.link === null ? {} : { link: payload.link }), media_source: source };
      await context.remember({ board: ref });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        const made = await api('POST', '/pins', access.tokens.access, 'publishing the Pin', { json: body, timeoutMs: 10_000 });
        const id = str(made['id']);
        return { result: id === undefined ? { status: 'sent' } : { status: 'sent', providerId: id } };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    async find(access, ref, _state, payload, since) {
      try {
        const text = payload === null ? null : cut(payload.text, 800).trim();
        for (const p of await pinsOf(access.tokens.access, ref, 15)) {
          const id = str(p['id']);
          const raw = str(p['created_at']) ?? '';
          const at = Date.parse(raw.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`);
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || (str(p['description']) ?? '').trim() === text) return { providerId: id };
        }
        return false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
