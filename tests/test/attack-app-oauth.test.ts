// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { signInPassThrough, type AppAudit } from '@mados/identity';
import { describe, expect, it } from 'vitest';

type Apps = NonNullable<Parameters<typeof signInPassThrough>[0]['apps']>;
type Link = NonNullable<Awaited<ReturnType<Apps['link']>>>;

const HOST = 'app.harbor-digital.example';
const OTHER_HOST = 'app.bay.example';
const REDIRECT = 'https://dev.example/cb';
const SECRET = 'developer-secret-1234567890';
const SERVICE_SECRET = 'zitadel-client-secret';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function setUp(options: { notOnBay?: boolean } = {}) {
  const links: Link[] = [
    { accountId: 'acct-harbor', host: HOST, appClientId: 'app_one', serviceClientId: 'zitadel-one', serviceSecretId: 's1', secretSha256: sha(SECRET), redirectUris: [REDIRECT] },
    { accountId: 'acct-harbor', host: HOST, appClientId: 'app_two', serviceClientId: 'zitadel-two', serviceSecretId: 's2', secretSha256: sha('another-developer-secret'), redirectUris: ['https://two.example/cb'] },
    ...(options.notOnBay ? [] : [{ accountId: 'acct-harbor', host: OTHER_HOST, appClientId: 'app_one', serviceClientId: 'zitadel-one-bay', serviceSecretId: 's3', secretSha256: sha(SECRET), redirectUris: [REDIRECT] }]),
  ];
  const apps = {
    link: (host: string, id: string) => Promise.resolve(links.find((l) => l.host === host && l.appClientId === id) ?? null),
    standsIn: (host: string, id: string) => Promise.resolve(links.some((l) => l.host === host && l.serviceClientId === id)),
    secretOf: () => Promise.resolve(SERVICE_SECRET),
  } as unknown as Apps;
  const seen: { url: URL; headers: Headers; body: string }[] = [];
  const audits: AppAudit[] = [];
  const pass = signInPassThrough({
    url: 'https://zitadel.internal',
    activeHost: (host) => Promise.resolve(host === HOST || host === OTHER_HOST),
    apps,
    onAudit: (line) => audits.push(line),
    fetch: ((input: URL | string, init?: RequestInit) => {
      const raw = init?.body;
      seen.push({ url: new URL(String(input)), headers: new Headers(init?.headers), body: typeof raw === 'string' ? raw : raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8') : '' });
      return Promise.resolve(new Response(JSON.stringify({ access_token: 'issued-by-zitadel', id_token: 'jwt' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    }) as typeof fetch,
  });
  return { pass, seen, audits };
}

function authorize(host: string, query: Record<string, string | null>, extraHeaders: Record<string, string> = {}): Request {
  const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
  const all: Record<string, string | null> = { client_id: 'app_one', redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'openid', ...query };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(all)) if (v !== null) params.set(k, v);
  return new Request(`https://${host}/oauth/v2/authorize?${params.toString()}`, { method: 'GET', headers: extraHeaders });
}

function token(host: string, form: Record<string, string | null>, basic?: { id: string; secret: string }): Request {
  const all: Record<string, string | null> = { grant_type: 'authorization_code', code: 'code-from-zitadel', redirect_uri: REDIRECT, code_verifier: 'v'.repeat(43), client_id: 'app_one', client_secret: SECRET, ...form };
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(all)) if (v !== null) body.set(k, v);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  if (basic) headers['authorization'] = `Basic ${Buffer.from(`${basic.id}:${basic.secret}`).toString('base64')}`;
  return new Request(`https://${host}/oauth/v2/token`, { method: 'POST', headers, body: body.toString() });
}

describe("an App's authorize request", () => {
  it('holds: passes on only with a registered redirect exactly and S256 PKCE, as the App\'s stand-in client, with forwarding headers dropped', async () => {
    const { pass, seen } = setUp();
    const refused: Record<string, number> = {};
    for (const [what, query] of [
      ['another redirect', { redirect_uri: 'https://evil.example/cb' }],
      ['a longer path', { redirect_uri: `${REDIRECT}/more` }],
      ['a prefix of it', { redirect_uri: 'https://dev.example/c' }],
      ['an added query', { redirect_uri: `${REDIRECT}?next=https://evil.example` }],
      ['another scheme', { redirect_uri: REDIRECT.replace('https:', 'http:') }],
      ['no PKCE', { code_challenge: null, code_challenge_method: null }],
      ['plain PKCE', { code_challenge_method: 'plain' }],
      ['an implicit flow', { response_type: 'token' }],
      ["Zitadel's client for the App, used directly", { client_id: 'zitadel-one' }],
    ] as const) {
      refused[what] = (await pass.fetch(authorize(HOST, query), HOST)).status;
    }
    expect(seen.length, 'nothing refused reaches Zitadel').toBe(0);
    expect(Object.values(refused).every((s) => s === 400), JSON.stringify(refused)).toBe(true);
    const ok = await pass.fetch(authorize(HOST, {}, { 'x-forwarded-host': 'app.juniper.example', 'x-mados-instance-host': 'app.juniper.example', 'x-zitadel-orgid': 'juniper' }), HOST);
    const sent = seen[0];
    expect({ status: ok.status, clientId: sent?.url.searchParams.get('client_id'), instance: sent?.headers.get('x-mados-instance-host'), forwardedHost: sent?.headers.get('x-forwarded-host') ?? null, org: sent?.headers.get('x-zitadel-orgid') ?? null }).toEqual({
      status: 200,
      clientId: 'zitadel-one',
      instance: HOST,
      forwardedHost: null,
      org: null,
    });
  });
});

describe("an App's token request", () => {
  it("holds: passes on only with the developer's secret and a verifier, as the stand-in client with its own secret, and the developer's secret never reaches Zitadel", async () => {
    const { pass, seen } = setUp();
    const statuses = {
      wrongSecret: (await pass.fetch(token(HOST, { client_secret: 'not-it' }), HOST)).status,
      noSecret: (await pass.fetch(token(HOST, { client_secret: null }), HOST)).status,
      noVerifier: (await pass.fetch(token(HOST, { code_verifier: null }), HOST)).status,
      otherAppsIdWithThisSecret: (await pass.fetch(token(HOST, { client_id: 'app_two' }), HOST)).status,
      zitadelClientDirectly: (await pass.fetch(token(HOST, { client_id: 'zitadel-one', client_secret: SERVICE_SECRET }), HOST)).status,
      zitadelClientByBasic: (await pass.fetch(token(HOST, { client_id: null, client_secret: null }, { id: 'zitadel-one', secret: SERVICE_SECRET }), HOST)).status,
      clientCredentials: (await pass.fetch(token(HOST, { grant_type: 'client_credentials', code: null, code_verifier: null }), HOST)).status,
    };
    expect(seen.length, `nothing refused reaches Zitadel: ${JSON.stringify(statuses)}`).toBe(0);
    expect(statuses).toEqual({ wrongSecret: 401, noSecret: 401, noVerifier: 400, otherAppsIdWithThisSecret: 401, zitadelClientDirectly: 401, zitadelClientByBasic: 401, clientCredentials: 400 });
    const ok = await pass.fetch(token(HOST, {}), HOST);
    const sent = seen[0];
    const form = new URLSearchParams(sent?.body ?? '');
    const basic = Buffer.from((sent?.headers.get('authorization') ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
    expect({ status: ok.status, clientId: form.get('client_id'), formSecret: form.get('client_secret'), basic, developerSecretAnywhere: `${sent?.body ?? ''} ${basic}`.includes(SECRET) }).toEqual({
      status: 200,
      clientId: 'zitadel-one',
      formSecret: null,
      basic: `zitadel-one:${SERVICE_SECRET}`,
      developerSecretAnywhere: false,
    });
  });

  it('holds: ten wrong secrets in a row pause the App on that host, even for the right secret', async () => {
    const { pass, seen } = setUp();
    for (let i = 0; i < 10; i++) await pass.fetch(token(HOST, { client_secret: `wrong-${i}` }), HOST);
    const right = await pass.fetch(token(HOST, {}), HOST);
    expect({ status: right.status, reachedZitadel: seen.length }).toEqual({ status: 429, reachedZitadel: 0 });
  });

  it("holds: a code exchanged on a host where the App is not linked is not passed on as any stand-in client", async () => {
    const { pass, seen } = setUp({ notOnBay: true });
    await pass.fetch(token(OTHER_HOST, {}), OTHER_HOST);
    const sent = seen[0];
    const form = new URLSearchParams(sent?.body ?? '');
    const basic = sent?.headers.get('authorization') ?? null;
    expect({ clientId: sent === undefined ? 'not passed on' : form.get('client_id'), serviceCredentials: basic !== null && Buffer.from(basic.replace(/^Basic /, ''), 'base64').toString('utf8').includes(SERVICE_SECRET) }).toEqual({
      clientId: sent === undefined ? 'not passed on' : 'app_one',
      serviceCredentials: false,
    });
  });

  it('holds: the audit lines hold no secret, code, verifier or token', async () => {
    const { pass, audits } = setUp();
    await pass.fetch(authorize(HOST, {}), HOST);
    await pass.fetch(token(HOST, { client_secret: 'wrong-once' }), HOST);
    await pass.fetch(token(HOST, {}), HOST);
    const text = JSON.stringify(audits);
    expect({ lines: audits.length >= 3, leaked: [SECRET, 'wrong-once', SERVICE_SECRET, 'code-from-zitadel', 'v'.repeat(43), 'issued-by-zitadel'].filter((s) => text.includes(s)) }).toEqual({ lines: true, leaked: [] });
  });
});
