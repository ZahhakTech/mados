// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { createFakeHttp, type FakeHttp, type HttpAnswer } from './fakes-http.ts';

export interface ApiEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  busy: boolean;
  ourId: string | null;
  locations?: GraphPlace[];
  description?: string;
  location?: string;
  attendees?: string[];
}

export interface GraphPlace {
  displayName: string;
  locationUri?: string;
  locationType?: string;
}

export interface ApiCalendarFake {
  readonly name: 'google' | 'outlook' | 'icloud';
  approve(url: string, userId: string): Promise<{ code: string; state: string }>;
  signIn(userId: string, calendars?: { id: string; name: string }[]): { code: string };
  readonly events: ApiEvent[];
  readonly writes: { eventId: string; ourId: string | null; at: string }[];
  addEvent(userId: string, event: Omit<ApiEvent, 'id' | 'ourId' | 'calendarId'> & { calendarId?: string }, options?: { lose?: boolean }): Promise<ApiEvent>;
  moveEvent(eventId: string, start: string, end: string, options?: { lose?: boolean }): Promise<void>;
  deleteEvent(eventId: string, options?: { lose?: boolean }): Promise<void>;
  reconcile(): Promise<void>;
  revoke(userId: string): Promise<void>;
  readonly channels: { id: string; userId: string; calendarId: string | null; expiresAt: number }[];
}

export interface ApiVideoFake {
  readonly name: 'google-meet' | 'teams' | 'zoom';
  approve(url: string, userId: string): Promise<{ code: string; state: string }>;
  signIn(userId: string): { code: string };
  readonly meetings: { id: string; userId: string; url: string; bookingId: string | null; start?: string; end?: string; ended?: boolean }[];
  revoke(userId: string): Promise<void>;
}

export interface CalendarApis {
  readonly network: FakeHttp;
  readonly apps: {
    google: { clientId: string; clientSecret: string };
    microsoft: { clientId: string; clientSecret: string; tenant: string };
    zoom: { clientId: string; clientSecret: string; webhookSecret: string };
    icloud: boolean;
  };
  google: ApiCalendarFake;
  outlook: ApiCalendarFake;
  icloud: ApiCalendarFake;
  googleMeet: ApiVideoFake;
  teams: ApiVideoFake;
  zoom: ApiVideoFake & { deauthorize(userId: string): Promise<number> };
  bindReceiver(receive: (request: Request) => Promise<Response>): void;
  bindReconcile(reconcile: () => Promise<void>): void;
  bindClock(now: () => number): void;
  graphFault(fault: ((request: Request) => HttpAnswer | null) | null): void;
  googleFault(fault: ((request: Request) => HttpAnswer | null) | null): void;
}

const hex = (bytes = 12) => randomBytes(bytes).toString('hex');
const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpAnswer => ({ status, body, headers });
const overlaps = (e: { start: string; end: string }, from: number, to: number) => Date.parse(e.start) < to && Date.parse(e.end) > from;
const jwt = (claims: Record<string, unknown>) => `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}.c2ln`;

async function formOf(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await request.text());
}

interface Person {
  userId: string;
  id: string;
  email: string;
  calendars: { id: string; name: string }[];
  revoked: boolean;
}

interface Code {
  userId: string;
  redirectUri: string | null;
  challenge: string | null;
  scopes: string[];
}

function oauth(options: { clientId: string; clientSecret: string; rotate: boolean; oneUse: boolean; now: () => number; person: (userId: string) => Person }) {
  const codes = new Map<string, Code>();
  const access = new Map<string, { userId: string; scopes: string[]; until: number }>();
  const refresh = new Map<string, { userId: string; scopes: string[] }>();
  return {
    access,
    code(userId: string, approval: { redirectUri: string | null; challenge: string | null; scopes: string[] }): string {
      const code = `c_${hex()}`;
      codes.set(code, { userId, ...approval });
      return code;
    },
    token(form: URLSearchParams, client: { id: string | null; secret: string | null }): { answer: HttpAnswer; error: string } | { granted: { userId: string; scopes: string[]; access: string; refresh: string } } {
      const refuse = (status: number, error: string, description: string) => ({ answer: json(status, { error, error_description: description }), error });
      if (client.id !== options.clientId || client.secret !== options.clientSecret) return refuse(401, 'invalid_client', 'Client authentication failed.');
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const code = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!code) return refuse(400, 'invalid_grant', 'Malformed auth code.');
        if (code.redirectUri !== null && code.redirectUri !== form.get('redirect_uri')) return refuse(400, 'redirect_uri_mismatch', 'Bad Request');
        if (code.challenge !== null && s256(form.get('code_verifier') ?? '') !== code.challenge) return refuse(400, 'invalid_grant', 'Invalid code verifier.');
        if (options.person(code.userId).revoked) return refuse(400, 'invalid_grant', 'Account revoked.');
        return { granted: issue(code.userId, code.scopes) };
      }
      if (grant === 'refresh_token') {
        const token = form.get('refresh_token') ?? '';
        const held = refresh.get(token);
        if (!held || options.person(held.userId).revoked) return refuse(400, 'invalid_grant', 'Token has been expired or revoked.');
        if (options.oneUse) refresh.delete(token);
        return { granted: issue(held.userId, held.scopes, options.rotate ? undefined : token) };
      }
      return refuse(400, 'unsupported_grant_type', 'Unsupported grant type.');
    },
    forget(userId: string): void {
      for (const [token, held] of access) if (held.userId === userId) access.delete(token);
      for (const [token, held] of refresh) if (held.userId === userId) refresh.delete(token);
    },
    who(request: Request): { userId: string; scopes: string[] } | null {
      const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
      const held = access.get(token);
      if (!held || held.until <= options.now() || options.person(held.userId).revoked) return null;
      return held;
    },
  };
  function issue(userId: string, scopes: string[], keepRefresh?: string) {
    const token = `at_${hex(16)}`;
    access.set(token, { userId, scopes, until: options.now() + 3_599_000 });
    const next = keepRefresh ?? `rt_${hex(16)}`;
    refresh.set(next, { userId, scopes });
    return { userId, scopes, access: token, refresh: next };
  }
}

function calendarStore(name: ApiCalendarFake['name'], people: Map<string, Person>, makePerson: (userId: string) => Person) {
  const events: ApiEvent[] = [];
  const writes: ApiCalendarFake['writes'] = [];
  const owner = new Map<string, string>();
  const deleted: ApiEvent[] = [];
  return {
    events,
    writes,
    owner,
    deleted,
    person(userId: string): Person {
      let p = people.get(userId);
      if (!p) {
        p = makePerson(userId);
        people.set(userId, p);
      }
      return p;
    },
    add(userId: string, calendarId: string, event: Omit<ApiEvent, 'calendarId'>): ApiEvent {
      const made: ApiEvent = { ...event, calendarId };
      events.push(made);
      owner.set(made.id, userId);
      return made;
    },
    find: (id: string) => events.find((e) => e.id === id),
    name,
  };
}

