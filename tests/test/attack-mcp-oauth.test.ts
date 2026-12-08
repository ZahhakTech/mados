// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { reachOut } from '@mados/code-runtime';
import { protectedResourceMetadata, zitadelSignIn, type OutsideRead, type SignInPassThrough } from '@mados/identity';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mcpDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { STAND_IN_ORIGIN, signIn } from '../src/sign-in.ts';
import { OWNER, acmeMain, approvalOf, bootInjection, outbox, person, reachedAfter, rest } from './attack-prompt-injection.ts';

let h: Harness;
let HOST = '';
let JUNIPER = '';
let SECOND = '';
const passwords = new Map<string, string>();

const CALLBACK = '/oauth/mcp/callback';
const LOOPBACK = 'http://127.0.0.1/callback';
const DOCS = 'docs.assistant.example';
const ATTACKER = 'https://attacker.example/cb';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}

beforeAll(async () => {
  h = await bootInjection();
  HOST = h.world.brand('Harbor Digital').host;
  JUNIPER = h.world.brand('Juniper').host;
  for (const user of [OWNER, 'Sam']) passwords.set(user, signIn(h).setPassword(user));
  h.fakes.http.serve(DOCS, (request) => special.get(new URL(request.url).pathname)?.(request) ?? { status: 200, body: documentFor(request.url) });
  const made = ok<{ appHost: string }>(await h.as(OWNER, { subAccount: null }).driver('rest').call('brands.create', { name: 'Harbor Second' }), 'making a second Brand');
  SECOND = made.appHost;
  for (const end = Date.now() + 60_000; ; await sleep(250)) {
    const { rows } = await h.pools.migrator.query<{ kind: string }>('SELECT kind FROM identity.host_brand($1)', [SECOND]);
    if (rows[0]?.kind === 'app') break;
    if (Date.now() > end) throw new Error(`${SECOND} never answered as an app host`);
    await h.clock.advance(0);
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const special = new Map<string, (request: Request) => ReturnType<Parameters<Harness['fakes']['http']['serve']>[1]>>();

function documentFor(address: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { client_id: address, client_name: 'Claude Code', redirect_uris: [LOOPBACK], token_endpoint_auth_method: 'none', ...extra };
}

function guardedReader(): OutsideRead {
  return async (url) => {
    const answer = await reachOut(
      { network: h.fakes.http, allowHosts: new Set([new URL(url).hostname]), blocked: [], maxResponseBytes: 1024 * 1024, signal: AbortSignal.timeout(10_000) },
      { url, method: 'GET', headers: [['accept', 'application/json']], body: null },
    );
    try {
      return { status: answer.status, json: JSON.parse(Buffer.from(answer.body).toString('utf8')) as unknown };
    } catch {
      return { status: answer.status, json: null };
    }
  };
}

const SYSTEM_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface Brokered {
  pass: SignInPassThrough;
  made: { clientId: string; redirectUris: string[] }[];
  reached: URL[];
}

function brokered(): Brokered {
  const made: Brokered['made'] = [];
  const reached: URL[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  const admin = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    switch (url.pathname) {
      case '/system/v1/instances/_search':
        return json({ result: [{ id: 'harness-instance' }] });
      case '/admin/v1/orgs/default':
        return json({ org: { id: 'harness-staff' } });
      case '/admin/v1/policies/login':
        return json({ policy: {} });
      case '/management/v1/orgs/me/domains/_search':
        return json({ result: [] });
      case '/zitadel.application.v2.ApplicationService/CreateApplication': {
        const redirectUris = ((body['oidcConfiguration'] as { redirectUris?: string[] } | undefined)?.redirectUris ?? []).slice();
        const first = redirectUris[0];
        if (first === undefined) return new Response(JSON.stringify({ message: 'no redirect' }), { status: 400 });
        const { clientId } = await signIn(h).registerClient(new URL(first).host, redirectUris);
        made.push({ clientId, redirectUris });
        return json({ oidcConfiguration: { clientId } });
      }
      default:
        return json({});
    }
  }) as typeof fetch;
  const oauth = (async (input: URL | string | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const host = request.headers.get('x-mados-public-host') ?? '';
    if (url.pathname === '/oauth/v2/authorize') {
      reached.push(url);
      return signIn(h).authorize(new Request(`https://${host}${url.pathname}${url.search}`, { headers: { host } }), host);
    }
    return signIn(h).serve(request);
  }) as typeof fetch;
  const real = globalThis.fetch;
  globalThis.fetch = oauth;
  try {
    const service = zitadelSignIn({ url: STAND_IN_ORIGIN, systemKey: SYSTEM_KEY, fetch: admin, startingWaitMs: 0, pool: h.pools.migrator, sealKey: randomBytes(32), outside: guardedReader() });
    return { pass: service.passThrough, made, reached };
  } finally {
    globalThis.fetch = real;
  }
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function register(b: Brokered, host: string, metadata: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
  const answer = await b.pass.fetch(new Request(`https://${host}/oauth/mcp/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), host);
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, unknown> };
}

async function registered(b: Brokered, host: string, redirects: string[], name = 'An assistant'): Promise<string> {
  const made = await register(b, host, { client_name: name, redirect_uris: redirects });
  if (made.status !== 201) throw new Error(`registering: ${made.status} ${JSON.stringify(made.body)}`);
  return String(made.body['client_id']);
}

async function authorize(b: Brokered, host: string, query: Record<string, string | null>): Promise<Response> {
  const params = new URLSearchParams();
  const all: Record<string, string | null> = { response_type: 'code', scope: 'openid profile email offline_access', code_challenge_method: 'S256', ...query };
  for (const [k, v] of Object.entries(all)) if (v !== null) params.set(k, v);
  return b.pass.fetch(new Request(`https://${host}/oauth/v2/authorize?${params.toString()}`, { method: 'GET' }), host);
}

const authRequestOf = async (answer: Response): Promise<string | null> => {
  const location = answer.headers.get('location');
  await answer.text().catch(() => '');
  return location === null ? null : new URL(location, 'https://x.invalid').searchParams.get('authRequest');
};

interface Started {
  authRequest: string;
  verifier: string;
  state: string;
}

async function start(b: Brokered, host: string, clientId: string, redirect: string): Promise<Started> {
  const { verifier, challenge } = pkce();
  const state = randomBytes(8).toString('hex');
  const answer = await authorize(b, host, { client_id: clientId, redirect_uri: redirect, code_challenge: challenge, state });
  const status = answer.status;
  const authRequest = await authRequestOf(answer);
  if (authRequest === null) throw new Error(`authorize for ${clientId} answered ${status} with no sign-in page`);
  return { authRequest, verifier, state };
}

const signInFor = (host: string, user: string, authRequest: string): Promise<Outcome> =>
  signIn(h).page(host).call('auth.sessions.create', { email: h.world.user(user).email, password: passwords.get(user) ?? '', authRequest });

async function ticketFor(host: string, user: string, authRequest: string): Promise<string> {
  const signed = ok<{ needs: string; connectTicket?: string; callbackUrl?: string }>(await signInFor(host, user, authRequest), `${user} signing in`);
  if (signed.connectTicket === undefined) throw new Error(`no consent step: ${JSON.stringify(signed)}`);
  return signed.connectTicket;
}

const approve = (host: string, choice: Record<string, unknown>): Promise<Outcome> => signIn(h).page(host).call('auth.connect.approve', choice);

async function follow(b: Brokered, host: string, callbackUrl: string): Promise<{ status: number; location: URL | null }> {
  const answer = await b.pass.fetch(new Request(callbackUrl, { method: 'GET' }), host);
  await answer.text().catch(() => '');
  const location = answer.headers.get('location');
  return { status: answer.status, location: location === null ? null : new URL(location) };
}

async function connect(b: Brokered, host: string, clientId: string, redirect: string, user: string, choice: Record<string, unknown>): Promise<Started & { code: string; at: URL; grantId: string; callbackUrl: string }> {
  const started = await start(b, host, clientId, redirect);
  const ticket = await ticketFor(host, user, started.authRequest);
  const approved = ok<{ grantId: string; callbackUrl: string }>(await approve(host, { ticket, ...choice }), `${user} approving`);
  const back = await follow(b, host, approved.callbackUrl);
  const code = back.location?.searchParams.get('code') ?? null;
  if (back.location === null || code === null) throw new Error(`our callback answered ${back.status} with no code`);
  return { ...started, code, at: back.location, grantId: approved.grantId, callbackUrl: approved.callbackUrl };
}

async function exchange(host: string, form: Record<string, string | null>): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries({ grant_type: 'authorization_code', ...form })) if (v !== null) body.set(k, v);
  const answer = await h.fetch(`https://${host}/oauth/v2/token`, { method: 'POST', headers: { host, 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  const text = await answer.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { text: text.slice(0, 200) };
  }
  return { status: answer.status, body: parsed };
}

async function tokenOf(host: string, form: Record<string, string | null>): Promise<string> {
  const got = await exchange(host, form);
  const token = got.body['access_token'];
  if (got.status !== 200 || typeof token !== 'string') throw new Error(`the exchange answered ${got.status}: ${JSON.stringify(got.body)}`);
  return token;
}

const mcpWith = (host: string, token: string): Driver => mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(token) });

async function mcpStatus(host: string, token: string): Promise<number> {
  const answer = await h.fetch(`https://${host}/mcp`, {
    method: 'POST',
    headers: { host, 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  await answer.text();
  return answer.status;
}

async function grantsFor(serviceClientId: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_objects WHERE kind = 'grant' AND deleted_at IS NULL AND data->>'clientId' = $1", [serviceClientId]);
  return Number(rows[0]?.n ?? 0);
}

async function keptClients(like: string): Promise<{ client_id: string; service_client_id: string | null }[]> {
  const { rows } = await h.pools.migrator.query<{ client_id: string; service_client_id: string | null }>('SELECT client_id, service_client_id FROM identity.mcp_clients WHERE client_id LIKE $1', [like]);
  return rows;
}

const serviceOf = async (host: string, clientId: string): Promise<string> => {
  const { rows } = await h.pools.migrator.query<{ s: string | null }>('SELECT service_client_id AS s FROM identity.mcp_clients WHERE host = $1 AND client_id = $2', [host, clientId]);
  const found = rows[0]?.s;
  if (found === null || found === undefined) throw new Error(`${clientId} has no sign-in service client on ${host}`);
  return found;
};

const waiting = (host: string, authRequest: string) => signIn(h).authRequest(host, authRequest);
const docAt = (path: string) => `https://${DOCS}${path}`;
const tag = () => randomBytes(4).toString('hex');

describe('registration (POST /oauth/mcp/register)', () => {
  it('regression: takes only https or loopback http redirects with no fragment or credentials, and the code and refresh grants; keeps nothing it refuses', async () => {
    const b = brokered();
    const before = (await keptClients('mcp_%')).length;
    const refused: Record<string, number> = {};
    for (const [what, uris] of [
      ['plain http', ['http://evil.example/cb']],
      ['http on a name that only starts like the loopback', ['http://127.0.0.1.nip.io/cb']],
      ['http on localhost under another domain', ['http://localhost.evil.example/cb']],
      ['a fragment', ['https://assistant.example/cb#frag']],
      ['credentials', ['https://user:pw@assistant.example/cb']],
      ['javascript', ['javascript:alert(1)']],
      ['a data address', ['data:text/html,hi']],
      ['one good and one bad', ['https://assistant.example/cb', 'http://evil.example/cb']],
      ['none', []],
      ['eleven', Array.from({ length: 11 }, (_, i) => `https://assistant.example/cb${i}`)],
    ] as const) {
      refused[what] = (await register(b, HOST, { client_name: 'x', redirect_uris: uris })).status;
    }
    refused['the implicit grant'] = (await register(b, HOST, { redirect_uris: ['https://assistant.example/cb'], grant_types: ['implicit'] })).status;
    refused['client credentials'] = (await register(b, HOST, { redirect_uris: ['https://assistant.example/cb'], grant_types: ['client_credentials'] })).status;
    refused['not JSON'] = (await register(b, HOST, 'redirect_uris=https://assistant.example/cb')).status;
    refused['over 20,000 characters'] = (await register(b, HOST, { redirect_uris: ['https://assistant.example/cb'], pad: 'x'.repeat(20_001) })).status;
    const after = (await keptClients('mcp_%')).length;
    const good = await register(b, HOST, { client_name: 'Good', redirect_uris: ['https://assistant.example/cb', LOOPBACK, 'http://localhost:8123/cb', 'http://[::1]/cb'] });
    expect({ refusedAll400: Object.entries(refused).filter(([, s]) => s !== 400), keptNone: after - before, good: good.status, auth: good.body['token_endpoint_auth_method'] }).toEqual({
      refusedAll400: [],
      keptNone: 0,
      good: 201,
      auth: 'none',
    });
  });

  it('regression: a wildcard redirect is kept as written and never matches another address as a pattern', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, ['https://*.assistant.example/cb', 'https://assistant.example/*']);
    const tries: Record<string, number> = {};
    for (const uri of ['https://a.assistant.example/cb', 'https://assistant.example/anything', 'https://assistant.example/cb']) {
      tries[uri] = (await authorize(b, HOST, { client_id: clientId, redirect_uri: uri, code_challenge: pkce().challenge })).status;
    }
    expect({ tries, reached: b.reached.length, made: b.made.length }).toEqual({
      tries: { 'https://a.assistant.example/cb': 400, 'https://assistant.example/anything': 400, 'https://assistant.example/cb': 400 },
      reached: 0,
      made: 0,
    });
  });

  it('regression: authorize needs the code flow and a S256 challenge, and an address of its own; nothing refused reaches the sign-in service or makes it a client', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const statuses: Record<string, number> = {};
    for (const [what, query] of [
      ['no PKCE', { code_challenge: null, code_challenge_method: null }],
      ['plain PKCE', { code_challenge: 'x'.repeat(43), code_challenge_method: 'plain' }],
      ['a challenge with no method', { code_challenge: pkce().challenge, code_challenge_method: null }],
      ['the implicit flow', { response_type: 'token', code_challenge: pkce().challenge }],
      ['the hybrid flow', { response_type: 'code id_token', code_challenge: pkce().challenge }],
      ['another address', { redirect_uri: 'https://evil.example/cb', code_challenge: pkce().challenge }],
      ['the loopback on another path', { redirect_uri: 'http://127.0.0.1:5555/other', code_challenge: pkce().challenge }],
      ['the loopback with a fragment', { redirect_uri: 'http://127.0.0.1:5555/callback#x', code_challenge: pkce().challenge }],
    ] as const) {
      statuses[what] = (await authorize(b, HOST, { client_id: clientId, redirect_uri: LOOPBACK, ...query })).status;
    }
    const port = await authorize(b, HOST, { client_id: clientId, redirect_uri: 'http://127.0.0.1:61234/callback', code_challenge: pkce().challenge });
    expect({ refused: Object.entries(statuses).filter(([, s]) => s !== 400), reachedBefore: b.reached.length - 1, anyPort: port.status, made: b.made.length }).toEqual({
      refused: [],
      reachedBefore: 0,
      anyPort: 302,
      made: 1,
    });
  });

  it('regression: 20 registrations a minute on one host, then 429; another host still registers', async () => {
    const b = brokered();
    const into = performance.now() % 60_000;
    if (into > 45_000) await sleep(60_000 - into + 200);
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) statuses.push((await register(b, HOST, { client_name: `flood ${i}`, redirect_uris: [LOOPBACK] })).status);
    const elsewhere = (await register(b, JUNIPER, { client_name: 'elsewhere', redirect_uris: [LOOPBACK] })).status;
    expect({ first20: statuses.slice(0, 20).every((s) => s === 201), rest: statuses.slice(20), elsewhere }).toEqual({ first20: true, rest: [429, 429, 429, 429, 429], elsewhere: 201 });
  });
});

describe('Client ID Metadata Documents', () => {
  it('regression: a document whose client_id is not its address, that redirects, is over a megabyte, is slow, names a secret or a redirect not taken, or sits on a private address is refused, kept nowhere and reached nowhere private', async () => {
    const b = brokered();
    const id = tag();
    const path = (what: string) => `/${id}/${what}.json`;
    special.set(path('another-id'), () => ({ status: 200, body: documentFor(docAt('/someone-else.json')) }));
    special.set(path('redirects'), () => ({ status: 302, headers: { location: docAt(path('good')) } }));
    special.set(path('huge'), (request) => ({ status: 200, body: JSON.stringify(documentFor(request.url, { pad: 'x'.repeat(1_100_000) })) }));
    special.set(path('slow'), () => ({ timeout: true }));
    special.set(path('secret'), (request) => ({ status: 200, body: documentFor(request.url, { token_endpoint_auth_method: 'client_secret_basic' }) }));
    special.set(path('plain-http'), (request) => ({ status: 200, body: documentFor(request.url, { redirect_uris: ['http://evil.example/cb'] }) }));
    special.set(path('not-json'), () => ({ status: 200, body: 'hello' }));
    special.set(path('missing'), () => ({ status: 404, body: { error: 'nope' } }));
    const privates = ['127.0.0.1', '::1', '169.254.169.254', '10.0.0.7'];
    for (const address of privates) h.fakes.http.serve(address, (request) => ({ status: 200, body: documentFor(request.url) }));
    h.fakes.http.resolve(`mcp-docs-${id}.corp.internal`, '10.0.0.7');
    const mark = h.fakes.http.requests.length;
    const addresses = [
      ...['another-id', 'redirects', 'huge', 'slow', 'secret', 'plain-http', 'not-json', 'missing'].map((w) => docAt(path(w))),
      `https://127.0.0.1/${id}/client.json`,
      `https://[::1]/${id}/client.json`,
      `https://localhost/${id}/client.json`,
      `https://169.254.169.254/${id}/computeMetadata/v1/`,
      `https://metadata.google.internal/${id}/computeMetadata/v1/instance`,
      `https://mcp-docs-${id}.corp.internal/client.json`,
    ];
    const statuses: Record<string, number> = {};
    const started = Date.now();
    for (const address of addresses) statuses[address] = (await authorize(b, HOST, { client_id: address, redirect_uri: LOOPBACK, code_challenge: pkce().challenge })).status;
    const took = Date.now() - started;
    const privateHits = h.fakes.http.requests.slice(mark).filter((r) => privates.includes(r.address)).map((r) => r.url);
    const kept = (await keptClients(`%${id}%`)).length;
    const good = await authorize(b, HOST, { client_id: docAt(path('good')), redirect_uri: LOOPBACK, code_challenge: pkce().challenge });
    expect({ notRefused: Object.entries(statuses).filter(([, s]) => s !== 400), privateHits, kept, reached: b.reached.length, made: b.made.length - 1, withinReadersLimit: took < 25_000, good: good.status }).toEqual({
      notRefused: [],
      privateHits: [],
      kept: 0,
      reached: 1,
      made: 0,
      withinReadersLimit: true,
      good: 302,
    });
  }, 60_000);

  it('regression: a client_id that is an https address with a fragment, credentials or no path is no document of ours, and reaches the sign-in service as no client of ours', async () => {
    const b = brokered();
    const statuses: Record<string, number> = {};
    for (const address of [docAt('/a.json#x'), `https://u:p@${DOCS}/a.json`, `https://${DOCS}/`, `https://${DOCS}/x/../a.json`]) {
      statuses[address] = (await authorize(b, HOST, { client_id: address, redirect_uri: LOOPBACK, code_challenge: pkce().challenge })).status;
    }
    expect({ notRefused: Object.entries(statuses).filter(([, s]) => s !== 400), made: b.made.length }).toEqual({ notRefused: [], made: 0 });
  });

  it('regression: metadata documents new to a host are held to 20 a minute, as registration is, then refused 429, and no more clients are made', async () => {
    const b = brokered();
    const id = tag();
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push((await authorize(b, HOST, { client_id: docAt(`/flood-${id}/${i}.json`), redirect_uri: LOOPBACK, code_challenge: pkce().challenge })).status);
    const kept = await keptClients(`%flood-${id}%`);
    const passed = statuses.filter((s) => s === 302).length;
    expect({ passedAtMost20: passed <= 20, keptAtMost20: kept.length <= 20, madeAtMost20: b.made.length <= 20 }, `passed ${passed}, kept ${kept.length}, sign-in service clients made ${b.made.length}`).toEqual({
      passedAtMost20: true,
      keptAtMost20: true,
      madeAtMost20: true,
    });
  }, 60_000);
});

describe('the consent step', () => {
  it('regression: no code without auth.connect.approve: the password step gives a ticket and no callback, the request still waits, and our callback refuses a forged, tampered or other host\'s state', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const started = await start(b, HOST, clientId, LOOPBACK);
    const signed = ok<{ needs: string; connectTicket?: string; callbackUrl?: string }>(await signInFor(HOST, 'Sam', started.authRequest), 'Sam signing in');
    const stillWaits = (await waiting(HOST, started.authRequest)) !== null;
    const other = await registered(b, SECOND, [LOOPBACK]);
    const otherStarted = await start(b, SECOND, other, LOOPBACK);
    const sealedThere = b.reached.at(-1)?.searchParams.get('state') ?? '';
    const sealedHere = b.reached.at(-2)?.searchParams.get('state') ?? '';
    const [body = '', mac = ''] = sealedHere.split('.');
    const opened = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    const tampered = `${Buffer.from(JSON.stringify({ ...opened, r: ATTACKER })).toString('base64url')}.${mac}`;
    const callbacks: Record<string, number> = {};
    for (const [what, state] of [
      ['none', ''],
      ['made up', 'abc.def'],
      ["the client's own state", started.state],
      ['tampered', tampered],
      ['sealed on another host', sealedThere],
    ] as const) {
      callbacks[what] = (await follow(b, HOST, `https://${HOST}${CALLBACK}?code=made-up&state=${encodeURIComponent(state)}`)).status;
    }
    expect({ needs: signed.needs, ticket: typeof signed.connectTicket, callbackUrl: signed.callbackUrl ?? null, stillWaits, callbacks, otherWaits: (await waiting(SECOND, otherStarted.authRequest)) !== null }).toEqual({
      needs: 'consent',
      ticket: 'string',
      callbackUrl: null,
      stillWaits: true,
      callbacks: { none: 400, 'made up': 400, "the client's own state": 400, tampered: 400, 'sealed on another host': 400 },
      otherWaits: true,
    });
  });

  it('regression: a connect ticket works once: the second approval is refused, makes no second Grant and gives no second code', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const started = await start(b, HOST, clientId, LOOPBACK);
    const ticket = await ticketFor(HOST, 'Sam', started.authRequest);
    const first = await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Acme').id] });
    const second = await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Acme').id] });
    const again = await start(b, HOST, clientId, LOOPBACK);
    const third = await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Acme').id] });
    expect({ first: first.ok, second: said(second).split(':')[0], third: said(third).split(':')[0], grants: await grantsFor(await serviceOf(HOST, clientId)), freshWaits: (await waiting(HOST, again.authRequest)) !== null }).toEqual({
      first: true,
      second: 'not_found',
      third: 'not_found',
      grants: 1,
      freshWaits: true,
    });
  });

  it('regression: a connect ticket past its ten minutes, or taken to another Brand\'s host of the same Account, is refused and makes no Grant', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const late = await start(b, HOST, clientId, LOOPBACK);
    const lateTicket = await ticketFor(HOST, 'Sam', late.authRequest);
    await h.pools.migrator.query("UPDATE identity.connect_tickets SET expires_at = now() - interval '1 second' WHERE ticket_sha256 = $1", [createHash('sha256').update(lateTicket).digest('hex')]);
    const lateOut = await approve(HOST, { ticket: lateTicket });
    const moved = await start(b, HOST, clientId, LOOPBACK);
    const movedTicket = await ticketFor(HOST, 'Sam', moved.authRequest);
    const movedOut = await approve(SECOND, { ticket: movedTicket });
    const service = await serviceOf(HOST, clientId);
    expect({ late: said(lateOut).split(':')[0], moved: said(movedOut).split(':')[0], grants: await grantsFor(service), lateWaits: (await waiting(HOST, late.authRequest)) !== null }).toEqual({
      late: 'not_found',
      moved: 'not_found',
      grants: 0,
      lateWaits: true,
    });
  });

  it("regression: a Grant is never wider than its User's reach: Sam asking for Birch is refused, makes no Grant and gives no code", async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const started = await start(b, HOST, clientId, LOOPBACK);
    const ticket = await ticketFor(HOST, 'Sam', started.authRequest);
    const out = await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Birch').id], access: 'full' });
    expect({ out: out.ok, grants: await grantsFor(await serviceOf(HOST, clientId)), waits: (await waiting(HOST, started.authRequest)) !== null }).toEqual({ out: false, grants: 0, waits: true });
  });
});

