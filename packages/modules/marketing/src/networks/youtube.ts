// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostSetting, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { googleSignIn } from './google.ts';
import { fingerprint } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, num, obj, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, RESTAGE, type Access, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';
import { mediaReader } from './media.ts';

const NAME = 'youtube';
const LABEL = 'YouTube';
const READONLY = 'https://www.googleapis.com/auth/youtube.readonly';
const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const FORCE_SSL = 'https://www.googleapis.com/auth/youtube.force-ssl';
const FORCE_SSL_ONLY = false;
const scopesOf = (comments: boolean): string[] => (FORCE_SSL_ONLY ? [FORCE_SSL] : [READONLY, UPLOAD_SCOPE, ...(comments ? [FORCE_SSL] : [])]);
const READS = FORCE_SSL_ONLY ? [READONLY, FORCE_SSL] : [READONLY];
const PUBLISHES = FORCE_SSL_ONLY ? [UPLOAD_SCOPE, FORCE_SSL] : [UPLOAD_SCOPE];
const DATA = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const PIECE = 8 * 1024 * 1024;
const QUANTUM = 256 * 1024;
const PRIVACY = ['public', 'unlisted', 'private'] as const;
const PRIVACY_LABELS: Readonly<Record<string, string>> = { public: 'Public', unlisted: 'Unlisted', private: 'Private' };
const MAX_TITLE = 100;
const MAX_TAGS = 500;
const CATEGORIES: readonly { value: string; label: string }[] = [
  { value: '1', label: 'Film & Animation' },
  { value: '2', label: 'Autos & Vehicles' },
  { value: '10', label: 'Music' },
  { value: '15', label: 'Pets & Animals' },
  { value: '17', label: 'Sports' },
  { value: '19', label: 'Travel & Events' },
  { value: '20', label: 'Gaming' },
  { value: '22', label: 'People & Blogs' },
  { value: '23', label: 'Comedy' },
  { value: '24', label: 'Entertainment' },
  { value: '25', label: 'News & Politics' },
  { value: '26', label: 'Howto & Style' },
  { value: '27', label: 'Education' },
  { value: '28', label: 'Science & Technology' },
  { value: '29', label: 'Nonprofits & Activism' },
];

const SETTINGS: readonly PostSetting[] = [
  { key: 'title', label: 'Title', kind: 'text', maxLength: MAX_TITLE, unset: "The post's first line" },
  { key: 'privacyStatus', label: 'Visibility', kind: 'choice', choices: PRIVACY.map((value) => ({ value, label: PRIVACY_LABELS[value] ?? value })), unset: 'Public' },
  { key: 'categoryId', label: 'Category', kind: 'choice', choices: CATEGORIES, unset: "YouTube's default", help: "A channel's country may offer fewer; YouTube refuses one it does not." },
  { key: 'madeForKids', label: 'Made for kids', kind: 'switch', unsetValue: false, unset: 'Not made for kids', help: 'YouTube turns comments off on a video made for kids.' },
  { key: 'tags', label: 'Tags', kind: 'text', maxLength: MAX_TAGS, unset: 'None', help: 'Separate tags with commas.' },
  { key: 'notifySubscribers', label: 'Tell subscribers', kind: 'switch', unsetValue: true, unset: 'Subscribers are told' },
];

interface Staged {
  session: string;
  total: number;
  offset: number;
  last: Uint8Array;
  contentType: string;
}

const titleOf = (text: string, options: Readonly<Record<string, unknown>> | undefined): string => {
  const given = typeof options?.['title'] === 'string' ? options['title'].trim() : '';
  return cut(given !== '' ? given : (text.trim().split('\n')[0] ?? '').trim(), MAX_TITLE);
};

function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > max) break;
    out += ch;
  }
  return out;
}