export function createCalendarApis(): CalendarApis {
  const network = createFakeHttp();
  let clock: () => number = Date.now;
  const now = () => clock();
  let receiver: ((request: Request) => Promise<Response>) | null = null;
  let reconciler: (() => Promise<void>) | null = null;
  const post = async (request: Request): Promise<Response> => {
    if (!receiver) throw new Error('the calendar API fakes post before the adapters are bound');
    return receiver(request);
  };
  const reconcile = async () => {
    if (reconciler) await reconciler();
  };
  const apps = {
    google: { clientId: 'cal-client.apps.googleusercontent.com', clientSecret: `GOCSPX-${hex()}` },
    microsoft: { clientId: randomUUID(), clientSecret: `ms~${hex()}`, tenant: 'common' },
    zoom: { clientId: `zm${hex(6)}`, clientSecret: hex(16), webhookSecret: hex(16) },
    icloud: true,
  };
  const approvalOf = (url: string) => {
    const u = new URL(url);
    const scopes = (u.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean);
    return { u, state: u.searchParams.get('state') ?? '', redirectUri: u.searchParams.get('redirect_uri'), challenge: u.searchParams.get('code_challenge'), scopes };
  };

  const googlePeople = new Map<string, Person>();
  const google = calendarStore('google', googlePeople, (userId) => {
    const email = `p${hex(4)}@gmail.example`;
    return { userId, id: String(100_000_000_000 + Math.floor(Math.random() * 1e11)), email, calendars: [{ id: email, name: 'Calendar' }], revoked: false };
  });
  const googleAuth = oauth({ ...{ clientId: apps.google.clientId, clientSecret: apps.google.clientSecret }, rotate: false, oneUse: false, now, person: (u) => google.person(u) });
  const googleChannels = new Map<string, { id: string; userId: string; calendarId: string; token: string; address: string; resourceId: string; expiresAt: number; n: number }>();
  const googleSpaces: ApiVideoFake['meetings'] = [];
  const googleCalendarIds = (p: Person) => p.calendars;
  const googleUnauthorized = json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED', errors: [{ reason: 'authError' }] } });
  const googleEvent = (e: ApiEvent) => ({
    kind: 'calendar#event',
    id: e.id,
    status: 'confirmed',
    summary: e.title,
    ...(e.location ? { location: e.location } : {}),
    ...(e.description === undefined ? {} : { description: e.description }),
    ...(e.attendees === undefined ? {} : { attendees: e.attendees.map((email) => ({ email, responseStatus: 'needsAction' })) }),
    start: { dateTime: e.start, timeZone: 'UTC' },
    end: { dateTime: e.end, timeZone: 'UTC' },
    ...(e.busy ? {} : { transparency: 'transparent' }),
    ...(e.ourId ? { extendedProperties: { private: googlePrivate.get(e.id) ?? {} } } : {}),
  });
  const googleDeleted = (e: ApiEvent) => ({ kind: 'calendar#event', id: e.id, status: 'cancelled' });
  let googleFault: ((request: Request) => HttpAnswer | null) | null = null;
  const googlePrivate = new Map<string, Record<string, string>>();
  async function googleNotify(userId: string, calendarId: string, state: 'sync' | 'exists'): Promise<void> {
    for (const c of googleChannels.values()) {
      if (c.userId !== userId || c.calendarId !== calendarId || c.expiresAt <= now()) continue;
      c.n++;
      await post(
        new Request(c.address, {
          method: 'POST',
          headers: { 'x-goog-channel-id': c.id, 'x-goog-channel-token': c.token, 'x-goog-resource-id': c.resourceId, 'x-goog-resource-state': state, 'x-goog-message-number': String(c.n), 'x-goog-channel-expiration': new Date(c.expiresAt).toUTCString() },
        }),
      );
    }
  }

  let googleKey: Promise<{ key: CryptoKey; jwk: JWK }> | null = null;
  const googleSigner = () =>
    (googleKey ??= (async () => {
      const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
      return { key: privateKey, jwk: { ...(await exportJWK(publicKey)), kid: hex(10), alg: 'RS256', use: 'sig' } };
    })());
  const googleIdToken = async (claims: Record<string, unknown>): Promise<string> => {
    const { key, jwk } = await googleSigner();
    const at = Math.floor(now() / 1000);
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: jwk.kid ?? '', typ: 'JWT' }).setIssuer('https://accounts.google.com').setAudience(apps.google.clientId).setIssuedAt(at).setExpirationTime(at + 3600).sign(key);
  };

  network.serve('oauth2.googleapis.com', async (request) => {
    if (new URL(request.url).pathname !== '/token' || request.method !== 'POST') return json(404, { error: 'not_found' });
    const form = await formOf(request);
    const answered = googleAuth.token(form, { id: form.get('client_id'), secret: form.get('client_secret') });
    if ('answer' in answered) return answered.answer;
    const out = answered.granted;
    const p = google.person(out.userId);
    return json(200, {
      access_token: out.access,
      expires_in: 3599,
      ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: out.refresh } : {}),
      scope: out.scopes.join(' '),
      token_type: 'Bearer',
      id_token: await googleIdToken({ sub: p.id, email: p.email, email_verified: true, azp: apps.google.clientId }),
    });
  });

  network.serve('www.googleapis.com', async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/oauth2/v3/certs' && request.method === 'GET') return json(200, { keys: [(await googleSigner()).jwk] });
    const faulted = googleFault?.(request) ?? null;
    if (faulted !== null) return faulted;
    const who = googleAuth.who(request);
    if (!who) return googleUnauthorized;
    const p = google.person(who.userId);
    const path = url.pathname.replace(/^\/calendar\/v3/, '');
    if (path === '/users/me/calendarList' && request.method === 'GET') {
      return json(200, { kind: 'calendar#calendarList', items: googleCalendarIds(p).map((c, i) => ({ kind: 'calendar#calendarListEntry', id: c.id, summary: c.name, accessRole: 'owner', ...(i === 0 ? { primary: true } : {}) })) });
    }
    if (path === '/channels/stop' && request.method === 'POST') {
      const body = (await request.json()) as { id?: string };
      googleChannels.delete(body.id ?? '');
      return { status: 204 };
    }
    const m = /^\/calendars\/([^/]+)\/events(?:\/(watch|[^/]+))?$/.exec(path);
    if (!m) return json(404, { error: { code: 404, message: 'Not Found' } });
    const calendarId = decodeURIComponent(m[1] ?? '');
    if (!googleCalendarIds(p).some((c) => c.id === calendarId)) return json(404, { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } });
    const tail = m[2];
    if (tail === 'watch' && request.method === 'POST') {
      const body = (await request.json()) as { id: string; token: string; address: string; params?: { ttl?: string } };
      const ttl = Number(body.params?.ttl ?? 604_800);
      const channel = { id: body.id, userId: p.userId, calendarId, token: body.token, address: body.address, resourceId: `res_${hex(8)}`, expiresAt: now() + Math.min(ttl, 604_800) * 1000, n: 0 };
      googleChannels.set(channel.id, channel);
      setTimeout(() => void googleNotify(p.userId, calendarId, 'sync').catch(() => undefined), 0);
      return json(200, { kind: 'api#channel', id: channel.id, resourceId: channel.resourceId, resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?alt=json`, token: channel.token, expiration: String(channel.expiresAt) });
    }
    const mine = google.events.filter((e) => google.owner.get(e.id) === p.userId && e.calendarId === calendarId);
    if (tail === undefined && request.method === 'GET') {
      const from = Date.parse(url.searchParams.get('timeMin') ?? '');
      const to = Date.parse(url.searchParams.get('timeMax') ?? '');
      const size = Math.min(Number(url.searchParams.get('maxResults') ?? 250), 2500, 50);
      const start = Number(url.searchParams.get('pageToken') ?? 0);
      const gone = url.searchParams.get('showDeleted') === 'true' ? google.deleted.filter((e) => google.owner.get(e.id) === p.userId && e.calendarId === calendarId && overlaps(e, from, to)) : [];
      const found = [...mine.filter((e) => overlaps(e, from, to)), ...gone].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      const page = found.slice(start, start + size);
      return json(200, { kind: 'calendar#events', summary: calendarId, timeZone: 'UTC', items: page.map((e) => (google.deleted.includes(e) ? googleDeleted(e) : googleEvent(e))), ...(start + size < found.length ? { nextPageToken: String(start + size) } : {}) });
    }
    if (tail === undefined && request.method === 'POST') {
      const body = (await request.json()) as { id?: string; summary?: string; location?: string; start: { dateTime: string }; end: { dateTime: string }; extendedProperties?: { private?: Record<string, string> } };
      const id = body.id ?? hex(13);
      if (mine.some((e) => e.id === id) || google.deleted.some((e) => e.id === id && e.calendarId === calendarId && google.owner.get(e.id) === p.userId)) return json(409, { error: { code: 409, message: 'The requested identifier already exists.', errors: [{ domain: 'global', reason: 'duplicate', message: 'The requested identifier already exists.' }] } });
      const ours = body.extendedProperties?.private?.['bookingRef'] ?? null;
      const made = google.add(p.userId, calendarId, { id, title: body.summary ?? '', ...(body.location ? { location: body.location } : {}), start: body.start.dateTime, end: body.end.dateTime, busy: true, ourId: ours });
      googlePrivate.set(id, body.extendedProperties?.private ?? {});
      google.writes.push({ eventId: id, ourId: ours, at: new Date(now()).toISOString() });
      return json(200, googleEvent(made));
    }
    const eventId = decodeURIComponent(tail ?? '');
    const event = mine.find((e) => e.id === eventId);
    if (request.method === 'PUT') {
      if (!event) return json(404, { error: { code: 404, message: 'Not Found' } });
      const body = (await request.json()) as { summary?: string; description?: string; location?: string; start: { dateTime: string }; end: { dateTime: string }; extendedProperties?: { private?: Record<string, string> } };
      Object.assign(event, { title: body.summary ?? event.title, start: body.start.dateTime, end: body.end.dateTime, location: body.location || undefined, description: body.description, attendees: undefined });
      googlePrivate.set(event.id, body.extendedProperties?.private ?? {});
      google.writes.push({ eventId: event.id, ourId: event.ourId, at: new Date(now()).toISOString() });
      return json(200, googleEvent(event));
    }
    if (request.method === 'PATCH') {
      const was = google.deleted.find((e) => e.id === eventId && google.owner.get(e.id) === p.userId && e.calendarId === calendarId);
      const body = (await request.json()) as { summary?: string; status?: string; location?: string; start?: { dateTime: string }; end?: { dateTime: string }; extendedProperties?: { private?: Record<string, string> } };
      const target = event ?? (was !== undefined && body.status === 'confirmed' ? was : undefined);
      if (!target) return json(404, { error: { code: 404, message: 'Not Found' } });
      if (target === was) {
        google.deleted.splice(google.deleted.indexOf(was), 1);
        google.events.push(was);
      }
      Object.assign(target, { title: body.summary ?? target.title, start: body.start?.dateTime ?? target.start, end: body.end?.dateTime ?? target.end });
      if (body.location !== undefined) {
        if (body.location) target.location = body.location;
        else delete target.location;
      }
      if (body.extendedProperties?.private) googlePrivate.set(target.id, { ...(googlePrivate.get(target.id) ?? {}), ...body.extendedProperties.private });
      google.writes.push({ eventId: target.id, ourId: target.ourId, at: new Date(now()).toISOString() });
      return json(200, googleEvent(target));
    }
    if (request.method === 'DELETE') {
      if (!event) return json(410, { error: { code: 410, message: 'Resource has been deleted' } });
      google.events.splice(google.events.indexOf(event), 1);
      google.deleted.push(event);
      google.writes.push({ eventId: event.id, ourId: event.ourId, at: new Date(now()).toISOString() });
      return { status: 204 };
    }
    return json(405, { error: { code: 405, message: 'Method Not Allowed' } });
  });

  network.serve('meet.googleapis.com', async (request) => {
    const who = googleAuth.who(request);
    if (!who) return googleUnauthorized;
    if (!who.scopes.includes('https://www.googleapis.com/auth/meetings.space.created')) return json(403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } });
    const named = /^\/v2\/spaces\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (named !== undefined && (request.method === 'GET' || request.method === 'PATCH')) {
      const held = googleSpaces.find((s) => s.userId === who.userId && (s.id === `spaces/${named}` || s.url === `https://meet.google.com/${named}`));
      if (!held) return json(404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
      if (request.method === 'PATCH') {
        const body = (await request.json()) as { config?: { accessType?: string } };
        if (new URL(request.url).searchParams.get('updateMask') !== 'config.accessType' || body.config?.accessType === undefined) return json(400, { error: { code: 400, message: 'Invalid update mask.', status: 'INVALID_ARGUMENT' } });
        held.ended = body.config.accessType === 'RESTRICTED';
      }
      return json(200, { name: held.id, meetingUri: held.url, meetingCode: held.url.split('/').pop(), config: { accessType: held.ended ? 'RESTRICTED' : 'OPEN', entryPointAccess: 'ALL' } });
    }
    if (new URL(request.url).pathname !== '/v2/spaces' || request.method !== 'POST') return json(404, { error: { code: 404, message: 'Not Found' } });
    const code = `${hex(2).slice(0, 3)}-${hex(2)}-${hex(2).slice(0, 3)}`;
    const space = { name: `spaces/${hex(6)}`, meetingUri: `https://meet.google.com/${code}`, meetingCode: code, config: { accessType: 'OPEN', entryPointAccess: 'ALL' } };
    googleSpaces.push({ id: space.name, userId: who.userId, url: space.meetingUri, bookingId: null, ended: false });
    return json(200, space);
  });

  const googleApprove = (url: string, userId: string) => {
    const a = approvalOf(url);
    if (a.u.host !== 'accounts.google.com') throw new Error(`not Google's approval screen: ${a.u.host}`);
    google.person(userId).revoked = false;
    return Promise.resolve({ code: googleAuth.code(userId, a), state: a.state });
  };

  const msPeople = new Map<string, Person>();
  const outlook = calendarStore('outlook', msPeople, (userId) => ({ userId, id: randomUUID(), email: `p${hex(4)}@contoso.example`, calendars: [{ id: `AAMk${hex(20)}=`, name: 'Calendar' }], revoked: false }));
  const msAuth = oauth({ clientId: apps.microsoft.clientId, clientSecret: apps.microsoft.clientSecret, rotate: true, oneUse: false, now, person: (u) => outlook.person(u) });
  const msTenant = new Map<string, string>();
  const msSubscriptions = new Map<string, { id: string; userId: string; clientState: string; notificationUrl: string; expiresAt: number }>();
  const msProps = new Map<string, Record<string, string>>();
  const msTransactions = new Map<string, string>();
  const teamsMeetings: ApiVideoFake['meetings'] = [];
  const teamsByExternal = new Map<string, { id: string; joinWebUrl: string }>();
  const graphError = (status: number, code: string, message: string) => json(status, { error: { code, message, innerError: { date: new Date(now()).toISOString(), 'request-id': randomUUID() } } });
  const graphDate = (iso: string) => ({ dateTime: new Date(Date.parse(iso)).toISOString().replace('Z', '0000'), timeZone: 'UTC' });
  const graphInstant = (value: { dateTime: string; timeZone?: string }) => new Date(Date.parse(/Z$/.test(value.dateTime) ? value.dateTime : `${value.dateTime}Z`)).toISOString();
  const graphEvent = (e: ApiEvent) => ({
    '@odata.etag': `W/"${hex(6)}"`,
    id: e.id,
    subject: e.title,
    start: graphDate(e.start),
    end: graphDate(e.end),
    showAs: e.busy ? 'busy' : 'free',
    isCancelled: false,
    responseStatus: { response: 'organizer', time: '0001-01-01T00:00:00Z' },
    location: graphLocation(e.locations ?? []),
    locations: (e.locations ?? []).map((l) => ({ locationType: 'default', ...l })),
    ...(msProps.has(e.id) ? { singleValueExtendedProperties: Object.entries(msProps.get(e.id) ?? {}).map(([id, value]) => ({ id, value })) } : {}),
  });
  const graphLocation = (all: readonly GraphPlace[]) =>
    all.length === 1 ? { locationType: 'default', ...all[0] } : { displayName: all.map((l) => l.displayName).join('; '), locationType: 'default' };
  const placesOf = (body: { location?: { displayName?: string; locationUri?: string } | null; locations?: { displayName?: string; locationUri?: string }[] }): GraphPlace[] | undefined => {
    const one = (l: { displayName?: string; locationUri?: string }): GraphPlace => ({ displayName: l.displayName ?? '', ...(l.locationUri ? { locationUri: l.locationUri } : {}) });
    if (body.locations !== undefined) return body.locations.map(one).filter((l) => l.displayName !== '' || l.locationUri !== undefined);
    if (body.location !== undefined) return body.location && (body.location.displayName ?? '') !== '' ? [one(body.location)] : [];
    return undefined;
  };
  let graphFault: ((request: Request) => HttpAnswer | null) | null = null;
  async function msNotify(userId: string, eventId: string, changeType: 'created' | 'updated' | 'deleted'): Promise<void> {
    const p = outlook.person(userId);
    for (const s of msSubscriptions.values()) {
      if (s.userId !== userId || s.expiresAt <= now()) continue;
      const body = {
        value: [
          {
            subscriptionId: s.id,
            subscriptionExpirationDateTime: new Date(s.expiresAt).toISOString(),
            changeType,
            resource: `Users/${p.id}/Events/${eventId}`,
            resourceData: { '@odata.type': '#Microsoft.Graph.Event', '@odata.id': `Users/${p.id}/Events/${eventId}`, id: eventId },
            clientState: s.clientState,
            tenantId: msTenant.get(userId) ?? randomUUID(),
          },
        ],
      };
      await post(new Request(s.notificationUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    }
  }

  const msNotifyLater = (userId: string, eventId: string, changeType: 'created' | 'updated' | 'deleted') => {
    setTimeout(() => void msNotify(userId, eventId, changeType).catch(() => undefined), 0);
  };

  network.serve('login.microsoftonline.com', async (request) => {
    if (!/\/oauth2\/v2\.0\/token$/.test(new URL(request.url).pathname) || request.method !== 'POST') return json(404, { error: 'not_found' });
    const form = await formOf(request);
    const answered = msAuth.token(form, { id: form.get('client_id'), secret: form.get('client_secret') });
    if ('answer' in answered) return answered.error === 'invalid_grant' ? json(400, { error: 'invalid_grant', error_description: 'AADSTS70000: The provided grant has expired due to it being revoked.', error_codes: [70000] }) : answered.answer;
    const out = answered.granted;
    const p = outlook.person(out.userId);
    const tid = msTenant.get(out.userId) ?? randomUUID();
    msTenant.set(out.userId, tid);
    return json(200, { token_type: 'Bearer', scope: out.scopes.filter((s) => s !== 'offline_access' && s !== 'openid').join(' '), expires_in: 3600, ext_expires_in: 3600, access_token: out.access, refresh_token: out.refresh, id_token: jwt({ aud: apps.microsoft.clientId, oid: p.id, tid, sub: hex(16) }) });
  });

  network.serve('graph.microsoft.com', async (request) => {
    const faulted = graphFault?.(request) ?? null;
    if (faulted !== null) return faulted;
    const url = new URL(request.url);
    const who = msAuth.who(request);
    if (!who) return graphError(401, 'InvalidAuthenticationToken', 'Access token has expired or is not yet valid.');
    const p = outlook.person(who.userId);
    const path = url.pathname.replace(/^\/v1\.0/, '');
    if (path === '/me' && request.method === 'GET') return json(200, { id: p.id, displayName: 'Person', mail: p.email, userPrincipalName: p.email });
    if (path === '/me/calendars' && request.method === 'GET') return json(200, { value: p.calendars.map((c, i) => ({ id: c.id, name: c.name, isDefaultCalendar: i === 0, canEdit: true })) });
    if (path === '/subscriptions' && request.method === 'POST') {
      const body = (await request.json()) as { notificationUrl: string; lifecycleNotificationUrl?: string; clientState?: string; expirationDateTime: string; resource: string };
      for (const address of [body.notificationUrl, body.lifecycleNotificationUrl].filter((a): a is string => a !== undefined)) {
        const token = `Validation: ${hex(8)}`;
        const answer = await post(new Request(`${address}?validationToken=${encodeURIComponent(token)}`, { method: 'POST' }));
        if (answer.status !== 200 || (await answer.text()) !== token) return graphError(400, 'ValidationError', 'Subscription validation request failed. Notification endpoint must respond with 200 OK to validation request.');
      }
      const expiresAt = Math.min(Date.parse(body.expirationDateTime), now() + 4230 * 60_000);
      const s = { id: randomUUID(), userId: p.userId, clientState: body.clientState ?? '', notificationUrl: body.notificationUrl, expiresAt };
      msSubscriptions.set(s.id, s);
      return json(201, { id: s.id, resource: body.resource, changeType: 'created,updated,deleted', clientState: s.clientState, notificationUrl: s.notificationUrl, expirationDateTime: new Date(expiresAt).toISOString() });
    }
    const sub = /^\/subscriptions\/([^/]+)$/.exec(path);
    if (sub) {
      const s = msSubscriptions.get(decodeURIComponent(sub[1] ?? ''));
      if (!s || s.userId !== p.userId) return graphError(404, 'ResourceNotFound', 'The object was not found.');
      if (request.method === 'DELETE') {
        msSubscriptions.delete(s.id);
        return { status: 204 };
      }
      const body = (await request.json()) as { expirationDateTime: string };
      s.expiresAt = Math.min(Date.parse(body.expirationDateTime), now() + 4230 * 60_000);
      return json(200, { id: s.id, expirationDateTime: new Date(s.expiresAt).toISOString() });
    }
    if (path === '/me/onlineMeetings/createOrGet' && request.method === 'POST') {
      if (!who.scopes.includes('OnlineMeetings.ReadWrite')) return graphError(403, 'Forbidden', 'Insufficient privileges.');
      const body = (await request.json()) as { externalId: string; subject?: string; startDateTime?: string; endDateTime?: string };
      let meeting = teamsByExternal.get(`${p.userId}:${body.externalId}`);
      if (!meeting) {
        meeting = { id: `MSo1N2Y5${hex(16)}`, joinWebUrl: `https://teams.microsoft.com/l/meetup-join/19%3ameeting_${hex(16)}%40thread.v2/0` };
        teamsByExternal.set(`${p.userId}:${body.externalId}`, meeting);
        teamsMeetings.push({ id: meeting.id, userId: p.userId, url: meeting.joinWebUrl, bookingId: body.externalId, ...(body.startDateTime === undefined ? {} : { start: body.startDateTime }), ...(body.endDateTime === undefined ? {} : { end: body.endDateTime }), ended: false });
        return json(201, { ...meeting, externalId: body.externalId, subject: body.subject ?? null });
      }
      return json(200, { ...meeting, externalId: body.externalId });
    }
    if (path === '/me/onlineMeetings' && request.method === 'GET') {
      if (!who.scopes.includes('OnlineMeetings.ReadWrite')) return graphError(403, 'Forbidden', 'Insufficient privileges.');
      const asked = /^JoinWebUrl eq '(.*)'$/.exec(new URL(request.url).searchParams.get('$filter') ?? '')?.[1]?.replaceAll("''", "'");
      if (asked === undefined) return graphError(400, 'BadRequest', 'Filter expression expected: JoinWebUrl eq.');
      const found = teamsMeetings.filter((m) => m.userId === p.userId && m.url === asked && m.ended !== true);
      return json(200, { value: found.map((m) => ({ id: m.id, joinWebUrl: m.url, startDateTime: m.start ?? null, endDateTime: m.end ?? null })) });
    }
    const online = /^\/me\/onlineMeetings\/([^/]+)$/.exec(path);
    if (online && (request.method === 'PATCH' || request.method === 'DELETE')) {
      if (!who.scopes.includes('OnlineMeetings.ReadWrite')) return graphError(403, 'Forbidden', 'Insufficient privileges.');
      const meeting = teamsMeetings.find((m) => m.userId === p.userId && m.id === decodeURIComponent(online[1] ?? '') && m.ended !== true);
      if (!meeting) return graphError(404, 'NotFound', 'Meeting not found.');
      if (request.method === 'DELETE') {
        meeting.ended = true;
        return { status: 204 };
      }
      const body = (await request.json()) as { startDateTime?: string; endDateTime?: string };
      if (body.startDateTime !== undefined) meeting.start = body.startDateTime;
      if (body.endDateTime !== undefined) meeting.end = body.endDateTime;
      return json(200, { id: meeting.id, joinWebUrl: meeting.url, startDateTime: meeting.start ?? null, endDateTime: meeting.end ?? null });
    }
    const one = /^\/me\/events\/([^/]+)$/.exec(path);
    if (one) {
      const event = outlook.find(decodeURIComponent(one[1] ?? ''));
      if (!event || outlook.owner.get(event.id) !== p.userId) return graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');
      if (request.method === 'GET') return json(200, graphEvent(event));
      if (request.method === 'DELETE') {
        outlook.events.splice(outlook.events.indexOf(event), 1);
        outlook.writes.push({ eventId: event.id, ourId: event.ourId, at: new Date(now()).toISOString() });
        msNotifyLater(p.userId, event.id, 'deleted');
        return { status: 204 };
      }
      const body = (await request.json()) as { subject?: string; start?: { dateTime: string }; end?: { dateTime: string }; location?: { displayName?: string; locationUri?: string } | null; locations?: { displayName?: string; locationUri?: string }[]; singleValueExtendedProperties?: { id: string; value: string }[] };
      Object.assign(event, { title: body.subject ?? event.title, start: body.start ? graphInstant(body.start) : event.start, end: body.end ? graphInstant(body.end) : event.end });
      const places = placesOf(body);
      if (places !== undefined) event.locations = places;
      for (const prop of body.singleValueExtendedProperties ?? []) msProps.set(event.id, { ...(msProps.get(event.id) ?? {}), [prop.id]: prop.value });
      outlook.writes.push({ eventId: event.id, ourId: event.ourId, at: new Date(now()).toISOString() });
      msNotifyLater(p.userId, event.id, 'updated');
      return json(200, graphEvent(event));
    }
    const cal = /^\/me\/calendars\/([^/]+)\/(calendarView|events)$/.exec(path);
    if (!cal) return graphError(404, 'ResourceNotFound', 'Resource not found for the segment.');
    const calendarId = decodeURIComponent(cal[1] ?? '');
    if (!p.calendars.some((c) => c.id === calendarId)) return graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.');
    const mine = outlook.events.filter((e) => outlook.owner.get(e.id) === p.userId && e.calendarId === calendarId);
    if (cal[2] === 'calendarView') {
      if (!/outlook\.timezone="UTC"/.test(request.headers.get('prefer') ?? '')) return graphError(400, 'BadRequest', 'This fake answers in UTC only.');
      const from = Date.parse(url.searchParams.get('startDateTime') ?? '');
      const to = Date.parse(url.searchParams.get('endDateTime') ?? '');
      const top = Math.min(Number(url.searchParams.get('$top') ?? 10), 50);
      const skip = Number(url.searchParams.get('$skip') ?? 0);
      const found = mine.filter((e) => overlaps(e, from, to)).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      const next = new URL(url);
      next.searchParams.set('$skip', String(skip + top));
      return json(200, { '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#Collection(event)', value: found.slice(skip, skip + top).map(graphEvent), ...(skip + top < found.length ? { '@odata.nextLink': next.toString() } : {}) });
    }
    if (request.method === 'GET') {
      const filter = url.searchParams.get('$filter') ?? '';
      const m = /ep\/id eq '([^']+)' and ep\/value eq '((?:[^']|'')*)'/.exec(filter);
      const found = m ? mine.filter((e) => msProps.get(e.id)?.[m[1] ?? ''] === (m[2] ?? '').replace(/''/g, "'")) : mine;
      return json(200, { value: found.slice(0, 1).map((e) => ({ id: e.id })) });
    }
    if (request.method === 'POST') {
      const body = (await request.json()) as { subject?: string; start: { dateTime: string }; end: { dateTime: string }; location?: { displayName?: string; locationUri?: string } | null; locations?: { displayName?: string; locationUri?: string }[]; transactionId?: string; singleValueExtendedProperties?: { id: string; value: string }[] };
      const again = body.transactionId === undefined ? undefined : msTransactions.get(`${p.userId}:${body.transactionId}`);
      const existing = again === undefined ? undefined : outlook.find(again);
      if (existing) return json(201, graphEvent(existing));
      const props = Object.fromEntries((body.singleValueExtendedProperties ?? []).map((x) => [x.id, x.value]));
      const ours = Object.entries(props).find(([id]) => / Name bookingRef$/.test(id))?.[1] ?? null;
      const made = outlook.add(p.userId, calendarId, { id: `AAMkAD${hex(24)}=`, title: body.subject ?? '', start: graphInstant(body.start), end: graphInstant(body.end), busy: true, ourId: ours, locations: placesOf(body) ?? [] });
      msProps.set(made.id, props);
      if (body.transactionId !== undefined) msTransactions.set(`${p.userId}:${body.transactionId}`, made.id);
      outlook.writes.push({ eventId: made.id, ourId: ours, at: new Date(now()).toISOString() });
      msNotifyLater(p.userId, made.id, 'created');
      return json(201, graphEvent(made));
    }
    return graphError(405, 'MethodNotAllowed', 'Method not allowed.');
  });

  const msApprove = (url: string, userId: string) => {
    const a = approvalOf(url);
    if (a.u.host !== 'login.microsoftonline.com') throw new Error(`not Microsoft's approval screen: ${a.u.host}`);
    outlook.person(userId).revoked = false;
    return Promise.resolve({ code: msAuth.code(userId, a), state: a.state });
  };

  const applePeople = new Map<string, Person & { password: string }>();
  const icloudPerson = (userId: string) => {
    let p = applePeople.get(userId);
    if (!p) {
      p = { userId, id: String(10_000_000 + Math.floor(Math.random() * 9e7)), email: `p${hex(4)}@icloud.example`, calendars: [{ id: hex(8).toUpperCase(), name: 'Home' }], revoked: false, password: `${hex(2)}-${hex(2)}-${hex(2)}-${hex(2)}`.slice(0, 19) };
      applePeople.set(userId, p);
    }
    return p;
  };
  const icloud = calendarStore('icloud', applePeople, icloudPerson);
  const icloudData = new Map<string, string>();
  const ctags = new Map<string, number>();
  const ICLOUD_PARTITION = 'p07-caldav.icloud.com';
  const calendarPath = (p: Person, calendarId: string) => `/${p.id}/calendars/${calendarId}/`;
  const bump = (p: Person, calendarId: string) => ctags.set(`${p.id}/${calendarId}`, (ctags.get(`${p.id}/${calendarId}`) ?? 0) + 1);
  const icalUtc = (iso: string) => new Date(Date.parse(iso)).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const fromIcal = (v: string) => {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v.trim());
    return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))).toISOString() : '';
  };
  const multistatus = (responses: string) => ({ status: 207, body: `<?xml version="1.0" encoding="UTF-8"?>\n<multistatus xmlns="DAV:">${responses}</multistatus>`, headers: { 'content-type': 'text/xml; charset=UTF-8' } });
  const ok = (props: string) => `<propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat>`;
  const icloudAuth = (request: Request): (Person & { password: string }) | null => {
    const raw = /^Basic\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!raw) return null;
    const [appleId, password] = Buffer.from(raw, 'base64').toString('utf8').split(':');
    const p = [...applePeople.values()].find((x) => x.email === appleId && x.password === password);
    return p && !p.revoked ? p : null;
  };
  const icloudEvent = (e: ApiEvent) => {
    const at = icloudData.get(e.id);
    const ours = at === undefined ? [] : [`X-BOOKING-REF:${e.ourId ?? ''}`, `X-BOOKING-AT:${at}`];
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//iCloud Calendar//EN', 'BEGIN:VEVENT', `UID:${e.id}`, `DTSTART:${icalUtc(e.start)}`, `DTEND:${icalUtc(e.end)}`, `SUMMARY:${e.title.replace(/[,;]/g, (c) => `\\${c}`)}`, `TRANSP:${e.busy ? 'OPAQUE' : 'TRANSPARENT'}`, ...ours, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  };
  const escapeXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  async function caldav(request: Request): Promise<HttpAnswer> {
    const url = new URL(request.url);
    const p = icloudAuth(request);
    if (!p) return { status: 401, body: 'Unauthorized', headers: { 'www-authenticate': 'Basic realm="iCloud"' } };
    const path = url.pathname;
    const body = await request.text();
    if (request.method === 'PROPFIND' && path === '/' && url.host === 'caldav.icloud.com') {
      return multistatus(`<response><href>/</href>${ok(`<current-user-principal><href>/${p.id}/principal/</href></current-user-principal>`)}</response>`);
    }
    if (request.method === 'PROPFIND' && path === `/${p.id}/principal/`) {
      return multistatus(`<response><href>${path}</href>${ok(`<calendar-home-set xmlns="urn:ietf:params:xml:ns:caldav"><href xmlns="DAV:">https://${ICLOUD_PARTITION}:443/${p.id}/calendars/</href></calendar-home-set>`)}</response>`);
    }
    if (url.host !== ICLOUD_PARTITION) return { status: 404, body: '' };
    if (request.method === 'PROPFIND' && path === `/${p.id}/calendars/`) {
      const cals = p.calendars
        .map(
          (c) =>
            `<response><href>${calendarPath(p, c.id)}</href>${ok(`<resourcetype><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><displayname>${escapeXml(c.name)}</displayname><getctag xmlns="http://calendarserver.org/ns/">FT=-@RU=${c.id}@S=${ctags.get(`${p.id}/${c.id}`) ?? 0}</getctag><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="VEVENT"/></supported-calendar-component-set>`)}</response>`,
        )
        .join('');
      const inbox = `<response><href>/${p.id}/calendars/inbox/</href>${ok('<resourcetype><collection/><schedule-inbox xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><displayname>Inbox</displayname>')}</response>`;
      return multistatus(`<response><href>/${p.id}/calendars/</href>${ok('<resourcetype><collection/></resourcetype>')}</response>${cals}${inbox}`);
    }
    const m = new RegExp(`^/${p.id}/calendars/([^/]+)/(?:([^/]+)\\.ics)?$`).exec(path);
    const calendar = m ? p.calendars.find((c) => c.id === m[1]) : undefined;
    if (!m || !calendar) return { status: 404, body: '' };
    const mine = icloud.events.filter((e) => icloud.owner.get(e.id) === p.userId && e.calendarId === calendar.id);
    if (request.method === 'REPORT' && m[2] === undefined) {
      const range = /<[a-z:]*time-range[^>]*start="(\w+)"[^>]*end="(\w+)"/i.exec(body);
      const from = Date.parse(fromIcal(range?.[1] ?? ''));
      const to = Date.parse(fromIcal(range?.[2] ?? ''));
      const found = mine.filter((e) => overlaps(e, from, to));
      return multistatus(found.map((e) => `<response><href>${calendarPath(p, calendar.id)}${e.id}.ics</href>${ok(`<calendar-data xmlns="urn:ietf:params:xml:ns:caldav">${escapeXml(icloudEvent(e))}</calendar-data>`)}</response>`).join(''));
    }
    const name = m[2] ?? '';
    const event = mine.find((e) => e.id === name);
    if (request.method === 'PUT' && m[2] !== undefined) {
      const lines = body.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
      const prop = (key: string) => lines.find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1) ?? '';
      const fields = { title: prop('SUMMARY').replace(/\\([,;\\])/g, '$1'), start: fromIcal(prop('DTSTART')), end: fromIcal(prop('DTEND')) };
      const ours = prop('X-BOOKING-REF') || null;
      if (event) Object.assign(event, fields);
      else icloud.add(p.userId, calendar.id, { id: name, ...fields, busy: prop('TRANSP') !== 'TRANSPARENT', ourId: ours });
      if (ours !== null) icloudData.set(name, prop('X-BOOKING-AT'));
      bump(p, calendar.id);
      icloud.writes.push({ eventId: `https://${ICLOUD_PARTITION}${calendarPath(p, calendar.id)}${name}.ics`, ourId: ours, at: new Date(now()).toISOString() });
      return { status: event ? 204 : 201, body: '', headers: { etag: `"${hex(6)}"` } };
    }
    if (request.method === 'DELETE' && m[2] !== undefined) {
      if (!event) return { status: 404, body: '' };
      icloud.events.splice(icloud.events.indexOf(event), 1);
      bump(p, calendar.id);
      return { status: 204 };
    }
    return { status: 405, body: '' };
  }
  network.serve('caldav.icloud.com', caldav);
  network.serve(ICLOUD_PARTITION, caldav);

  async function icloudApprove(url: string, userId: string): Promise<{ code: string; state: string }> {
    const page = await post(new Request(url, { method: 'GET' }));
    if (page.status !== 200) throw new Error(`the iCloud page answered ${page.status}`);
    const state = new URL(url).searchParams.get('state') ?? '';
    const p = icloudPerson(userId);
    if (p.revoked) {
      p.password = `${hex(2)}-${hex(2)}-${hex(2)}-${hex(2)}`;
      p.revoked = false;
    }
    const sent = await post(new Request(url.split('?')[0] ?? url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ state, appleId: p.email, password: p.password }).toString() }));
    const location = sent.headers.get('location');
    if (sent.status !== 303 || location === null) throw new Error(`the iCloud page did not connect: ${sent.status} ${(await sent.text()).slice(0, 300)}`);
    const back = new URL(location);
    return { code: back.searchParams.get('code') ?? '', state: back.searchParams.get('state') ?? '' };
  }

  const zoomPeople = new Map<string, Person>();
  const zoomPerson = (userId: string) => {
    let p = zoomPeople.get(userId);
    if (!p) {
      p = { userId, id: hex(11), email: `p${hex(4)}@zoom.example`, calendars: [], revoked: false };
      zoomPeople.set(userId, p);
    }
    return p;
  };
  const zoomAuth = oauth({ clientId: apps.zoom.clientId, clientSecret: apps.zoom.clientSecret, rotate: true, oneUse: true, now, person: zoomPerson });
  const zoomMeetings: ApiVideoFake['meetings'] = [];
  const zoomHeld: { id: number; userId: string; topic: string; agenda: string; start_time: string; duration: number; join_url: string }[] = [];

  network.serve('zoom.us', async (request) => {
    if (new URL(request.url).pathname !== '/oauth/token' || request.method !== 'POST') return json(404, { error: 'not_found' });
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    const [id, secret] = basic ? Buffer.from(basic, 'base64').toString('utf8').split(':') : [];
    const form = await formOf(request);
    const answered = zoomAuth.token(form, { id: id ?? null, secret: secret ?? null });
    if ('answer' in answered) return answered.error === 'invalid_client' ? answered.answer : json(400, { reason: 'Invalid Token!', error: 'invalid_request' });
    const out = answered.granted;
    return json(200, { access_token: out.access, token_type: 'bearer', refresh_token: out.refresh, expires_in: 3599, scope: 'meeting:write:meeting meeting:read:list_meetings meeting:update:meeting meeting:delete:meeting user:read:user', api_url: 'https://api.zoom.us' });
  });

  network.serve('api.zoom.us', async (request) => {
    const url = new URL(request.url);
    const who = zoomAuth.who(request);
    if (!who) return json(401, { code: 124, message: 'Invalid access token.' });
    const p = zoomPerson(who.userId);
    if (url.pathname === '/v2/users/me' && request.method === 'GET') return json(200, { id: p.id, email: p.email, type: 1, account_id: hex(11), status: 'active' });
    if (url.pathname === '/v2/users/me/meetings' && request.method === 'POST') {
      const body = (await request.json()) as { topic?: string; start_time: string; duration: number; agenda?: string; type: number };
      const meetingId = 80_000_000_000 + Math.floor(Math.random() * 9_999_999_999);
      const join = `https://us05web.zoom.us/j/${meetingId}?pwd=${hex(16)}`;
      zoomHeld.push({ id: meetingId, userId: p.userId, topic: body.topic ?? '', agenda: body.agenda ?? '', start_time: body.start_time, duration: body.duration, join_url: join });
      zoomMeetings.push({ id: String(meetingId), userId: p.userId, url: join, bookingId: /Booking reference: (\S+)/.exec(body.agenda ?? '')?.[1] ?? null, start: body.start_time, end: new Date(Date.parse(body.start_time) + body.duration * 60_000).toISOString(), ended: false });
      return {
        status: 201,
        body: `{"uuid":"${b64url(hex(8))}==","id":${meetingId},"host_id":"${p.id}","host_email":"${p.email}","topic":${JSON.stringify(body.topic ?? '')},"type":2,"status":"waiting","start_time":${JSON.stringify(body.start_time)},"duration":${body.duration},"timezone":"UTC","agenda":${JSON.stringify(body.agenda ?? '')},"created_at":"${new Date(now()).toISOString()}","start_url":"https://us05web.zoom.us/s/${meetingId}?zak=x","join_url":${JSON.stringify(join)},"settings":{"join_before_host":false,"waiting_room":true}}`,
        headers: { 'content-type': 'application/json' },
      };
    }
    if (url.pathname === '/v2/users/me/meetings' && request.method === 'GET') {
      const mine = zoomHeld.filter((m) => m.userId === p.userId && Date.parse(m.start_time) + m.duration * 60_000 > now());
      return json(200, { page_size: 300, total_records: mine.length, next_page_token: '', meetings: mine.map((m) => ({ uuid: hex(8), id: m.id, host_id: p.id, topic: m.topic, type: 2, start_time: m.start_time, duration: m.duration, timezone: 'UTC', agenda: m.agenda, created_at: m.start_time, join_url: m.join_url })) });
    }
    const meetingId = /^\/v2\/meetings\/(\d+)$/.exec(url.pathname)?.[1];
    if (meetingId !== undefined && (request.method === 'PATCH' || request.method === 'DELETE')) {
      const held = zoomHeld.find((m) => String(m.id) === meetingId && m.userId === p.userId);
      const made = zoomMeetings.find((m) => m.id === meetingId && m.userId === p.userId);
      if (!held || !made) return json(404, { code: 3001, message: `Meeting does not exist: ${meetingId}.` });
      if (request.method === 'DELETE') {
        zoomHeld.splice(zoomHeld.indexOf(held), 1);
        made.ended = true;
        return { status: 204 };
      }
      const body = (await request.json()) as { topic?: string; start_time?: string; duration?: number };
      if (body.topic !== undefined) held.topic = body.topic;
      if (body.start_time !== undefined) held.start_time = body.start_time;
      if (body.duration !== undefined) held.duration = body.duration;
      made.start = held.start_time;
      made.end = new Date(Date.parse(held.start_time) + held.duration * 60_000).toISOString();
      return { status: 204 };
    }
    return json(404, { code: 404, message: 'Not found.' });
  });

  const zoomApprove = (url: string, userId: string) => {
    const a = approvalOf(url);
    if (a.u.host !== 'zoom.us') throw new Error(`not Zoom's approval screen: ${a.u.host}`);
    zoomPerson(userId).revoked = false;
    return Promise.resolve({ code: zoomAuth.code(userId, a), state: a.state });
  };

  function calendarFake(store: ReturnType<typeof calendarStore>, options: { approve: ApiCalendarFake['approve']; code: (userId: string) => string; idOf: () => string; notify: (userId: string, event: ApiEvent, gone?: boolean) => Promise<void>; revoke: (p: Person) => void; channels: () => ApiCalendarFake['channels'] }): ApiCalendarFake {
    return {
      name: store.name,
      approve: options.approve,
      signIn(userId, calendars) {
        const p = store.person(userId);
        if (calendars) p.calendars = calendars;
        return { code: options.code(userId) };
      },
      events: store.events,
      writes: store.writes,
      async addEvent(userId, input, opts = {}) {
        const p = store.person(userId);
        const calendarId = input.calendarId ?? p.calendars[0]?.id ?? 'primary';
        const made = store.add(userId, calendarId, { id: options.idOf(), title: input.title, start: input.start, end: input.end, busy: input.busy, ourId: null });
        if (!opts.lose) await options.notify(userId, made);
        return made;
      },
      async moveEvent(eventId, start, end, opts = {}) {
        const found = store.find(eventId);
        if (!found) throw new Error(`the ${store.name} fake has no event ${eventId}`);
        found.start = new Date(Date.parse(start)).toISOString();
        found.end = new Date(Date.parse(end)).toISOString();
        const userId = store.owner.get(eventId);
        if (userId !== undefined && !opts.lose) await options.notify(userId, found);
      },
      async deleteEvent(eventId, opts = {}) {
        const found = store.find(eventId);
        if (!found) throw new Error(`the ${store.name} fake has no event ${eventId}`);
        store.events.splice(store.events.indexOf(found), 1);
        store.deleted.push(found);
        const userId = store.owner.get(eventId);
        if (userId !== undefined && !opts.lose) await options.notify(userId, found, true);
      },
      reconcile,
      revoke(userId) {
        options.revoke(store.person(userId));
        return Promise.resolve();
      },
      get channels() {
        return options.channels();
      },
    };
  }

  const googleFake = calendarFake(google, {
    approve: googleApprove,
    code: (userId) => googleAuth.code(userId, { redirectUri: null, challenge: null, scopes: [] }),
    idOf: () => hex(13),
    notify: (userId, e) => googleNotify(userId, e.calendarId, 'exists'),
    revoke: (p) => {
      p.revoked = true;
      googleAuth.forget(p.userId);
    },
    channels: () => [...googleChannels.values()].map((c) => ({ id: c.id, userId: c.userId, calendarId: c.calendarId, expiresAt: c.expiresAt })),
  });
  const outlookFake = calendarFake(outlook, {
    approve: msApprove,
    code: (userId) => msAuth.code(userId, { redirectUri: null, challenge: null, scopes: [] }),
    idOf: () => `AAMkAD${hex(24)}=`,
    notify: (userId, e, gone) => msNotify(userId, e.id, gone === true ? 'deleted' : 'updated'),
    revoke: (p) => {
      p.revoked = true;
      msAuth.forget(p.userId);
    },
    channels: () => [...msSubscriptions.values()].map((s) => ({ id: s.id, userId: s.userId, calendarId: null, expiresAt: s.expiresAt })),
  });
  const icloudFake = calendarFake(icloud, {
    approve: icloudApprove,
    code: () => `c_${hex()}`,
    idOf: () => randomUUID().toUpperCase(),
    notify: (userId, e) => {
      bump(icloudPerson(userId), e.calendarId);
      return Promise.resolve();
    },
    revoke: (p) => {
      p.revoked = true;
    },
    channels: () => [],
  });

  const videoFake = (name: ApiVideoFake['name'], options: { approve: ApiVideoFake['approve']; code: (userId: string) => string; meetings: ApiVideoFake['meetings']; person: (userId: string) => Person; forget: (userId: string) => void }): ApiVideoFake => ({
    name,
    approve: options.approve,
    signIn: (userId) => ({ code: options.code(userId) }),
    meetings: options.meetings,
    revoke(userId) {
      options.person(userId).revoked = true;
      options.forget(userId);
      return Promise.resolve();
    },
  });

  return {
    network,
    apps,
    google: googleFake,
    outlook: outlookFake,
    icloud: icloudFake,
    googleMeet: videoFake('google-meet', { approve: googleApprove, code: (u) => googleAuth.code(u, { redirectUri: null, challenge: null, scopes: [] }), meetings: googleSpaces, person: (u) => google.person(u), forget: (u) => googleAuth.forget(u) }),
    teams: videoFake('teams', { approve: msApprove, code: (u) => msAuth.code(u, { redirectUri: null, challenge: null, scopes: [] }), meetings: teamsMeetings, person: (u) => outlook.person(u), forget: (u) => msAuth.forget(u) }),
    zoom: {
      ...videoFake('zoom', { approve: zoomApprove, code: (u) => zoomAuth.code(u, { redirectUri: null, challenge: null, scopes: [] }), meetings: zoomMeetings, person: zoomPerson, forget: (u) => zoomAuth.forget(u) }),
      async deauthorize(userId) {
        const p = zoomPerson(userId);
        p.revoked = true;
        zoomAuth.forget(userId);
        const body = JSON.stringify({ event: 'app_deauthorized', event_ts: now(), payload: { account_id: hex(11), user_id: p.id, signature: hex(32), deauthorization_time: new Date(now()).toISOString(), client_id: apps.zoom.clientId } });
        const timestamp = String(Math.floor(now() / 1000));
        const signature = `v0=${createHmac('sha256', apps.zoom.webhookSecret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
        const answer = await post(new Request('https://hooks.mados.test/calendars/zoom/events', { method: 'POST', headers: { 'content-type': 'application/json', 'x-zm-request-timestamp': timestamp, 'x-zm-signature': signature }, body }));
        return answer.status;
      },
    },
    bindReceiver(receive) {
      receiver = receive;
    },
    graphFault(fault) {
      graphFault = fault;
    },
    googleFault(fault) {
      googleFault = fault;
    },
    bindReconcile(fn) {
      reconciler = fn;
    },
    bindClock(fn) {
      clock = fn;
    },
  };
}