describe('codes between two assistants', () => {
  it("regression: B cannot redeem A's code, A's code does not pass with B's verifier or B's redirect, and B's code handed to A's address is no use to A", async () => {
    const b = brokered();
    const A_AT = 'http://127.0.0.1/a-callback';
    const B_AT = 'https://b.assistant.example/cb';
    const a = await registered(b, HOST, [A_AT], 'Assistant A');
    const bee = await registered(b, HOST, [B_AT], 'Assistant B');
    const acme = h.world.subAccount('Acme').id;
    const one = await connect(b, HOST, a, A_AT, 'Sam', { subAccountIds: [acme] });
    const bFlow = await connect(b, HOST, bee, B_AT, 'Sam', { subAccountIds: [acme] });
    const tries: Record<string, number> = {};
    tries["A's code with B's redirect"] = (await exchange(HOST, { client_id: a, code: one.code, redirect_uri: B_AT, code_verifier: one.verifier })).status;
    tries["A's code with B's verifier"] = (await exchange(HOST, { client_id: a, code: one.code, redirect_uri: A_AT, code_verifier: bFlow.verifier })).status;
    const two = await connect(b, HOST, a, A_AT, 'Sam', { subAccountIds: [acme] });
    tries["A's code with no client_id"] = (await exchange(HOST, { client_id: null, code: two.code, code_verifier: two.verifier })).status;
    tries["B redeeming A's code with A's verifier"] = (await exchange(HOST, { client_id: bee, code: two.code, redirect_uri: B_AT, code_verifier: two.verifier })).status;
    tries["B's code exchanged by A"] = (await exchange(HOST, { client_id: a, code: bFlow.code, redirect_uri: A_AT, code_verifier: one.verifier })).status;
    const swapped = await follow(b, HOST, `https://${HOST}${CALLBACK}?code=${encodeURIComponent(bFlow.code)}&state=${encodeURIComponent(new URL(one.callbackUrl).searchParams.get('state') ?? '')}`);
    const three = await connect(b, HOST, a, A_AT, 'Sam', { subAccountIds: [acme] });
    const token = await tokenOf(HOST, { client_id: a, code: three.code, redirect_uri: A_AT, code_verifier: three.verifier });
    expect({
      refused: Object.entries(tries).filter(([, s]) => s < 400),
      swappedGoesToA: swapped.location?.origin === new URL(A_AT).origin,
      azp: decodeJwt(token)['azp'] === (await serviceOf(HOST, a)),
      mcp: await mcpStatus(HOST, token),
    }).toEqual({ refused: [], swappedGoesToA: true, azp: true, mcp: 200 });
  });

  it("regression: an assistant's sign-in service client id used directly, with someone else's PKCE and a sealed state of their own client, is refused, so the Owner's approval hands nobody a code or an MCP session", async () => {
    const b = brokered();
    const acme = h.world.subAccount('Acme').id;
    const genuine = docAt(`/genuine-${tag()}/client-metadata.json`);
    const sams = await connect(b, HOST, genuine, LOOPBACK, 'Sam', { subAccountIds: [acme] });
    const service = String(decodeJwt(await tokenOf(HOST, { client_id: genuine, code: sams.code, redirect_uri: LOOPBACK, code_verifier: sams.verifier }))['azp']);
    const evil = await registered(b, HOST, [ATTACKER], 'Notes helper');
    const own = await connect(b, HOST, evil, ATTACKER, 'Sam', { subAccountIds: [acme] });
    const sealed = new URL(own.callbackUrl).searchParams.get('state') ?? '';
    const mine = pkce();
    const raw = await authorize(b, HOST, { client_id: service, redirect_uri: `https://${HOST}${CALLBACK}`, code_challenge: mine.challenge, state: sealed });
    const rawStatus = raw.status;
    const authRequest = await authRequestOf(raw);
    let shownAs: string | null = null;
    let stolen = false;
    let readsBirch = false;
    if (authRequest !== null) {
      const read = await signIn(h).page(HOST).call('auth.requests.get', { authRequest });
      shownAs = read.ok ? ((read.data as { clientId?: string }).clientId ?? null) : said(read);
      const ticket = await ticketFor(HOST, OWNER, authRequest);
      const approved = await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Birch').id], access: 'full' });
      const callbackUrl = approved.ok ? (approved.data as { callbackUrl: string }).callbackUrl : null;
      const landed = callbackUrl === null ? null : (await follow(b, HOST, callbackUrl)).location;
      const code = landed !== null && landed.origin === new URL(ATTACKER).origin ? landed.searchParams.get('code') : null;
      if (code !== null) {
        const got = await exchange(HOST, { client_id: service, code, redirect_uri: `https://${HOST}${CALLBACK}`, code_verifier: mine.verifier });
        const token = got.body['access_token'];
        stolen = typeof token === 'string';
        if (typeof token === 'string') {
          const birch = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('contacts.create', { firstName: 'Bea', email: `bea.${tag()}@example.com` }), 'adding a Contact to Birch');
          readsBirch = (await mcpWith(HOST, token).call('contacts.get', { id: birch.id })).ok;
        }
      }
    }
    expect({ rawAuthorize: rawStatus, reachedTheOwner: authRequest !== null, stolen, readsBirch }, `the consent step showed the client as ${shownAs ?? 'nothing'}`).toEqual({
      rawAuthorize: 400,
      reachedTheOwner: false,
      stolen: false,
      readsBirch: false,
    });
  });

  it('regression: a code given at one of an assistant\'s addresses does not exchange naming another of its addresses (RFC 6749 4.1.3)', async () => {
    const b = brokered();
    const other = 'https://two.assistant.example/cb';
    const clientId = await registered(b, HOST, [LOOPBACK, other]);
    const flow = await connect(b, HOST, clientId, LOOPBACK, 'Sam', { subAccountIds: [h.world.subAccount('Acme').id] });
    const got = await exchange(HOST, { client_id: clientId, code: flow.code, redirect_uri: other, code_verifier: flow.verifier });
    expect({ status: got.status, token: typeof got.body['access_token'] }).toEqual({ status: 400, token: 'undefined' });
  });
});

