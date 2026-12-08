// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostSetting, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { fingerprint, type RefreshPolicy, type Tokens } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';

const NAME = 'tiktok';
const LABEL = 'TikTok';
const SCOPES = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.publish', 'video.upload', 'video.list'];
const API = 'https://open.tiktokapis.com/v2';
const MAX_VIDEO_TITLE = 2200;
const MAX_PHOTO_TITLE = 90;
const LEVELS = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'];
const MAX_DESCRIPTION = 4000;
const MAX_PHOTOS = 35;
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const LEVEL_LABELS: Readonly<Record<string, string>> = { PUBLIC_TO_EVERYONE: 'Everyone', MUTUAL_FOLLOW_FRIENDS: 'Friends', FOLLOWER_OF_CREATOR: 'Followers', SELF_ONLY: 'Only me' };

const SETTINGS: readonly PostSetting[] = [
  {
    key: 'privacyLevel',
    label: 'Who can watch',
    kind: 'choice',
    choices: LEVELS.map((value) => ({ value, label: LEVEL_LABELS[value] ?? value })),
    unset: 'Only me, until a person chooses who can watch (TikTok\'s rule)',
    help: 'TikTok offers each account its own choices; one this account does not offer is refused as the post goes.',
  },
  { key: 'disableComment', label: 'Turn off comments', kind: 'switch', unsetValue: false, unset: "As the account's own TikTok settings say" },
  { key: 'disableDuet', label: 'Turn off duets', kind: 'switch', unsetValue: false, unset: "As the account's own TikTok settings say", media: 'video' },
  { key: 'disableStitch', label: 'Turn off stitches', kind: 'switch', unsetValue: false, unset: "As the account's own TikTok settings say", media: 'video' },
  { key: 'brandContentToggle', label: 'Paid partnership (branded content)', kind: 'switch', unsetValue: false, unset: 'Not branded content', help: 'Branded content cannot be seen by only the account.' },
  { key: 'brandOrganicToggle', label: 'Promotes your own business', kind: 'switch', unsetValue: false, unset: 'Not marked as promoting your business' },
  { key: 'autoAddMusic', label: 'Add music automatically', kind: 'switch', unsetValue: false, unset: 'No music added', media: 'image' },
  { key: 'title', label: 'Title', kind: 'text', unset: "A video has none; photos take the post's first line", help: `Photos: at most ${MAX_PHOTO_TITLE} characters. A video's title goes before its words.` },
];

interface Staged {
  privacyLevel: string;
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  brandContent: boolean;
  brandOrganic: boolean;
  autoAddMusic: boolean;
  title: string | null;
  coverMs: number | null;
}

function photoType(name: string, url: string): boolean | null {
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})$/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1] ?? '').toLowerCase();
  if (ext === '') return null;
  return ['jpg', 'jpeg', 'webp'].includes(ext);
}

