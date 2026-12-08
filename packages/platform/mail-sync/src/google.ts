// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { ProviderError, clientRefused, json, obj, list, q, send, str, failure, type Fetch } from './http.ts';
import { buildMail, parseMail } from './mime.ts';
import { BACKFILL_DAYS, DAY_MS, type Grant, type MailProvider, type Pulled, type Watch } from './types.ts';

export interface GoogleApp {
  clientId: string;
  clientSecret: string;
  redirectUri?: string | undefined;
  topic: string;
  appName?: string | undefined;
}

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const ASKED = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const READ_SCOPES = ['https://mail.google.com/', 'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.readonly'];
const SEND_SCOPES = ['https://mail.google.com/', 'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.send'];
const SKIP_LABELS = new Set(['DRAFT', 'CHAT', 'SPAM', 'TRASH']);
const SEARCH_SKIP = '-in:drafts -in:chats -in:spam -in:trash';
const PER_PULL = 100;
const HOUR = 3_600_000;

interface Cursor {
  p: 'gmail';
  h: string;
  t: number;
  b?: { q: string; page: string | null; n: number };
}

function readCursor(cursor: string | null): Cursor | null {
  if (cursor === null) return null;
  try {
    const c = obj(JSON.parse(cursor));
    if (c['p'] !== 'gmail' || typeof c['h'] !== 'string' || !/^\d+$/.test(c['h']) || typeof c['t'] !== 'number') return null;
    const b = c['b'] === undefined ? undefined : obj(c['b']);
    return {
      p: 'gmail',
      h: c['h'],
      t: c['t'],
      ...(b && typeof b['q'] === 'string' ? { b: { q: b['q'], page: str(b['page']) ?? null, n: typeof b['n'] === 'number' ? b['n'] : 0 } } : {}),
    };
  } catch {
    return null;
  }
}

function grantOf(body: Record<string, unknown>): Grant {
  const access = str(body['access_token']);
  if (!access) throw new ProviderError('refused', 'Google answered no access token');
  return {
    access,
    expiresInSeconds: Number(body['expires_in']) || 3600,
    refresh: str(body['refresh_token']) ?? null,
    scopes: (str(body['scope']) ?? '').split(/\s+/).filter(Boolean),
    idToken: str(body['id_token']) ?? null,
  };
}