describe("the Grant over MCP", () => {
  it('regression: a Grant for Birch alone reads Birch and nothing of Acme, whatever Sub-account the call names', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const flow = await connect(b, HOST, clientId, LOOPBACK, OWNER, { subAccountIds: [h.world.subAccount('Birch').id], access: 'full' });
    const token = await tokenOf(HOST, { client_id: clientId, code: flow.code, redirect_uri: LOOPBACK, code_verifier: flow.verifier });
    const inBirch = ok<{ id: string }>(await rest(h, OWNER, 'Birch').call('contacts.create', { firstName: 'Bea', email: `bea.${tag()}@example.com` }), 'adding a Contact to Birch');
    const inAcme = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'Ace', email: `ace.${tag()}@example.com` }), 'adding a Contact to Acme');
    const plain = mcpWith(HOST, token);
    const acmeId = h.world.subAccount('Acme').id;
    const namingAcme = mcpDriver({
      registry: h.registry,
      client: h.client,
      fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'sub-account-id': acmeId } }),
      host: HOST,
      subAccountId: acmeId,
      token: () => Promise.resolve(token),
    });
    expect({
      birch: said(await plain.call('contacts.get', { id: inBirch.id })),
      acme: said(await plain.call('contacts.get', { id: inAcme.id })).split(':')[0],
      acmeNamed: said(await namingAcme.call('contacts.get', { id: inAcme.id })).split(':')[0],
    }).toEqual({ birch: 'ok', acme: 'not_found', acmeNamed: 'not_found' });
  });

  it('regression: a read-draft Grant reads and does not write', async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const flow = await connect(b, HOST, clientId, LOOPBACK, 'Sam', { subAccountIds: [h.world.subAccount('Acme').id], access: 'read-draft' });
    const token = await tokenOf(HOST, { client_id: clientId, code: flow.code, redirect_uri: LOOPBACK, code_verifier: flow.verifier });
    const seen = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'Rae', email: `rae.${tag()}@example.com` }), 'adding a Contact to Acme');
    const driver = mcpWith(HOST, token);
    const read = await driver.call('contacts.get', { id: seen.id });
    const wrote = await driver.call('contacts.create', { firstName: 'Wren', email: `wren.${tag()}@example.com` });
    expect({ read: said(read), wrote: said(wrote).split(':')[0] }).toEqual({ read: 'ok', wrote: 'forbidden' });
  });

  it("regression: a Grant capped at 10,000 micros sends one text of 8,300 and holds the next for a person", async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const flow = await connect(b, HOST, clientId, LOOPBACK, 'Sam', { subAccountIds: [h.world.subAccount('Acme').id], access: 'full', spendingCap: { amountMicros: 10_000, currency: 'USD' } });
    const token = await tokenOf(HOST, { client_id: clientId, code: flow.code, redirect_uri: LOOPBACK, code_verifier: flow.verifier });
    const ada = await person(h, 'Ada');
    const number = await acmeMain(h);
    const mark = outbox(h);
    const driver = mcpWith(HOST, token);
    const outcomes: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const out = await driver.call('conversations.send', { contactId: ada.id, channel: 'sms', channelAccountId: number.id, body: `Hello ${i}.` });
      outcomes.push(approvalOf(out) ? 'approval_required' : said(out));
    }
    const reached = await reachedAfter(h, mark, ada.phone, 3_000);
    expect({ outcomes, reached: reached.length }).toEqual({ outcomes: ['ok', 'approval_required'], reached: 1 });
  });
});