export function tiktok(app: AppCredentials, deps: AdapterDeps, options: { verifiedMedia?: readonly string[] } = {}): LiveNetwork<Staged> {
  const { keeper, signIn, stages, now } = deps;
  const http = callerFor(deps.network, ['open.tiktokapis.com']);
  const verified = (options.verifiedMedia ?? []).map((o) => o.replace(/\/+$/, ''));

  function failure(answer: Answer, what: string): Trouble {
    const body = obj(answer.json());
    const e = obj(body['error']);
    const code = str(e['code']) ?? str(body['error']) ?? String(answer.status);
    const said = str(e['message']) ?? str(body['error_description']) ?? `answered ${answer.status}`;
    const extra = { code, retryAfterSeconds: retryAfter(answer) };
    if (['access_token_invalid', 'invalid_grant', 'scope_not_authorized', 'scope_permission_missed'].includes(code)) {
      return new Trouble('revoked', `${LABEL} no longer accepts this account's sign-in (${said}). Connect it again.`, extra);
    }
    if (code === 'rate_limit_exceeded') return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 60 });
    if (code === 'spam_risk_too_many_posts' || code === 'reached_active_user_cap' || code === 'spam_risk_too_many_pending_share') {
      return new Trouble('throttled', `${LABEL} is not taking posts from this account for now: ${said}`, { ...extra, retryAfterSeconds: 3600 });
    }
    if (code === 'url_ownership_unverified') return new Trouble('refused', `${LABEL} takes media only from a verified address; use a file from the media library.`, extra);
    if (code === 'internal_error') return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    return new Trouble(code === String(answer.status) ? kindOfStatus(answer.status) : 'refused', `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    const body = obj(answer.json());
    const code = str(obj(body['error'])['code']);
    const oauthError = typeof body['error'] === 'string';
    if (answer.status >= 200 && answer.status < 300 && !oauthError && (code === undefined || code === 'ok')) return body;
    throw failure(answer, what);
  }

  const api = (path: string, token: string, json: unknown, what: string, query: Record<string, string> = {}, timeoutMs?: number) =>
    call(
      {
        method: 'POST',
        url: `${API}${path}${Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : ''}`,
        headers: { authorization: `Bearer ${token}` },
        json,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      },
      what,
    );

  const tokensOf = (body: Record<string, unknown>): Tokens => {
    const access = str(body['access_token']);
    const refresh = str(body['refresh_token']);
    const expires = num(body['expires_in']);
    const refreshExpires = num(body['refresh_expires_in']);
    if (access === undefined || refresh === undefined || expires === undefined) throw new Trouble('unavailable', `${LABEL} handed back an incomplete sign-in.`);
    return {
      access,
      refresh,
      expiresAt: now() + expires * 1000,
      refreshExpiresAt: refreshExpires === undefined ? null : now() + refreshExpires * 1000,
      extra: { scope: str(body['scope']) ?? '', openId: str(body['open_id']) ?? '' },
    };
  };

  const policy: RefreshPolicy = {
    label: LABEL,
    app: fingerprint(app.clientId),
    due: (tokens, at) => tokens.expiresAt !== null && tokens.expiresAt - at < 30 * 60_000,
    async refresh(tokens) {
      if (tokens.refresh === null) throw new Trouble('revoked', `${LABEL}'s sign-in can no longer be renewed. Connect the account again.`);
      if (tokens.refreshExpiresAt !== null && tokens.refreshExpiresAt <= now()) throw new Trouble('revoked', `${LABEL}'s sign-in lasts a year and has ended. Connect the account again.`);
      const body = await call(
        {
          method: 'POST',
          url: `${API}/oauth/token/`,
          form: { client_key: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token', refresh_token: tokens.refresh },
          timeoutMs: 20_000,
        },
        'renewing the sign-in',
      );
      return tokensOf(body);
    },
  };

  async function videosPage(token: string, count: number, cursor: string | null): Promise<PostsPage> {
    const got = await api('/video/list/', token, { max_count: count, ...(cursor === null ? {} : { cursor: Number(cursor) }) }, "reading the account's posts", { fields: 'id,create_time,share_url,video_description,title,like_count,comment_count,share_count,view_count' });
    const data = obj(got['data']);
    const next = num(data['cursor']);
    return { items: Array.isArray(data['videos']) ? data['videos'].map(obj) : [], next: data['has_more'] === true && next !== undefined ? String(next) : null };
  }

  async function videos(token: string, count: number): Promise<Record<string, unknown>[]> {
    return (await videosPage(token, count, null)).items;
  }

  const postOf = (v: Record<string, unknown>, sentAs?: string): NetworkPost | null => {
    const id = str(v['id']);
    if (id === undefined) return null;
    const figures: Record<string, number> = {};
    const put = (to: string, from: string) => {
      const value = num(v[from]);
      if (value !== undefined) figures[to] = value;
    };
    put('impressions', 'view_count');
    put('likes', 'like_count');
    put('comments', 'comment_count');
    put('shares', 'share_count');
    const created = num(v['create_time']);
    return {
      id,
      ...(sentAs === undefined ? {} : { sentAs }),
      text: str(v['video_description']) ?? str(v['title']) ?? '',
      url: str(v['share_url']) ?? 'https://www.tiktok.com/',
      publishedAt: new Date(created === undefined ? now() : created * 1000).toISOString(),
      figures,
    };
  };

  return {
    name: NAME,
    label: LABEL,
    kind: 'short-video',
    signInUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    rules: { maxText: MAX_VIDEO_TITLE, maxImages: MAX_PHOTOS, maxVideos: 1, maxVideoSeconds: 60 * 60, maxBytes: null, needsMedia: true, firstComment: false },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: true,
    figures: ['impressions', 'likes', 'comments', 'shares'],
    competitors: false,
    settings: SETTINGS,
    policy,
    signIn: {
      authorize(place, origin) {
        const state = signIn.state(place, NAME, origin);
        const query = new URLSearchParams({ client_key: app.clientId, response_type: 'code', scope: SCOPES.join(','), redirect_uri: signIn.redirectUri(NAME), state });
        return `https://www.tiktok.com/v2/auth/authorize/?${query.toString()}`;
      },
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      const images = version.media.filter((m) => m.kind === 'image');
      const hasVideo = version.media.some((m) => m.kind === 'video');
      if (images.length > 0 && hasVideo) problems.push({ field: 'media', message: `${LABEL} takes photos or one video in a post, never both.` });
      for (const m of images) {
        const what = m.name || 'A photo';
        if (photoType(m.name, m.url) === false) problems.push({ field: 'media', message: `${LABEL} takes JPEG or WebP photos only; ${what} is not one.` });
        if (m.bytes !== null && m.bytes > MAX_PHOTO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes photos up to 20 MB; ${what} is larger.` });
      }
      if (images.length > 0 && [...version.text].length > MAX_DESCRIPTION) problems.push({ field: 'text', message: `${LABEL} takes photo descriptions up to ${MAX_DESCRIPTION} characters.` });
      for (const m of version.media) {
        if (verified.length > 0 && !verified.some((origin) => m.url.startsWith(`${origin}/`))) {
          problems.push({ field: 'media', message: `${LABEL} takes media only from the media library (a verified address); ${m.name || 'a file'} is elsewhere.` });
        }
      }
      const o = version.options ?? {};
      const level = o['privacyLevel'];
      if (level !== undefined && level !== null && (typeof level !== 'string' || !LEVELS.includes(level.trim().toUpperCase()))) {
        problems.push({ field: 'options', key: 'privacyLevel', message: `${LABEL}'s privacy level is one of ${LEVELS.join(', ')}.` });
      }
      for (const key of ['disableComment', 'disableDuet', 'disableStitch', 'brandContentToggle', 'brandOrganicToggle', 'autoAddMusic']) {
        if (o[key] !== undefined && o[key] !== null && typeof o[key] !== 'boolean') problems.push({ field: 'options', key, message: `${LABEL}'s ${key} is true or false.` });
      }
      if (o['brandContentToggle'] === true && typeof level === 'string' && level.trim().toUpperCase() === 'SELF_ONLY') {
        problems.push({ field: 'options', key: 'privacyLevel', message: `Branded content on ${LABEL} cannot be private; choose another privacy level.` });
      }
      const title = o['title'];
      if (title !== undefined && title !== null && (typeof title !== 'string' || (images.length > 0 && [...title].length > MAX_PHOTO_TITLE))) {
        problems.push({ field: 'options', key: 'title', message: `${LABEL}'s title is text${images.length > 0 ? ` of at most ${MAX_PHOTO_TITLE} characters for photos` : ''}.` });
      }
      const cover = o['videoCoverTimestampMs'];
      if (cover !== undefined && cover !== null && (typeof cover !== 'number' || cover < 0)) problems.push({ field: 'options', key: 'videoCoverTimestampMs', message: `${LABEL}'s cover frame is a number of milliseconds into the video.` });
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const body = await call(
          {
            method: 'POST',
            url: `${API}/oauth/token/`,
            form: { client_key: app.clientId, client_secret: app.clientSecret, code, grant_type: 'authorization_code', redirect_uri: signIn.redirectUri(NAME) },
            timeoutMs: 30_000,
          },
          'the sign-in',
        );
        const tokens = tokensOf(body);
        const scopes = (tokens.extra?.['scope'] ?? '').split(',').map((s) => s.trim());
        const profile = await http({ method: 'GET', url: `${API}/user/info/?fields=open_id,display_name,username`, headers: { authorization: `Bearer ${tokens.access}` } });
        const read = obj(profile.json());
        if (profile.status !== 200 || (str(obj(read['error'])['code']) ?? 'ok') !== 'ok') throw failure(profile, "reading the account's profile");
        const user = obj(obj(read['data'])['user']);
        const ref = str(user['open_id']) ?? tokens.extra?.['openId'];
        if (ref === undefined || ref === '') return { ok: false, reason: `${LABEL} did not say which account signed in.` };
        const username = str(user['username']);
        const accounts = [{ ref, name: username === undefined ? (str(user['display_name']) ?? LABEL) : `@${username}` }];
        const rights = [...(scopes.includes('video.list') ? ['read'] : []), ...(scopes.includes('video.publish') ? ['publish'] : [])];
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const token = await keeper.keep(context.place, { network: NAME, subject: ref, refs: [ref], tokens, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    remove: () => Promise.resolve({ ok: false, reason: `${LABEL} does not let apps delete posts; delete it in the TikTok app.` }),

    async posts(token, ref, since) {
      try {
        const got = await keeper.tokens(token, policy);
        if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
        const access = got.tokens.access;
        const paged = await pagedPosts((cursor) => videosPage(access, 20, cursor), 20, (v) => str(v['id']), (v) => (num(v['create_time']) ?? Number.NaN) * 1000, since);
        const listed = paged.items;
        const byId = new Map(listed.map((v) => [str(v['id']) ?? '', v]));
        const out = new Map<string, NetworkPost>();
        for (const v of listed) {
          const p = postOf(v);
          if (p) out.set(p.id, p);
        }
        const fromList = [...out.values()];
        const failed: { sentAs: string; reason: string }[] = [];
        for (const stage of await stages.open(got.grant.place, NAME, ref)) {
          let status = stage.status;
          let postId = stage.postId;
          let reason = stage.reason;
          if (status === 'processing') {
            try {
              const s = obj((await api('/post/publish/status/fetch/', access, { publish_id: stage.sentAs }, "reading a post's progress"))['data']);
              const said = str(s['status']);
              const ids = Array.isArray(s['publicaly_available_post_id']) ? s['publicaly_available_post_id'].map((x) => (typeof x === 'number' ? String(x) : str(x))) : [];
              if (said === 'PUBLISH_COMPLETE') {
                status = 'published';
                postId = ids.find((x): x is string => x !== undefined) ?? null;
                await stages.mark(stage.id, { status: 'published', postId });
              } else if (said === 'FAILED') {
                status = 'failed';
                reason = `${LABEL} could not finish the post: ${str(s['fail_reason']) ?? 'no reason given'}.`;
                await stages.mark(stage.id, { status: 'failed', reason });
              }
            } catch (error) {
              if (error instanceof Trouble && error.kind === 'revoked') throw error;
            }
          }
          if (status === 'failed') {
            failed.push({ sentAs: stage.sentAs, reason: reason ?? `${LABEL} could not finish the post.` });
            continue;
          }
          const listedPost = postId === null ? undefined : byId.get(postId);
          const p = listedPost === undefined ? null : postOf(listedPost, stage.sentAs);
          if (p) out.set(p.id, p);
          else if (postId === null || status === 'processing') out.set(stage.sentAs, { id: stage.sentAs, sentAs: stage.sentAs, text: '', url: 'https://www.tiktok.com/', publishedAt: new Date(stage.createdAt).toISOString(), figures: {} });
          else out.set(postId, { id: postId, sentAs: stage.sentAs, text: '', url: `https://www.tiktok.com/@/video/${postId}`, publishedAt: new Date(stage.createdAt).toISOString(), figures: {} });
        }
        return { ok: true, posts: [...out.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)), failed, ...readToOf(fromList, paged.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (_ref, id) => (/^\d{15,}$/.test(id) ? `https://www.tiktok.com/@/video/${id}` : 'https://www.tiktok.com/'),

    async revoke(token) {
      await keeper.release(token, async (tokens) => {
        await call({ method: 'POST', url: `${API}/oauth/revoke/`, form: { client_key: app.clientId, client_secret: app.clientSecret, token: tokens.access }, timeoutMs: 15_000 }, 'giving back the sign-in');
      });
    },

    stageSeconds: () => 5,

    async stage(access: Access, _ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      void signal;
      const token = (await access.renew()).access;
      const video = payload.media.find((m) => m.kind === 'video');
      const photos = payload.media.filter((m) => m.kind === 'image');
      if (!video && photos.length === 0) throw new Trouble('refused', `${LABEL} needs photos or a video.`);
      if (video && photos.length > 0) throw new Trouble('refused', `${LABEL} takes photos or one video in a post, never both.`);
      for (const m of payload.media) {
        if (verified.length > 0 && !verified.some((origin) => m.url.startsWith(`${origin}/`))) throw new Trouble('refused', `${LABEL} takes media only from the media library (a verified address).`);
      }
      const creator = obj((await api('/post/publish/creator_info/query/', token, {}, "reading the creator's settings"))['data']);
      const levels = Array.isArray(creator['privacy_level_options']) ? creator['privacy_level_options'].filter((l): l is string => typeof l === 'string') : [];
      const o = payload.options ?? {};
      const asked = typeof o['privacyLevel'] === 'string' ? o['privacyLevel'].trim().toUpperCase() : null;
      if (asked !== null && !levels.includes(asked)) throw new Trouble('refused', `${LABEL} does not offer this account the privacy level ${asked}; it offers ${levels.join(', ') || 'none'}.`);
      const privacyLevel = asked ?? (levels.includes('SELF_ONLY') ? 'SELF_ONLY' : (levels[0] ?? 'SELF_ONLY'));
      const brandContent = o['brandContentToggle'] === true;
      const brandOrganic = o['brandOrganicToggle'] === true;
      if (brandContent && privacyLevel === 'SELF_ONLY') throw new Trouble('refused', `Branded content on ${LABEL} cannot be private; choose another privacy level.`);
      const index = video ? payload.media.indexOf(video) : -1;
      const seconds = index >= 0 ? (payload.details?.[index]?.seconds ?? null) : null;
      const longest = num(creator['max_video_post_duration_sec']);
      if (seconds !== null && longest !== undefined && Math.ceil(seconds) > longest) {
        throw new Trouble('refused', `${LABEL} lets this account post videos up to ${longest} seconds; this one is ${Math.ceil(seconds)}.`);
      }
      const flag = (name: string, creatorSays: unknown) => (typeof o[name] === 'boolean' ? o[name] : creatorSays === true);
      const title = typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim() : null;
      const cover = num(o['videoCoverTimestampMs']);
      return {
        privacyLevel,
        disableComment: flag('disableComment', creator['comment_disabled']),
        disableDuet: flag('disableDuet', creator['duet_disabled']),
        disableStitch: flag('disableStitch', creator['stitch_disabled']),
        brandContent,
        brandOrganic,
        autoAddMusic: o['autoAddMusic'] === true,
        title,
        coverMs: cover === undefined ? null : Math.max(0, Math.trunc(cover)),
      };
    },

    async commit(access, _ref, staged, payload, context) {
      const video = payload.media.find((m) => m.kind === 'video');
      const text = payload.text.trim();
      const body = video
        ? {
            post_info: {
              title: cut(staged.title !== null && text !== '' ? `${staged.title}\n\n${text}` : (staged.title ?? text), MAX_VIDEO_TITLE),
              privacy_level: staged.privacyLevel,
              disable_comment: staged.disableComment,
              disable_duet: staged.disableDuet,
              disable_stitch: staged.disableStitch,
              ...(staged.coverMs === null ? {} : { video_cover_timestamp_ms: staged.coverMs }),
              brand_content_toggle: staged.brandContent,
              brand_organic_toggle: staged.brandOrganic,
            },
            source_info: { source: 'PULL_FROM_URL', video_url: video.url },
          }
        : {
            post_info: {
              title: cut(staged.title ?? (text.split('\n')[0] ?? ''), MAX_PHOTO_TITLE),
              description: cut(text, MAX_DESCRIPTION),
              privacy_level: staged.privacyLevel,
              disable_comment: staged.disableComment,
              auto_add_music: staged.autoAddMusic,
              brand_content_toggle: staged.brandContent,
              brand_organic_toggle: staged.brandOrganic,
            },
            source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: payload.media.map((m) => m.url) },
            post_mode: 'DIRECT_POST',
            media_type: 'PHOTO',
          };
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        const got = obj((await api(video ? '/post/publish/video/init/' : '/post/publish/content/init/', access.tokens.access, body, 'publishing the post', {}, 10_000))['data']);
        const publishId = str(got['publish_id']);
        if (publishId === undefined) return { result: { status: 'sent' } };
        return { result: { status: 'sent', providerId: publishId }, processing: true };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    async find(access, _ref, _state, payload, since) {
      try {
        const text = payload?.text.trim() ?? null;
        for (const v of await videos(access.tokens.access, 20)) {
          const created = (num(v['create_time']) ?? 0) * 1000;
          const id = str(v['id']);
          if (id === undefined || created < since - 60_000) continue;
          const said = (str(v['video_description']) ?? str(v['title']) ?? '').trim();
          if (text === null || said === text || said.endsWith(text)) return { providerId: id };
        }
        return now() - since < 30 * 60_000 ? null : false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
