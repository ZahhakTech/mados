// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { NetworkPost, PostVersion, SocialPayload, VersionProblem } from '../providers.ts';
import { googleSignIn } from './google.ts';
import { fingerprint } from './grants.ts';
import { Trouble, Unreached, callerFor, cut, kindOfStatus, obj, refusalOf, retryAfter, str, type Answer, type Call } from './http.ts';
import { afterWrite, pagedPosts, readToOf, type AdapterDeps, type AppCredentials, type LiveNetwork, type PostsPage } from './live.ts';

const NAME = 'google-business';
const LABEL = 'Google Business Profile';
const SCOPES = ['https://www.googleapis.com/auth/business.manage'];
const ACCOUNTS = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const INFO = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const POSTS = 'https://mybusiness.googleapis.com/v4';
const ACTIONS = ['LEARN_MORE', 'BOOK', 'ORDER', 'SHOP', 'SIGN_UP', 'CALL'] as const;
const PROFILE_URL = 'https://business.google.com/';
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

type Staged = Record<string, never>;

function extension(name: string, url: string): string | null {
  const ext = /\.([a-z0-9]{2,5})$/i.exec(name)?.[1] ?? /\.([a-z0-9]{2,5})(?:\?|#|$)/i.exec(new URL(url, 'https://x.invalid').pathname)?.[1];
  return ext === undefined ? null : ext.toLowerCase();
}

export function googleBusiness(app: AppCredentials, deps: AdapterDeps): LiveNetwork<Staged> {
  const { keeper, signIn, now } = deps;
  const http = callerFor(deps.network, ['oauth2.googleapis.com', 'mybusinessaccountmanagement.googleapis.com', 'mybusinessbusinessinformation.googleapis.com', 'mybusiness.googleapis.com']);

  function failure(answer: Answer, what: string): Trouble {
    const body = obj(answer.json());
    const raw = body['error'];
    const e = obj(raw);
    const reason = typeof raw === 'string' ? raw : (str(obj(Array.isArray(e['details']) ? e['details'][0] : undefined)['reason']) ?? str(e['status']) ?? String(answer.status));
    const said = str(body['error_description']) ?? str(e['message']) ?? `answered ${answer.status}`;
    const extra = { code: reason, retryAfterSeconds: retryAfter(answer) };
    if (reason === 'invalid_grant' || answer.status === 401 || reason === 'UNAUTHENTICATED') return new Trouble('revoked', `${LABEL} no longer accepts this sign-in (${said}). Connect it again.`, extra);
    if (answer.status === 429 || reason === 'RESOURCE_EXHAUSTED') return new Trouble('throttled', `${LABEL}'s rate limit was reached; it goes again later.`, { ...extra, retryAfterSeconds: extra.retryAfterSeconds ?? 120 });
    if (answer.status >= 500) return new Trouble('unavailable', `${LABEL} failed on its side: ${said}`, extra);
    if (answer.status === 404) return new Trouble('gone', `${LABEL} has no such post or location any more.`, extra);
    return new Trouble(kindOfStatus(answer.status), `${LABEL} refused ${what}: ${said}`, extra);
  }

  async function call(c: Call, what: string): Promise<Record<string, unknown>> {
    const answer = await http(c);
    if (answer.status >= 200 && answer.status < 300) return obj(answer.json());
    throw failure(answer, what);
  }

  const get = (url: string, token: string, what: string) => call({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } }, what);
  const google = googleSignIn({ app, name: NAME, label: LABEL, scopes: SCOPES, signIn, keeper, now, call, http });

  async function tokensOf(reference: string) {
    const got = await keeper.tokens(reference, google.policy);
    if (got === 'refreshing') throw new Trouble('unavailable', 'The sign-in is being renewed.');
    return got.tokens;
  }

  async function all(url: string, field: string, token: string, what: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let page: string | undefined;
    for (let i = 0; i < 20; i++) {
      const at = new URL(url);
      if (page !== undefined) at.searchParams.set('pageToken', page);
      const got = await get(at.toString(), token, what);
      for (const item of Array.isArray(got[field]) ? got[field] : []) items.push(obj(item));
      page = str(got['nextPageToken']);
      if (page === undefined) break;
    }
    return items;
  }

  async function recentPage(token: string, ref: string, pageToken: string | null): Promise<PostsPage> {
    const got = await get(`${POSTS}/${ref}/localPosts?${new URLSearchParams({ pageSize: '20', ...(pageToken === null ? {} : { pageToken }) }).toString()}`, token, "reading the location's posts");
    return { items: Array.isArray(got['localPosts']) ? got['localPosts'].map(obj) : [], next: str(got['nextPageToken']) ?? null };
  }

  async function recent(token: string, ref: string): Promise<Record<string, unknown>[]> {
    return (await recentPage(token, ref, null)).items;
  }

  const action = (options: SocialPayload['options'] | PostVersion['options']): string => {
    const given = options?.['callToAction'];
    return typeof given === 'string' && (ACTIONS as readonly string[]).includes(given.toUpperCase()) ? given.toUpperCase() : 'LEARN_MORE';
  };

  return {
    name: NAME,
    label: LABEL,
    kind: 'business-profile',
    signInUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    rules: { maxText: 1500, maxImages: 1, maxVideos: 0, maxVideoSeconds: null, maxBytes: null, needsMedia: false, firstComment: false },
    closedToOutsideAgents: true,
    keeps: { refreshDays: 30, disconnectedDays: 29 },
    outsideAgentsDraftOnly: false,
    figures: [],
    competitors: false,
    policy: google.policy,
    signIn: {
      authorize: (place, origin) => google.authorize(place, origin),
      checkState: (state, place) => signIn.check(state, place, NAME),
    },

    check(version: PostVersion) {
      const problems: VersionProblem[] = [];
      for (const m of version.media) {
        if (m.kind !== 'image') continue;
        const what = m.name || 'The photo';
        const ext = extension(m.name, m.url);
        if (ext !== null && !['jpg', 'jpeg', 'png'].includes(ext)) problems.push({ field: 'media', message: `${LABEL} takes JPEG or PNG photos; ${what} is not one.` });
        if (m.bytes !== null && m.bytes > MAX_PHOTO_BYTES) problems.push({ field: 'media', message: `${LABEL} takes photos up to 5 MB; ${what} is larger.` });
      }
      const given = version.options?.['callToAction'];
      if (given !== undefined && given !== null && (typeof given !== 'string' || !(ACTIONS as readonly string[]).includes(given.toUpperCase()))) {
        problems.push({ field: 'options', key: 'callToAction', message: `${LABEL}'s button is one of ${ACTIONS.join(', ')}.` });
      }
      if (given !== undefined && given !== null && String(given).toUpperCase() !== 'CALL' && version.link === null) {
        problems.push({ field: 'options', key: 'callToAction', message: `${LABEL}'s ${String(given)} button needs the post's link.` });
      }
      return problems;
    },

    async connect(code, context) {
      if (!context) return { ok: false, reason: `Connect ${LABEL} through its sign-in link.` };
      try {
        const first = await google.exchange(code, context.state);
        const scopes = (first.extra?.['scope'] ?? '').split(' ');
        const rights = scopes.includes(SCOPES[0] ?? '') ? ['read', 'publish'] : [];
        const owners = await all(`${ACCOUNTS}/accounts?pageSize=20`, 'accounts', first.access, 'reading the business accounts');
        const accounts: { ref: string; name: string }[] = [];
        for (const owner of owners) {
          const account = str(owner['name']);
          if (account === undefined) continue;
          for (const l of await all(`${INFO}/${account}/locations?${new URLSearchParams({ readMask: 'name,title,storefrontAddress', pageSize: '100' }).toString()}`, 'locations', first.access, "reading the account's locations")) {
            const location = str(l['name']);
            if (location === undefined) continue;
            const place = str(obj(l['storefrontAddress'])['locality']);
            accounts.push({ ref: `${account}/${location}`, name: `${str(l['title']) ?? location}${place === undefined ? '' : ` (${place})`}` });
          }
        }
        if (accounts.length === 0) return { ok: false, reason: `This Google account manages no business location.` };
        if (!rights.includes('publish')) return { ok: true, accounts, token: 'none', rights };
        const subject = owners.map((o) => str(o['name']) ?? '').sort()[0] ?? '';
        const refresh = await google.lasting(first, context.place, subject);
        if (refresh === null) return { ok: false, reason: `Google did not hand back a lasting sign-in. Remove this app's access in the Google account's security settings, then connect again.` };
        const token = await keeper.keep(context.place, { network: NAME, subject, refs: accounts.map((a) => a.ref), tokens: { ...first, refresh }, app: fingerprint(app.clientId) });
        return { ok: true, accounts, token, rights };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    async remove(reference, _ref, postId) {
      try {
        await call({ method: 'DELETE', url: `${POSTS}/${postId}`, headers: { authorization: `Bearer ${(await tokensOf(reference)).access}` } }, 'deleting the post');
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
        const failed: { sentAs: string; reason: string }[] = [];
        const listed = await pagedPosts((pageToken) => recentPage(access, ref, pageToken), 20, (p) => str(p['name']), (p) => Date.parse(str(p['createTime']) ?? ''), since);
        for (const p of listed.items) {
          const id = str(p['name']);
          if (id === undefined) continue;
          if (str(p['state']) === 'REJECTED') {
            failed.push({ sentAs: id, reason: `${LABEL} rejected the post after its review.` });
            continue;
          }
          out.push({ id, text: str(p['summary']) ?? '', url: str(p['searchUrl']) ?? PROFILE_URL, publishedAt: str(p['createTime']) ?? new Date(now()).toISOString(), figures: {} });
        }
        return { ok: true, posts: out, failed, ...readToOf(out, listed.more) };
      } catch (error) {
        return refusalOf(error, LABEL);
      }
    },

    postUrl: () => PROFILE_URL,

    revoke: (reference) => keeper.release(reference, (tokens) => google.giveBack(tokens)),

    stageSeconds: () => 5,

    stage: () => Promise.resolve({}),

    async commit(access, ref, _staged, payload, context) {
      const photo = payload.media.find((m) => m.kind === 'image');
      const button = action(payload.options);
      const body = {
        languageCode: typeof payload.options?.['languageCode'] === 'string' ? payload.options['languageCode'] : 'en',
        summary: cut(payload.text, 1500),
        topicType: 'STANDARD',
        ...(payload.link !== null ? { callToAction: { actionType: button, url: payload.link } } : button === 'CALL' ? { callToAction: { actionType: 'CALL' } } : {}),
        ...(photo ? { media: [{ mediaFormat: 'PHOTO', sourceUrl: photo.url }] } : {}),
      };
      await context.remember({});
      if (!context.mayWrite()) return { result: { status: 'not_written' } };
      try {
        const made = await call({ method: 'POST', url: `${POSTS}/${ref}/localPosts`, headers: { authorization: `Bearer ${access.tokens.access}` }, json: body, timeoutMs: 10_000 }, 'publishing the post');
        const id = str(made['name']);
        return { result: { status: 'sent', ...(id && { providerId: id }) }, url: str(made['searchUrl']) ?? PROFILE_URL };
      } catch (error) {
        return { result: afterWrite(error) };
      }
    },

    async find(access, ref, _state, payload, since) {
      try {
        const text = payload === null ? null : cut(payload.text, 1500).trim();
        for (const p of await recent(access.tokens.access, ref)) {
          const id = str(p['name']);
          const at = Date.parse(str(p['createTime']) ?? '');
          if (id === undefined || !(at >= since - 60_000)) continue;
          if (text === null || (str(p['summary']) ?? '').trim() === text) return { providerId: id, url: str(p['searchUrl']) ?? PROFILE_URL };
        }
        return false;
      } catch (error) {
        if (error instanceof Trouble || error instanceof Unreached) return null;
        throw error;
      }
    },
  };
}