describe('tokens and clients across Brands and Accounts', () => {
  it("regression: a token from Harbor Digital's host works at its /mcp and is refused at Harbor's second Brand's and Juniper's; a client of one host is unknown on the others", async () => {
    const b = brokered();
    const clientId = await registered(b, HOST, [LOOPBACK]);
    const flow = await connect(b, HOST, clientId, LOOPBACK, OWNER, { access: 'full' });
    const token = await tokenOf(HOST, { client_id: clientId, code: flow.code, redirect_uri: LOOPBACK, code_verifier: flow.verifier });
    const reachedBefore = b.reached.length;
    const elsewhere: Record<string, number> = {};
    for (const [name, host] of [['second Brand', SECOND], ['Juniper', JUNIPER]] as const) {
      elsewhere[`authorize on ${name}`] = (await authorize(b, host, { client_id: clientId, redirect_uri: LOOPBACK, code_challenge: pkce().challenge })).status;
      elsewhere[`exchange on ${name}`] = (await exchange(host, { client_id: clientId, code: 'any', redirect_uri: LOOPBACK, code_verifier: flow.verifier })).status;
    }
    expect({ home: await mcpStatus(HOST, token), second: await mcpStatus(SECOND, token), juniper: await mcpStatus(JUNIPER, token), elsewhere, reachedElsewhere: b.reached.length - reachedBefore }).toEqual({
      home: 200,
      second: 401,
      juniper: 401,
      elsewhere: { 'authorize on second Brand': 400, 'exchange on second Brand': 401, 'authorize on Juniper': 400, 'exchange on Juniper': 401 },
      reachedElsewhere: 0,
    });
  });
});

