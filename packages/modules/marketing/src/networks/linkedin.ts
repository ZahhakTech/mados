// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, pause, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';
import { mediaReader } from './media.ts';

const DAY_MS = 86_400_000;
const MAX_TEXT = 3000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

interface Staged {
  media: string[];
  video: boolean;
}

export function commentaryOf(text: string): string {
  const parts: string[] = [];
  let at = 0;
  for (const m of text.matchAll(/(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu)) {
    const start = (m.index ?? 0) + (m[1]?.length ?? 0);
    parts.push(text.slice(at, start).replace(RESERVED, (c) => `\\${c}`));
    parts.push(`{hashtag|\\#|${m[2] ?? ''}}`);
    at = start + 1 + (m[2]?.length ?? 0);
  }
  parts.push(text.slice(at).replace(RESERVED, (c) => `\\${c}`));
  return parts.join('');
}

export function linkedin(app: AppCredentials, deps: AdapterDeps, options: { pages: boolean; version?: string }): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const NAME = options.pages ? 'linkedin-page' : 'linkedin';
  const LABEL = options.pages ? 'LinkedIn Page' : 'LinkedIn';
  const SCOPES = options.pages ? ['rw_organization_admin', 'w_organization_social', 'r_organization_social'] : ['openid', 'profile', 'w_member_social'];
  const REST = 'https://api.linkedin.com/rest';
  const http = callerFor(deps.network, ['www.linkedin.com', 'api.linkedin.com']);
  const reader = mediaReader(deps.network);
  const versioned = { 'linkedin-version': options.version ?? '202609', 'x-restli-protocol-version': '2.0.0' };

  function failure(answer: Answer, what: string): Trouble {
    const body = obj(answer.json());
    const code = str(body['code']) ?? str(body['error']) ?? (num(body['serviceErrorCode']) === undefined ? undefined : String(num(body['serviceErrorCode'])));
    const said = str(body['message']) ?? str(body['error_description']) ?? `answered ${answer.status}`;
    const extra = { code: code ?? String(answer.status), retryAfterSeconds: retryAfter(answer) };
    if (answer.status === 401 || code === 'invalid_grant' || code === 'REVOKED_ACCESS_TOKEN' || code === 'EXPIRED_ACCESS_TOKEN') {
      return new Trouble('revoked', `${LABEL} no longer accepts this sign-in (${said}). Connect it again.`, extra);
    }
    if (answer.status === 429) return new Trouble('throttled', `${LABEL}'s daily limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 3600 });
    if (answer.status === 422 && /duplicate/i.test(said)) return new Trouble('refused', `${LABEL} refused the post as a duplicate of a recent one.`, extra);
    if (answer.status === 403) return new Trouble('refused', `${LABEL} does not allow this with the sign-in here (${said}).`, extra);
    if (answer.status >= 500) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    return new Trouble(kindOfStatus(answer.status), `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string): Promise<{ body: Record<string, unknown>; answer: Answer }> {
    const answer = await http(c);
    if (answer.status >= 200 && answer.status < 300) return { body: obj(answer.json()), answer };
    throw failure(answer, what);
  }

  const rest = (method: Call['method'], path: string, token: string, what: string, more: Partial<Call> = {}) =>
    call({ method, url: `${REST}${path}`, ...more, headers: { authorization: `Bearer ${token}`, ...versioned, ...(more.headers ?? {}) } }, what);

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

  const policy: RefreshPolicy = {
    label: LABEL,
    app: fingerprint(app.clientId),
    due: (tokens, at) => tokens.refresh !== null && tokens.expiresAt !== null && tokens.expiresAt - at < 7 * DAY_MS,
    async refresh(tokens) {
      if (tokens.refresh === null) throw new Trouble('revoked', `${LABEL}'s sign-in can no longer be renewed. Connect it again.`);
      const { body } = await call(
        { method: 'POST', url: 'https://www.linkedin.com/oauth/v2/accessToken', form: { grant_type: 'refresh_token', refresh_token: tokens.refresh, client_id: app.clientId, client_secret: app.clientSecret }, timeoutMs: 20_000 },
        'renewing the sign-in',
      );
      return tokensFrom(body, tokens.refresh);
    },
  };

  async function tokensOf(reference: string): Promise<Tokens> {
    const got = await keeper.tokens(reference, policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got.tokens;
  }

  const author = (ref: string) => (options.pages ? `urn:li:organization:${ref}` : `urn:li:person:${ref}`);
  const urlOf = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

  async function available(token: string, urn: string, signal: AbortSignal, video: boolean): Promise<void> {
    let wait = video ? 5_000 : 1_000;
    for (;;) {
      await pause(wait, signal);
      const { body } = await rest('GET', `/${video ? 'videos' : 'images'}/${encodeURIComponent(urn)}`, token, `checking the post's ${video ? 'video' : 'image'}`);
      const status = str(body['status']);
      if (status === 'AVAILABLE') return;
      if (status === 'PROCESSING_FAILED' || status === 'WAITING_UPLOAD_FAILED') {
        throw new Trouble('refused', `${LABEL} could not take the post's ${video ? 'video' : 'image'}${str(body['processingFailureReason']) === undefined ? '.' : `: ${str(body['processingFailureReason']) ?? ''}`}`);
      }
      wait = video ? 10_000 : 3_000;
    }
  }

  const uploadUrl = (value: unknown): string => {
    const url = str(value);
    if (url === undefined || !['www.linkedin.com', 'api.linkedin.com'].includes(new URL(url).hostname)) throw new Trouble('unavailable', `${LABEL} gave an upload address we do not send to.`);
    return url;
  };

  async function uploadImage(token: string, ref: string, url: string, signal: AbortSignal): Promise<string> {
    const { body } = await rest('POST', '/images?action=initializeUpload', token, "starting an image's upload", { json: { initializeUploadRequest: { owner: author(ref) } } });
    const value = obj(body['value']);
    const urn = str(value['image']);
    if (urn === undefined) throw new Trouble('unavailable', `${LABEL} gave no image to upload into.`);
    const file = await reader.whole(url, MAX_IMAGE_BYTES, "An image's address");
    const sent = await http({ method: 'PUT', url: uploadUrl(value['uploadUrl']), headers: { authorization: `Bearer ${token}`, 'content-type': file.contentType }, bytes: file.bytes, timeoutMs: 120_000 });
    if (sent.status < 200 || sent.status >= 300) throw failure(sent, 'uploading an image');
    await available(token, urn, signal, false);
    return urn;
  }

  async function uploadVideo(token: string, ref: string, url: string, signal: AbortSignal): Promise<string> {
    const file = await reader.measure(url);
    if (file.total > MAX_VIDEO_BYTES) throw new Trouble('refused', `${LABEL} takes videos up to 500 MB.`);
    const { body } = await rest('POST', '/videos?action=initializeUpload', token, "starting the video's upload", {
      json: { initializeUploadRequest: { owner: author(ref), fileSizeBytes: file.total, uploadCaptions: false, uploadThumbnail: false } },
    });
    const value = obj(body['value']);
    const urn = str(value['video']);
    if (urn === undefined) throw new Trouble('unavailable', `${LABEL} gave no video to upload into.`);
    const etags: string[] = [];
    for (const instruction of Array.isArray(value['uploadInstructions']) ? value['uploadInstructions'].map(obj) : []) {
      if (signal.aborted) throw new Trouble('unavailable', `The upload to ${LABEL} ran out of time.`);
      const first = num(instruction['firstByte']);
      const last = num(instruction['lastByte']);
      if (first === undefined || last === undefined || last < first || last >= file.total) throw new Trouble('unavailable', `${LABEL} named a part of the video that does not exist.`);
      const bytes = await reader.part(file, first, last + 1);
      const sent = await http({ method: 'PUT', url: uploadUrl(instruction['uploadUrl']), headers: { 'content-type': 'application/octet-stream' }, bytes, timeoutMs: 300_000 });
      if (sent.status < 200 || sent.status >= 300) throw failure(sent, 'uploading the video');
      const etag = sent.headers.get('etag');
      if (etag === undefined) throw new Trouble('unavailable', `${LABEL} did not confirm a part of the video.`);
      etags.push(etag);
    }
    if (etags.length === 0) throw new Trouble('unavailable', `${LABEL} named no part of the video to upload.`);
    await rest('POST', '/videos?action=finalizeUpload', token, "finishing the video's upload", { json: { finalizeUploadRequest: { video: urn, uploadToken: str(value['uploadToken']) ?? '', uploadedPartIds: etags } } });
    await available(token, urn, signal, true);
    return urn;
  }

  async function recentPage(token: string, ref: string, count: number, start: string | null): Promise<PostsPage> {
    const from = start === null ? 0 : Number(start);
    const { body } = await rest('GET', `/posts?${new URLSearchParams({ author: author(ref), q: 'author', count: String(count), start: String(from), sortBy: 'LAST_MODIFIED' }).toString()}`, token, "reading the Page's posts", {
      headers: { 'x-restli-method': 'FINDER' },
    });
    const items = Array.isArray(body['elements']) ? body['elements'].map(obj) : [];
    return { items, next: items.length < count ? null : String(from + count) };
  }

  async function recent(token: string, ref: string, count: number): Promise<Record<string, unknown>[]> {
    return (await recentPage(token, ref, count, null)).items;
  }

  return {
    name: NAME,
    label: LABEL,
    kind: options.pages ? 'page' : 'profile',
    signInUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    rules: { maxText: MAX_TEXT, maxImages: 20, maxVideos: 1, maxVideoSeconds: 30 * 60, maxBytes: null, needsMedia: false, firstComment: true },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    figures: options.pages ? ['likes', 'comments'] : [],
    competitors: false,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ response_type: 'code', client_id: app.clientId, redirect_uri: signIn.redirectUri(NAME), state, scope: SCOPES.join(' ') });
        return `https://www.linkedin.com/oauth/v2/authorization?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const videos = version.media.filter((m) => m.kind === 'video');
      if (videos.length > 0 && version.media.length > 1) problems.push({ field: 'media', message: `${LABEL} takes images or one video in a post, not both.` });
      for (const m of version.media) {
        const what = m.name || 'A file';
        if (m.kind === 'image' && m.bytes !== null && m.bytes > MAX_IMAGE_BYTES) problems.push({ field: 'media', message: `${LABEL} takes images up to 10 MB here; ${what} is larger.` });
        if (m.kind === 'video' && m.bytes !== null && m.bytes > MAX_VIDEO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes videos up to 500 MB; ${what} is larger.` });
        if (m.kind === 'video' && m.seconds !== null && m.seconds < 3) problems.push({ field: 'media', message: `${LABEL} takes videos of at least 3 seconds; ${what} is shorter.` });
      }
      if (version.firstComment !== null && [...version.firstComment].length > 1250) problems.push({ field: 'firstComment', message: `${LABEL} takes comments up to 1,250 characters.` });
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const { body } = await call(
          { method: 'POST', url: 'https://www.linkedin.com/oauth/v2/accessToken', form: { grant_type: 'authorization_code', code, redirect_uri: signIn.redirectUri(NAME), client_id: app.clientId, client_secret: app.clientSecret }, timeoutMs: 30_000 },
          'the sign-in',
        );
        const tokens = tokensFrom(body, null);
        const granted = (tokens.extra?.['scope'] ?? '').split(/[ ,]+/).filter(Boolean);
        const publishScope = options.pages ? 'w_organization_social' : 'w_member_social';
        const rights = ['read', ...(granted.length === 0 || granted.includes(publishScope) ? ['publish'] : [])];
        let subject: string;
        let accounts: { ref: string; name: string }[];
        if (options.pages) {
          const acls = await rest('GET', `/organizationAcls?${new URLSearchParams({ q: 'roleAssignee', role: 'ADMINISTRATOR', state: 'APPROVED', count: '100' }).toString()}`, tokens.access, 'reading the Pages this member runs');
          const elements = Array.isArray(acls.body['elements']) ? acls.body['elements'].map(obj) : [];
          subject = str(elements[0]?.['roleAssignee'])?.replace(/^urn:li:person:/, '') ?? '';
          accounts = [];
          for (const element of elements) {
            const id = /^urn:li:organization:(\d+)$/.exec(str(element['organization']) ?? '')?.[1];
            if (id === undefined || accounts.some((a) => a.ref === id)) continue;
            const org = await rest('GET', `/organizations/${id}`, tokens.access, "reading a Page's name");
            accounts.push({ ref: id, name: str(org.body['localizedName']) ?? `Page ${id}` });
          }
          if (accounts.length === 0 || subject === '') return { ok: false, reason: `This member runs no LinkedIn Page as an administrator.` };
        } else {
          const me = await call({ method: 'GET', url: 'https://api.linkedin.com/v2/userinfo', headers: { authorization: `Bearer ${tokens.access}` } }, 'reading who signed in');
          const sub = str(me.body['sub']);
          if (sub === undefined) return { ok: false, reason: `${LABEL} did not say who signed in.` };
          subject = sub;
          accounts = [{ ref: sub, name: str(me.body['name']) ?? LABEL }];
        }
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const token = await keeper.keep(context.place, { network: NAME, subject, refs: accounts.map((a) => a.ref), tokens, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(token, _ref, postId) {
      try {
        await rest('DELETE', `/posts/${encodeURIComponent(postId)}`, (await tokensOf(token)).access, 'deleting the post', { headers: { 'x-restli-method': 'DELETE' } });
        return { ok: true };
      } catch (error) {
        if (error instanceof Trouble && error.kind === 'gone') return { ok: true };
        return refusalOf(error, LABEL);
      }
    },

    async posts(token, ref, since) {
      if (!options.pages) return { ok: false, reason: `${LABEL} does not let apps read a member's posts, so their figures are not available.` };
      try {
        const access = (await tokensOf(token)).access;
        const out: NetworkPost[] = [];
        const listed = await pagedPosts((start) => recentPage(access, ref, 20, start), 20, (p) => str(p['id']), (p) => num(p['publishedAt']) ?? num(p['createdAt']), since);
        for (const p of listed.items) {
          const id = str(p['id']);
          if (id === undefined || (str(p['lifecycleState']) ?? 'PUBLISHED') !== 'PUBLISHED') continue;
          const at = num(p['publishedAt']) ?? num(p['createdAt']) ?? now();
          const figures: Record<string, number> = {};
          if (now() - at < 30 * DAY_MS) {
            try {
              const { body } = await rest('GET', `/socialActions/${encodeURIComponent(id)}`, access, "reading a post's figures");
              const likes = num(obj(body['likesSummary'])['totalLikes']);
              const comments = num(obj(body['commentsSummary'])['aggregatedTotalComments']) ?? num(obj(body['commentsSummary'])['totalFirstLevelComments']);
              if (likes !== undefined) figures['likes'] = likes;
              if (comments !== undefined) figures['comments'] = comments;
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          out.push({ id, text: str(p['commentary']) ?? '', url: urlOf(id), publishedAt: new Date(at).toISOString(), figures });
        }
        return { ok: true, posts: out, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (_ref, id) => (id.startsWith('urn:li:') ? urlOf(id) : 'https://www.linkedin.com/feed/'),

    async revoke(token) {
      await keeper.release(token, async (tokens) => {
        const answer = await http({ method: 'POST', url: 'https://www.linkedin.com/oauth/v2/revoke', form: { client_id: app.clientId, client_secret: app.clientSecret, token: tokens.access }, timeoutMs: 15_000 });
        if (answer.status >= 400 && answer.status !== 401) throw failure(answer, 'giving back the sign-in');
      });
    },

    stageSeconds(payload) {
      const video = payload.media.some((m) => m.kind === 'video');
      return video ? 60 : Math.max(5, 4 * payload.media.length);
    },

    async stage(access: Access, ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      const token = (await access.renew()).access;
      const video = payload.media.find((m) => m.kind === 'video');
      if (video) return { media: [await uploadVideo(token, ref, video.url, signal)], video: true };
      const media: string[] = [];
      for (const m of payload.media) media.push(await uploadImage(token, ref, m.url, signal));
      return { media, video: false };
    },

    async commit(access, ref, staged, payload, context) {
      const text = cut(payload.text, MAX_TEXT);
      const content =
        staged.media.length === 1
          ? { media: { id: staged.media[0] } }
          : staged.media.length > 1
            ? { multiImage: { images: staged.media.map((id) => ({ id })) } }
            : payload.link !== null
              ? { article: { source: payload.link, title: cut((text.split('\n')[0] ?? '').trim() || payload.link, 200) } }
              : undefined;
      const body = {
        author: author(ref),
        commentary: commentaryOf(text),
        visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        ...(content === undefined ? {} : { content }),
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      };
      await context.remember({ author: author(ref) });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        const { answer } = await rest('POST', '/posts', access.tokens.access, 'publishing the post', { json: body, timeoutMs: 10_000 });
        const id = answer.headers.get('x-restli-id') ?? answer.headers.get('x-linkedin-id');
        return { result: id === undefined ? { status: 'sent' } : { status: 'sent', providerId: id } };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    async comment(access, ref, postId, text) {
      const { body, answer } = await rest('POST', `/socialActions/${encodeURIComponent(postId)}/comments`, access.tokens.access, 'the first comment', {
        json: { actor: author(ref), object: postId, message: { text: commentaryOf(cut(text, 1250)) } },
        timeoutMs: 15_000,
      });
      const id = answer.headers.get('x-restli-id') ?? str(body['id']) ?? str(body['commentUrn']);
      if (id === undefined) throw new Unreached(`${LABEL} named no comment for it.`, false);
      return { id };
    },

    async find(access, ref, _state, payload, since) {
      if (!options.pages) return now() - since < 15 * 60_000 ? null : false;
      try {
        const text = payload === null ? null : commentaryOf(cut(payload.text, MAX_TEXT)).trim();
        for (const p of await recent(access.tokens.access, ref, 10)) {
          const id = str(p['id']);
          const at = num(p['createdAt']) ?? 0;
          if (id === undefined || at < since - 60_000) continue;
          const said = (str(p['commentary']) ?? '').trim();
          if (text === null || said === text) return { providerId: id };
        }
        return false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