export function youtube(app: AppCredentials, deps: AdapterDeps): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const http = callerFor(deps.network, ['oauth2.googleapis.com', 'www.googleapis.com']);
  const uploads = new Map<string, string>();
  const reader = mediaReader(deps.network);

  function failure(answer: Answer, what: string): Trouble {
    const body = obj(answer.json());
    const raw = body['error'];
    const e = obj(raw);
    const reason = typeof raw === 'string' ? raw : (str(obj(Array.isArray(e['errors']) ? e['errors'][0] : undefined)['reason']) ?? str(e['status']) ?? String(answer.status));
    const said = str(body['error_description']) ?? str(e['message']) ?? `answered ${answer.status}`;
    const extra = { code: reason, retryAfterSeconds: retryAfter(answer) };
    const r = reason.toLowerCase();
    if (r === 'invalid_grant' || r === 'autherror' || r === 'unauthorized' || answer.status === 401) return new Trouble('revoked', `${LABEL} no longer accepts this channel's sign-in (${said}). Connect it again.`, extra);
    if (['ratelimitexceeded', 'userratelimitexceeded'].includes(r)) return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 60 });
    if (['quotaexceeded', 'dailylimitexceeded', 'uploadlimitexceeded'].includes(r)) return new Trouble('throttled', `${LABEL}'s daily limit was reached; it goes again once it resets.`, { ...extra, retryAfterSeconds: 3600 });
    if (['backenderror', 'internalerror'].includes(r) || answer.status >= 500) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    if (r === 'videonotfound' || answer.status === 404) return new Trouble('gone', `${LABEL} has no such video.`, extra);
    if (r === 'insufficientpermissions' || r === 'forbidden') return new Trouble('refused', `${LABEL} does not allow this with the channel's sign-in here: ${said}`, extra);
    return new Trouble(kindOfStatus(answer.status), `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    if (answer.status >= 200 && answer.status < 300) return obj(answer.json());
    throw failure(answer, what);
  }

  const data = (path: string, token: string, query: Record<string, string>, what: string) =>
    call({ method: 'GET', url: `${DATA}${path}?${new URLSearchParams(query).toString()}`, headers: { authorization: `Bearer ${token}` } }, what);

  const google = googleSignIn({ app, name: NAME, label: LABEL, scopes: scopesOf(app.comments === true), signIn, keeper, now, call, http });
  const policy = google.policy;

  async function uploadsOf(token: string, channel: string): Promise<string | null> {
    const known = uploads.get(channel);
    if (known !== undefined) return known;
    const got = await data('/channels', token, { part: 'contentDetails', id: channel }, "reading the channel's uploads");
    const item = obj(Array.isArray(got['items']) ? got['items'][0] : undefined);
    const playlist = str(obj(obj(item['contentDetails'])['relatedPlaylists'])['uploads']) ?? null;
    if (playlist !== null) uploads.set(channel, playlist);
    return playlist;
  }

  async function latestPage(token: string, playlist: string, count: number, pageToken: string | null): Promise<PostsPage> {
    const items = await data('/playlistItems', token, { part: 'contentDetails', playlistId: playlist, maxResults: String(count), ...(pageToken === null ? {} : { pageToken }) }, "reading the channel's videos");
    const next = str(items['nextPageToken']) ?? null;
    const ids = (Array.isArray(items['items']) ? items['items'] : []).map((i) => str(obj(obj(i)['contentDetails'])['videoId'])).filter((id): id is string => id !== undefined);
    if (ids.length === 0) return { items: [], next };
    const videos = await data('/videos', token, { part: 'snippet,statistics,status,processingDetails', id: ids.join(','), maxResults: String(ids.length) }, "reading the channel's videos");
    return { items: Array.isArray(videos['items']) ? videos['items'].map(obj) : [], next };
  }

  async function latest(token: string, channel: string, count: number): Promise<Record<string, unknown>[]> {
    const playlist = await uploadsOf(token, channel);
    return playlist === null ? [] : (await latestPage(token, playlist, count, null)).items;
  }

  async function standing(session: string, total: number): Promise<{ id: string } | { held: number } | 'gone'> {
    const answer = await http({ method: 'PUT', url: session, headers: { 'content-range': `bytes */${total}` }, bytes: new Uint8Array(), timeoutMs: 15_000 });
    if (answer.status === 200 || answer.status === 201) {
      const id = str(obj(answer.json())['id']);
      return id === undefined ? 'gone' : { id };
    }
    if (answer.status === 308) {
      const range = /bytes=0-(\d+)/.exec(answer.headers.get('range') ?? '');
      return { held: range ? Number(range[1]) + 1 : 0 };
    }
    if (answer.status === 404 || answer.status === 410) return 'gone';
    throw failure(answer, "checking the upload");
  }

  const urlOf = (id: string) => `https://www.youtube.com/watch?v=${id}`;

  return {
    name: NAME,
    label: LABEL,
    kind: 'short-video',
    signInUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    rules: { maxText: 5000, maxImages: 0, maxVideos: 1, maxVideoSeconds: null, maxBytes: null, needsMedia: true, firstComment: app.comments === true },
    closedToOutsideAgents: false,
    outsideAgentsDraftOnly: false,
    keeps: { refreshDays: 30, disconnectedDays: 0 },
    figures: ['impressions', 'likes', 'comments'],
    competitors: false,
    settings: SETTINGS,
    policy,
    signIn: {
      authorize: (place, origin) => google.authorize(place, origin),
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      if (titleOf(version.text, version.options) === '') problems.push({ field: 'text', message: `${LABEL} needs a title: the post's first line is used.` });
      if (/[<>]/.test(version.text)) problems.push({ field: 'text', message: `${LABEL} takes no < or > in a title or description.` });
      if (Buffer.byteLength(version.text, 'utf8') > 5000) problems.push({ field: 'text', message: `${LABEL} takes descriptions up to 5,000 bytes.` });
      const o = version.options ?? {};
      const privacy = o['privacyStatus'];
      if (privacy !== undefined && privacy !== null && (typeof privacy !== 'string' || !(PRIVACY as readonly string[]).includes(privacy.toLowerCase()))) {
        problems.push({ field: 'options', key: 'privacyStatus', message: `${LABEL}'s privacy is one of ${PRIVACY.join(', ')}.` });
      }
      const publishAt = o['publishAt'];
      if (publishAt !== undefined && publishAt !== null && publishAt !== '') {
        if (typeof publishAt !== 'string' || !Number.isFinite(Date.parse(publishAt))) problems.push({ field: 'options', key: 'publishAt', message: `${LABEL}'s own publish time is a date and time.` });
        else if (typeof privacy !== 'string' || privacy.toLowerCase() !== 'private') problems.push({ field: 'options', key: 'publishAt', message: `${LABEL} publishes at its own time only a private video; set privacy to private.` });
      }
      for (const key of ['madeForKids', 'notifySubscribers']) {
        if (o[key] !== undefined && o[key] !== null && typeof o[key] !== 'boolean') problems.push({ field: 'options', key, message: `${LABEL}'s ${key} is true or false.` });
      }
      const title = o['title'];
      if (title !== undefined && title !== null && (typeof title !== 'string' || /[<>]/.test(title))) problems.push({ field: 'options', key: 'title', message: `${LABEL}'s title is text with no < or >.` });
      else if (typeof title === 'string' && [...title.trim()].length > MAX_TITLE) problems.push({ field: 'options', key: 'title', message: `${LABEL} takes titles up to ${MAX_TITLE} characters; this one has ${[...title.trim()].length}.` });
      if (typeof o['tags'] === 'string' && o['tags'].length > MAX_TAGS) problems.push({ field: 'options', key: 'tags', message: `${LABEL} takes tags up to ${MAX_TAGS} characters in all.` });
      const category = o['categoryId'];
      if (category !== undefined && category !== null && category !== '' && !CATEGORIES.some((c) => c.value === String(category).trim())) {
        problems.push({ field: 'options', key: 'categoryId', message: `${LABEL}'s category is one of its own by id: ${CATEGORIES.map((c) => `${c.value} (${c.label})`).join(', ')}.` });
      }
      if (version.firstComment !== null && version.firstComment.trim() !== '') {
        if (typeof privacy === 'string' && privacy.toLowerCase() === 'private') problems.push({ field: 'firstComment', message: `${LABEL} takes no comments on a private video; make it public or unlisted, or leave the first comment out.` });
        else if (o['madeForKids'] === true) problems.push({ field: 'firstComment', message: `${LABEL} takes no comments on a video made for kids; leave the first comment out.` });
      }
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const first = await google.exchange(code, context.state);
        const channels = await data('/channels', first.access, { part: 'snippet,contentDetails', mine: 'true', maxResults: '50' }, "reading the account's channels");
        const items = (Array.isArray(channels['items']) ? channels['items'] : []).map(obj);
        const accounts = items.flatMap((c) => {
          const ref = str(c['id']);
          return ref === undefined ? [] : [{ ref, name: str(obj(c['snippet'])['title']) ?? ref }];
        });
        if (accounts.length === 0) return { ok: false, reason: `This Google account has no ${LABEL} channel; make one on YouTube, then connect again.` };
        const scopes = (first.extra?.['scope'] ?? '').split(' ');
        const rights = [...(READS.some((s) => scopes.includes(s)) ? ['read'] : []), ...(PUBLISHES.some((s) => scopes.includes(s)) ? ['publish'] : [])];
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const subject = accounts.map((a) => a.ref).sort()[0] ?? '';
        const refresh = await google.lasting(first, context.place, subject);
        if (refresh === null) return { ok: false, reason: `Google did not hand back a lasting sign-in. Remove this app's access in the Google account's security settings, then connect again.` };
        const token = await keeper.keep(context.place, { network: NAME, subject, refs: accounts.map((a) => a.ref), tokens: { ...first, refresh }, app: fingerprint(app.clientId) });
        for (const c of items) {
          const ref = str(c['id']);
          const playlist = str(obj(obj(c['contentDetails'])['relatedPlaylists'])['uploads']);
          if (ref !== undefined && playlist !== undefined) uploads.set(ref, playlist);
        }
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(token, _ref, postId) {
      try {
        const got = await keeper.tokens(token, policy);
        if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
        const answer = await http({ method: 'DELETE', url: `${DATA}/videos?${new URLSearchParams({ id: postId }).toString()}`, headers: { authorization: `Bearer ${got.tokens.access}` } });
        if (answer.status === 204 || answer.status === 200) return { ok: true };
        const trouble = failure(answer, 'deleting the video');
        if (trouble.kind === 'refused') return { ok: false, reason: `${LABEL} does not let this sign-in delete videos; delete it on YouTube.` };
        throw trouble;
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async posts(token, ref, since) {
      try {
        const got = await keeper.tokens(token, policy);
        if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
        const out: NetworkPost[] = [];
        const failed: { sentAs: string; reason: string }[] = [];
        const access = got.tokens.access;
        const playlist = await uploadsOf(access, ref);
        const listed = playlist === null ? { items: [], more: false } : await pagedPosts((pageToken) => latestPage(access, playlist, 25, pageToken), 25, (v) => str(v['id']), (v) => Date.parse(str(obj(v['snippet'])['publishedAt']) ?? ''), since, 2);
        for (const v of listed.items) {
          const id = str(v['id']);
          if (id === undefined) continue;
          const status = obj(v['status']);
          const processing = obj(v['processingDetails']);
          const upload = (str(status['uploadStatus']) ?? '').toLowerCase();
          const processed = (str(processing['processingStatus']) ?? '').toLowerCase();
          if (['rejected', 'failed', 'deleted'].includes(upload) || ['failed', 'terminated'].includes(processed)) {
            const why = str(status['rejectionReason']) ?? str(status['failureReason']) ?? str(processing['processingFailureReason']) ?? upload;
            failed.push({ sentAs: id, reason: `${LABEL} did not keep the video: ${why}.` });
            continue;
          }
          const stats = obj(v['statistics']);
          const figures: Record<string, number> = {};
          const views = num(stats['viewCount']);
          const likes = num(stats['likeCount']);
          const comments = num(stats['commentCount']);
          if (views !== undefined) figures['impressions'] = views;
          if (likes !== undefined) figures['likes'] = likes;
          if (comments !== undefined) figures['comments'] = comments;
          const snippet = obj(v['snippet']);
          out.push({ id, text: str(snippet['description']) ?? str(snippet['title']) ?? '', url: urlOf(id), publishedAt: str(snippet['publishedAt']) ?? new Date(now()).toISOString(), figures });
        }
        return { ok: true, posts: out, failed, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: (_ref, id) => urlOf(id),

    async revoke(token) {
      await keeper.release(token, (tokens) => google.giveBack(tokens));
    },

    stageSeconds(payload) {
      const bytes = payload.details?.find((_d, i) => payload.media[i]?.kind === 'video')?.bytes ?? null;
      return bytes === null ? 60 : Math.max(15, Math.ceil(bytes / (4 * 1024 * 1024)));
    },

    async stage(access: Access, _ref: string, payload: SocialPayload, signal: AbortSignal): Promise<Staged> {
      const video = payload.media.find((m) => m.kind === 'video');
      if (!video || payload.media.length !== 1) throw new Trouble('refused', `${LABEL} takes exactly one video.`);
      const o = payload.options ?? {};
      const title = titleOf(payload.text, o);
      if (title === '') throw new Trouble('refused', `${LABEL} needs a title: the post's first line is used.`);
      if (/[<>]/.test(payload.text) || /[<>]/.test(title)) throw new Trouble('refused', `${LABEL} takes no < or > in a title or description.`);
      const asked = typeof o['privacyStatus'] === 'string' ? o['privacyStatus'].toLowerCase() : 'public';
      if (!(PRIVACY as readonly string[]).includes(asked)) throw new Trouble('refused', `${LABEL}'s privacy is one of ${PRIVACY.join(', ')}.`);
      const publishAt = typeof o['publishAt'] === 'string' && o['publishAt'] !== '' ? o['publishAt'] : null;
      if (publishAt !== null) {
        const at = Date.parse(publishAt);
        if (!Number.isFinite(at) || at <= now()) throw new Trouble('refused', `${LABEL}'s own publish time must be in the future.`);
        if (asked !== 'private') throw new Trouble('refused', `${LABEL} publishes at its own time only a private video; set privacy to private.`);
      }
      const tags = (typeof o['tags'] === 'string' ? o['tags'].split(',') : Array.isArray(o['tags']) ? o['tags'] : []).filter((t): t is string => typeof t === 'string' && t.trim() !== '').map((t) => t.trim());
      const categoryId = (typeof o['categoryId'] === 'string' || typeof o['categoryId'] === 'number') && String(o['categoryId']).trim() !== '' ? String(o['categoryId']).trim() : null;
      const media = await reader.measure(video.url);
      const contentType = /^video\//.test(media.contentType) ? media.contentType.split(';')[0] ?? 'video/*' : 'video/*';
      const token = (await access.renew()).access;
      const init = await http({
        method: 'POST',
        url: `${UPLOAD}?${new URLSearchParams({ uploadType: 'resumable', part: 'snippet,status', notifySubscribers: o['notifySubscribers'] === false ? 'false' : 'true' }).toString()}`,
        headers: { authorization: `Bearer ${token}`, 'x-upload-content-length': String(media.total), 'x-upload-content-type': contentType },
        json: {
          snippet: { title, description: cutBytes(payload.text, 5000), ...(tags.length > 0 ? { tags } : {}), ...(categoryId === null ? {} : { categoryId }) },
          status: { privacyStatus: asked, selfDeclaredMadeForKids: o['madeForKids'] === true, ...(publishAt === null ? {} : { publishAt: new Date(publishAt).toISOString() }) },
        },
        timeoutMs: 30_000,
      });
      if (init.status !== 200) throw failure(init, 'starting the upload');
      const session = init.headers.get('location');
      if (session === undefined || !session.startsWith('https://www.googleapis.com/')) throw new Trouble('unavailable', `${LABEL} gave no upload address.`);
      const tail = media.total % QUANTUM === 0 ? Math.min(QUANTUM, media.total) : media.total % QUANTUM;
      const offset = media.total - tail;
      let at = 0;
      while (at < offset) {
        if (signal.aborted) throw new Trouble('unavailable', `The upload to ${LABEL} ran out of time.`);
        const end = Math.min(offset, at + PIECE);
        const bytes = await reader.part(media, at, end);
        const sent = await http({ method: 'PUT', url: session, headers: { 'content-range': `bytes ${at}-${end - 1}/${media.total}`, 'content-type': contentType }, bytes, timeoutMs: 300_000 });
        if (sent.status === 308) {
          const range = /bytes=0-(\d+)/.exec(sent.headers.get('range') ?? '');
          at = range ? Number(range[1]) + 1 : 0;
        } else if (sent.status === 200 || sent.status === 201) {
          throw new Trouble('refused', `${LABEL} finished the upload early; the video may need checking on YouTube.`);
        } else throw failure(sent, 'uploading the video');
      }
      const last = await reader.part(media, offset, media.total);
      return { session, total: media.total, offset, last: new Uint8Array(last), contentType };
    },

    ...(app.comments === true
      ? {
          async comment(access: Access, _ref: string, postId: string, text: string) {
            const made = await call(
              {
                method: 'POST',
                url: `${DATA}/commentThreads?part=snippet`,
                headers: { authorization: `Bearer ${access.tokens.access}` },
                json: { snippet: { videoId: postId, topLevelComment: { snippet: { textOriginal: cut(text, 10_000) } } } },
                timeoutMs: 15_000,
              },
              'the first comment',
            );
            const id = str(made['id']);
            if (id === undefined) throw new Trouble('unavailable', `${LABEL} kept no comment.`);
            return { id };
          },
        }
      : {}),

    async commit(_access, _ref, staged, _payload, context) {
      await context.remember({ session: staged.session, total: staged.total });
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      let answer: Answer;
      try {
        answer = await http({ method: 'PUT', url: staged.session, headers: { 'content-range': `bytes ${staged.offset}-${staged.total - 1}/${staged.total}`, 'content-type': staged.contentType }, bytes: staged.last, timeoutMs: 10_000 });
      } catch (error) {
        return { result: afterWrite(error) };
      }
      if (answer.status === 200 || answer.status === 201) {
        const id = str(obj(answer.json())['id']);
        return { result: id === undefined ? { status: 'sent' } : { status: 'sent', providerId: id } };
      }
      if (answer.status === 308 || answer.status === 404 || answer.status === 410) throw new Trouble('unavailable', `${LABEL}'s upload had to start again.`, { code: RESTAGE });
      return { result: afterWrite(failure(answer, 'publishing the video')) };
    },

    async find(access, ref, state, payload, since) {
      try {
        const session = str(state['session']);
        const total = num(state['total']);
        if (session !== undefined && total !== undefined) {
          const held = await standing(session, total);
          if (held !== 'gone') return 'id' in held ? { providerId: held.id } : false;
        }
        const text = payload?.text.trim() ?? null;
        for (const v of await latest(access.tokens.access, ref, 10)) {
          const id = str(v['id']);
          const snippet = obj(v['snippet']);
          const at = Date.parse(str(snippet['publishedAt']) ?? '');
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || (str(snippet['description']) ?? '').trim() === cutBytes(text, 5000).trim()) return { providerId: id };
        }
        return false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