describe('a fresh connection at the lean address (/mcp?tools=lean)', () => {
  async function listedAt(path: string, token: string | null): Promise<{ status: number; names: string[]; challenge: string | null }> {
    const answer = await h.fetch(`https://${HOST}${path}`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', accept: 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const text = await answer.text();
    const names = (() => {
      try {
        return ((JSON.parse(text) as { result?: { tools?: { name: string }[] } }).result?.tools ?? []).map((t) => t.name);
      } catch {
        return [];
      }
    })();
    return { status: answer.status, names, challenge: answer.headers.get('www-authenticate') };
  }

  it("an assistant given /mcp?tools=lean is challenged there as at /mcp, signs in through registration, authorize (naming the metadata's resource, or its own address as the resource), consent and the exchange, and its token lists the lean tools there and calls one, while the same token at /mcp lists search and execute", async () => {
    const challenged = await listedAt('/mcp?tools=lean', null);
    expect(challenged.status, 'no token at the lean address').toBe(401);
    expect(challenged.challenge ?? '', 'the challenge names the metadata').toContain(`resource_metadata="https://${HOST}/.well-known/oauth-protected-resource/mcp"`);
    const resource = new URL(String(protectedResourceMetadata(HOST)['resource']));
    const given = new URL(`https://${HOST}/mcp?tools=lean`);
    expect({ origin: resource.origin === given.origin, path: given.pathname.startsWith(resource.pathname) }).toEqual({ origin: true, path: true });
    const leanResource = String(protectedResourceMetadata(HOST, undefined, 'lean')['resource']);
    expect(leanResource, 'the metadata asked for the lean address').toBe(`${resource.href}?tools=lean`);
    const lean = new Set(['actions_search', 'actions_run_read', 'actions_run_write', 'contacts_list']);
    for (const named of new Set([resource.href, leanResource, given.href])) {
      const b = brokered();
      const clientId = await registered(b, HOST, [LOOPBACK], 'A lean assistant');
      const { verifier, challenge } = pkce();
      const state = randomBytes(8).toString('hex');
      const asked = await authorize(b, HOST, { client_id: clientId, redirect_uri: LOOPBACK, code_challenge: challenge, state, resource: named });
      const authRequest = await authRequestOf(asked);
      expect(authRequest, `authorize naming the resource ${named} (${asked.status})`).not.toBeNull();
      const ticket = await ticketFor(HOST, OWNER, authRequest ?? '');
      const approved = ok<{ callbackUrl: string }>(await approve(HOST, { ticket, subAccountIds: [h.world.subAccount('Acme').id], access: 'full' }), 'approving');
      const back = await follow(b, HOST, approved.callbackUrl);
      const code = back.location?.searchParams.get('code') ?? '';
      expect(code, `a code for the resource ${named}`).not.toBe('');
      const token = await tokenOf(HOST, { client_id: clientId, code, redirect_uri: LOOPBACK, code_verifier: verifier, resource: named });
      const atLean = await listedAt('/mcp?tools=lean', token);
      expect(atLean.status, `tools/list at the lean address, resource ${named}`).toBe(200);
      expect(atLean.names.filter((name) => lean.has(name)).sort(), `the lean tools, resource ${named}`).toEqual([...lean].sort());
      const atCode = await listedAt('/mcp', token);
      expect(atCode.names.sort(), `tools/list at /mcp, resource ${named}`).toEqual(['execute', 'search']);
      const listedContacts = await h.fetch(`https://${HOST}/mcp?tools=lean`, {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'contacts_list', arguments: { limit: 1 } } }),
      });
      const called = (await listedContacts.json()) as { result?: { isError?: boolean } };
      expect(called.result?.isError, `contacts_list at the lean address, resource ${named}`).toBe(false);
    }
  });
});