export function googleProvider(app: GoogleApp, fetch: Fetch): MailProvider {
  const form = (extra: Record<string, string>) => ({ client_id: app.clientId, client_secret: app.clientSecret, ...extra });

  let keys: { set: ReturnType<typeof createLocalJWKSet>; at: number } | null = null;
  async function keysOf(force: boolean, now: number): Promise<ReturnType<typeof createLocalJWKSet>> {
    if (keys && !force && now - keys.at < HOUR) return keys.set;
    const body = await json(fetch, CERTS, {}, now, "reading Google's signing keys");
    keys = { set: createLocalJWKSet(body as unknown as JSONWebKeySet), at: now };
    return keys.set;
  }

  async function subjectOf(idToken: string, now: number): Promise<string> {
    for (const force of [false, true]) {
      try {
        const { payload } = await jwtVerify(idToken, await keysOf(force, now), { issuer: ISSUERS, audience: app.clientId, currentDate: new Date(now), clockTolerance: 30 });
        const subject = str(payload.sub);
        if (subject !== undefined) return subject;
        break;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (!force && error instanceof Error && error.name === 'JWKSNoMatchingKey') continue;
        break;
      }
    }
    throw new ProviderError('refused', "Google's sign-in answer carried an ID token that did not check out. Sign in again.", 400);
  }

  async function message(access: string, id: string, now: number): Promise<Pulled['mail'][number] | null> {
    let body: Record<string, unknown>;
    try {
      body = await json(fetch, `${GMAIL}/messages/${encodeURIComponent(id)}?format=raw`, { token: access }, now, 'reading a Gmail message');
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'gone') return null;
      throw error;
    }
    const labels = list(body['labelIds']).filter((l): l is string => typeof l === 'string');
    if (labels.some((l) => SKIP_LABELS.has(l))) return null;
    const raw = str(body['raw']);
    if (!raw) return null;
    const parsed = await parseMail(Buffer.from(raw, 'base64url')).catch(() => ({
      from: null,
      to: [],
      cc: [],
      bcc: [],
      authentication: null,
      bounce: null,
      automated: false,
      subject: '',
      text: '',
      html: null,
      messageId: null,
      inReplyTo: null,
      references: [],
      date: null,
    }));
    const internal = Number(str(body['internalDate']) ?? NaN);
    const at = Number.isFinite(internal) ? new Date(internal).toISOString() : (parsed.date ?? new Date(now).toISOString());
    const folder = labels.includes('SENT') ? 'sent' : 'inbox';
    const threadId = str(body['threadId']);
    return {
      id,
      folder,
      from: parsed.from ?? '',
      to: parsed.to,
      ...(parsed.cc.length ? { cc: parsed.cc } : {}),
      ...(parsed.bcc.length ? { bcc: parsed.bcc } : {}),
      ...(parsed.authentication ? { authentication: parsed.authentication } : {}),
      ...(parsed.bounce ? { bounce: parsed.bounce } : {}),
      ...(parsed.automated ? { automated: true } : {}),
      subject: parsed.subject,
      text: parsed.text,
      html: parsed.html,
      at,
      ...(threadId ? { threadId } : {}),
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      ...(parsed.references.length ? { references: parsed.references } : {}),
      matches: [`id:${id}`, ...(parsed.messageId ? [`mid:${parsed.messageId}`] : [])],
    };
  }

  async function profile(access: string, now: number): Promise<{ address: string; historyId: string }> {
    const body = await json(fetch, `${GMAIL}/profile`, { token: access }, now, 'reading the Gmail profile');
    const address = str(body['emailAddress']);
    const historyId = str(body['historyId']);
    if (!address || !historyId) throw new ProviderError('refused', 'Gmail gave no address or history id');
    return { address: address.toLowerCase(), historyId };
  }

  async function listing(access: string, c: Cursor & { b: NonNullable<Cursor['b']> }, now: number): Promise<Pulled> {
    const page = await json(
      fetch,
      `${GMAIL}/messages?q=${q(c.b.q)}&maxResults=${PER_PULL}${c.b.page ? `&pageToken=${q(c.b.page)}` : ''}`,
      { token: access },
      now,
      'listing Gmail messages',
    );
    const ids = list(page['messages']).flatMap((m) => {
      const id = str(obj(m)['id']);
      return id ? [id] : [];
    });
    const mail: Pulled['mail'] = [];
    for (const id of ids.reverse()) {
      const m = await message(access, id, now);
      if (m) mail.push(m);
    }
    const next = str(page['nextPageToken']) ?? null;
    const seen = c.b.n + ids.length;
    const estimate = Number(page['resultSizeEstimate']) || 0;
    const cursor: Cursor = next ? { ...c, t: now, b: { q: c.b.q, page: next, n: seen } } : { p: 'gmail', h: c.h, t: now };
    return { mail, cursor: JSON.stringify(cursor), more: next !== null, backlog: next ? Math.max(1, estimate - seen) : 0 };
  }

  async function history(access: string, c: Cursor, now: number): Promise<Pulled> {
    const ids: string[] = [];
    const seen = new Set<string>();
    const moved = new Set<string>();
    let pageToken: string | null = null;
    let last = c.h;
    let more = false;
    pages: for (;;) {
      const page = await json(
        fetch,
        `${GMAIL}/history?startHistoryId=${q(c.h)}&historyTypes=messageAdded&historyTypes=labelAdded&maxResults=500${pageToken ? `&pageToken=${q(pageToken)}` : ''}`,
        { token: access },
        now,
        'reading Gmail history',
      );
      const records = list(page['history']).map(obj);
      pageToken = str(page['nextPageToken']) ?? null;
      for (const [i, record] of records.entries()) {
        const intoInbox = list(record['labelsAdded']).filter((l) => list(obj(l)['labelIds']).includes('INBOX'));
        for (const [n, added] of [...list(record['messagesAdded']), ...intoInbox].entries()) {
          const m = obj(obj(added)['message']);
          const id = str(m['id']);
          const labels = list(m['labelIds']).filter((l): l is string => typeof l === 'string');
          if (!id || seen.has(id) || labels.some((l) => SKIP_LABELS.has(l))) continue;
          seen.add(id);
          ids.push(id);
          if (n >= list(record['messagesAdded']).length) moved.add(id);
        }
        last = str(record['id']) ?? last;
        if (ids.length >= PER_PULL && (i < records.length - 1 || pageToken !== null)) {
          more = true;
          break pages;
        }
      }
      if (pageToken === null) {
        last = str(page['historyId']) ?? last;
        break;
      }
    }
    const mail: Pulled['mail'] = [];
    for (const id of ids) {
      const m = await message(access, id, now);
      if (m && !(moved.has(id) && Date.parse(m.at) < now - BACKFILL_DAYS * DAY_MS)) mail.push(m);
    }
    return { mail, cursor: JSON.stringify({ p: 'gmail', h: last, t: now } satisfies Cursor), more, backlog: more ? 1 : 0 };
  }

  return {
    name: 'gmail',
    async exchange(code, now) {
      const answer = await send(fetch, TOKEN, { form: form({ grant_type: 'authorization_code', code, ...(app.redirectUri ? { redirect_uri: app.redirectUri } : {}) }) });
      if (answer.status === 400) throw new ProviderError('refused', 'Google refused the sign-in: the code is not valid or has expired. Sign in again.', 400);
      if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.headers, answer.text, now, 'exchanging the Google sign-in code');
      return grantOf(obj(JSON.parse(answer.text)));
    },
    async refresh(refreshToken, now) {
      const answer = await send(fetch, TOKEN, { form: form({ grant_type: 'refresh_token', refresh_token: refreshToken }) });
      if (answer.status === 400 && /invalid_grant/.test(answer.text)) throw new ProviderError('revoked', 'Google withdrew the grant: the person must sign in again.', 400);
      const ours = clientRefused(answer.status, answer.text, 'refreshing the Google access token');
      if (ours) throw ours;
      if (answer.status < 200 || answer.status >= 300) throw failure(answer.status, answer.headers, answer.text, now, 'refreshing the Google access token');
      return grantOf(obj(JSON.parse(answer.text)));
    },
    async identify(access, grant, now) {
      const { address } = await profile(access, now);
      const userId = grant.idToken ? await subjectOf(grant.idToken, now) : address;
      return { address, userId };
    },
    authorizeUrl({ state, redirectUri }) {
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({ client_id: app.clientId, redirect_uri: redirectUri, response_type: 'code', scope: ASKED.join(' '), access_type: 'offline', prompt: 'consent', state }).toString();
      return url.toString();
    },
    allows(scopes) {
      return { read: scopes.some((s) => READ_SCOPES.includes(s)), send: scopes.some((s) => SEND_SCOPES.includes(s)) };
    },
    async watch(access, _current, now): Promise<Watch> {
      const body = await json(fetch, `${GMAIL}/watch`, { token: access, json: { topicName: app.topic, labelIds: ['INBOX', 'SENT'], labelFilterBehavior: 'include' } }, now, 'watching the Gmail mailbox');
      const until = Number(str(body['expiration']) ?? body['expiration']);
      return { id: null, until: Number.isFinite(until) ? until : now + 7 * 24 * HOUR, clientState: null };
    },
    async unwatch(access, _watchId, now) {
      await json(fetch, `${GMAIL}/stop`, { token: access, method: 'POST' }, now, 'stopping the Gmail watch');
    },
    async revoke(refreshToken) {
      await send(fetch, REVOKE, { form: { token: refreshToken } });
    },
    async pull(access, cursor, now, backfillFrom) {
      let c = readCursor(cursor);
      if (c === null) {
        const { historyId } = await profile(access, now);
        c = { p: 'gmail', h: historyId, t: now, b: { q: `after:${Math.floor(backfillFrom / 1000)} ${SEARCH_SKIP}`, page: null, n: 0 } };
      }
      if (c.b) return listing(access, { ...c, b: c.b }, now);
      try {
        return await history(access, c, now);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== 'gone') throw error;
        const { historyId } = await profile(access, now);
        return listing(access, { p: 'gmail', h: historyId, t: now, b: { q: `after:${Math.floor((c.t - HOUR) / 1000)} ${SEARCH_SKIP}`, page: null, n: 0 } }, now);
      }
    },
    async probe(access, cursor, now) {
      const c = readCursor(cursor);
      if (c === null || c.b) return true;
      const { historyId } = await profile(access, now);
      return BigInt(historyId) > BigInt(c.h);
    },
    async find(access, messageId, now) {
      const page = await json(fetch, `${GMAIL}/messages?q=${q(`in:sent rfc822msgid:${messageId}`)}&maxResults=1`, { token: access }, now, 'looking for a sent message in Gmail');
      const first = list(page['messages'])[0];
      return first === undefined ? null : (str(obj(first)['id']) ?? null);
    },
    async send(access, mail, hooks, now) {
      const domain = mail.from.split('@')[1] ?? 'mail.invalid';
      const messageId = `<${mail.ref}@${domain}>`;
      const answers = mail.answers;
      const references = answers ? [...(answers.references ?? []), ...(answers.messageId ? [answers.messageId] : [])] : [];
      const raw = (await buildMail(mail, { messageId, inReplyTo: answers?.messageId ?? null, references, date: new Date(now) })).toString('base64url');
      await hooks.record(`mid:${messageId}`);
      const go = async (threadId: string | undefined) => {
        if (!hooks.mayWrite()) return null;
        return send(fetch, `${GMAIL}/messages/send`, { token: access, json: { raw, ...(threadId ? { threadId } : {}) } });
      };
      let answer: Awaited<ReturnType<typeof send>> | null;
      try {
        answer = await go(answers?.threadId);
        if (answer && answer.status === 404 && answers?.threadId) answer = await go(undefined);
      } catch {
        return { status: 'uncertain' };
      }
      if (answer === null) return { status: 'not_written' };
      if (answer.status >= 200 && answer.status < 300) {
        const id = str(obj(JSON.parse(answer.text))['id']);
        return id ? { status: 'sent', providerId: id } : { status: 'uncertain' };
      }
      const failed = failure(answer.status, answer.headers, answer.text, now, 'sending through Gmail');
      if (failed.kind === 'unauthorized') throw failed;
      if (failed.kind === 'rate-limited') return { status: 'throttled', ...(failed.retryAfterMs === null ? {} : { retryAfterSeconds: Math.ceil(failed.retryAfterMs / 1000) }) };
      if (failed.kind === 'unavailable') return { status: 'uncertain' };
      return { status: 'refused', reason: failed.message, code: String(answer.status) };
    },
  };
}
