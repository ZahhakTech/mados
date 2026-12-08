// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { restDriver } from '../src/drivers.ts';
import { signIn } from '../src/sign-in.ts';

let h: Harness;
let harbor: string;
let bay: string;
let juniper: string;
const passwords: Record<string, string> = {};

interface Started {
  id: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
  state: string;
}

const owner = () => h.as('Owner of Harbor', { subAccount: null }).driver('rest');

function ok<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}

async function clientsOf(host: string): Promise<{ web: string; cli: string }> {
  const read = ok<{ clients: { web: string | null; cli: string | null } }>(await signIn(h).page(host).call('auth.sign-in.get', {}), `reading ${host}'s sign-in`);
  if (read.clients.web === null || read.clients.cli === null) throw new Error(`${host} has no web or CLI client: ${JSON.stringify(read.clients)}`);
  return { web: read.clients.web, cli: read.clients.cli };
}

async function authorize(host: string, clientId: string, surface: 'web' | 'cli' | 'portal' = 'web'): Promise<Started> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirectUri = surface === 'cli' ? 'http://127.0.0.1:53682/callback' : `https://${host}/sign-in/callback`;
  const state = randomBytes(8).toString('hex');
  const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'openid' });
  const response = await h.fetch(`https://${host}/oauth/v2/authorize?${query.toString()}`, { method: 'GET', headers: {} });
  const location = response.headers.get('location') ?? '';
  const id = new URL(location, `https://${host}`).searchParams.get('authRequest');
  if (response.status !== 302 || id === null) throw new Error(`authorize at ${host} for ${clientId}: ${response.status} ${location} ${await response.text()}`);
  return { id, clientId, redirectUri, verifier, state };
}

function signInOn(host: string, who: string, authRequest: string | undefined, password = passwords[who] ?? '', extra: Record<string, unknown> = {}): Promise<Outcome> {
  return signIn(h).page(host).call('auth.sessions.create', { email: h.world.user(who).email, password, ...(authRequest === undefined ? {} : { authRequest }), ...extra });
}

const callbackOf = (outcome: Outcome) => (outcome.ok ? ((outcome.data as { callbackUrl?: string }).callbackUrl ?? null) : null);
const errorOf = (outcome: Outcome) => (outcome.ok ? { ok: true, data: outcome.data } : { code: outcome.error.code, message: outcome.error.message });

const waiting = async (host: string, started: Started) => (await signIn(h).authRequest(host, started.id)) !== null;

async function exchange(host: string, started: Started, callbackUrl: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const code = new URL(callbackUrl).searchParams.get('code') ?? '';
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: started.redirectUri, client_id: started.clientId, code_verifier: started.verifier }).toString();
  const response = await h.fetch(`https://${host}/oauth/v2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function withToken(host: string, token: string, subAccount: string | null, tool: string, input: unknown): Promise<Outcome> {
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: subAccount === null ? null : h.world.subAccount(subAccount).id, token: () => Promise.resolve(token) }).call(tool, input);
}

let wrongPassword: ReturnType<typeof errorOf>;

beforeAll(async () => {
  h = await boot();
  harbor = h.world.brand('Harbor Digital').host;
  juniper = h.world.brand('Juniper').host;
  const made = ok<{ id: string; appHost: string }>(await owner().call('brands.create', { name: 'Bay' }), 'making the Brand Bay');
  bay = made.appHost;
  ok(await owner().call('clients.update', { id: h.world.subAccount('Birch').id, brandId: made.id }), 'moving Birch into Bay');
  for (const who of ['Sam', 'Lee', 'Kim']) passwords[who] = signIn(h).setPassword(who);
  wrongPassword = errorOf(await signInOn(harbor, 'Sam', undefined, 'not the password'));
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

describe("the sign-in page's auth request", () => {
  it("is finished for Sam on Harbor Digital's own host, and the code's token works there (so each refusal below is the check's)", async () => {
    expect(wrongPassword).toMatchObject({ code: 'unauthenticated' });
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    const callbackUrl = callbackOf(await signInOn(harbor, 'Sam', started.id));
    expect(callbackUrl ?? '').toMatch(new RegExp(`^https://${harbor.replace(/\./g, '\\.')}/sign-in/callback\\?`));
    expect(new URL(callbackUrl ?? 'https://x.invalid').searchParams.get('state')).toBe(started.state);
    const token = await exchange(harbor, started, callbackUrl ?? '');
    expect(token.status, JSON.stringify(token.body)).toBe(200);
    const listed = await withToken(harbor, String(token.body['access_token']), 'Acme', 'contacts.list', {});
    expect(listed.ok, JSON.stringify(errorOf(listed))).toBe(true);
  });

  it("of Harbor Digital's app is refused on Bay's host (same Account) as a wrong password, and still waits on its own host", async () => {
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    const there = await signInOn(bay, 'Lee', started.id);
    expect(errorOf(there)).toEqual(wrongPassword);
    expect(await waiting(harbor, started)).toBe(true);
    expect(callbackOf(await signInOn(harbor, 'Lee', started.id)), 'finished on its own host afterwards').toMatch(/^https:\/\//);
  });

  it("of Bay's CLI is refused on Harbor Digital's host as a wrong password", async () => {
    const started = await authorize(bay, (await clientsOf(bay)).cli, 'cli');
    expect(errorOf(await signInOn(harbor, 'Lee', started.id))).toEqual(wrongPassword);
    expect(await waiting(bay, started)).toBe(true);
  });

  it("of Juniper's app is refused on Harbor Digital's host as a wrong password", async () => {
    const started = await authorize(juniper, (await clientsOf(juniper)).web);
    expect(errorOf(await signInOn(harbor, 'Sam', started.id))).toEqual(wrongPassword);
  });

  it("of Harbor Digital's Client portal (a Member's) is refused for staff on its app host as a wrong password", async () => {
    const portal = await h.portal('Harbor Digital');
    const started = await authorize(portal.host, portal.clientId, 'portal');
    expect(errorOf(await signInOn(harbor, 'Sam', started.id))).toEqual(wrongPassword);
    expect(await waiting(portal.host, started)).toBe(true);
  });

  it('is finished once: a second sign-in with it is refused as a wrong password', async () => {
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    expect(callbackOf(await signInOn(harbor, 'Sam', started.id))).toMatch(/^https:\/\//);
    expect(errorOf(await signInOn(harbor, 'Sam', started.id))).toEqual(wrongPassword);
    expect(errorOf(await signInOn(harbor, 'Lee', started.id))).toEqual(wrongPassword);
  });

  it('is not used up by a wrong password: the right one then finishes it', async () => {
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    expect(errorOf(await signInOn(harbor, 'Sam', started.id, 'not the password'))).toEqual(wrongPassword);
    expect(await waiting(harbor, started)).toBe(true);
    expect(callbackOf(await signInOn(harbor, 'Sam', started.id))).toMatch(/^https:\/\//);
  });

  it("is refused, as a wrong password, for Sam on Bay's host with Bay's own request: he reaches no Sub-account of Bay", async () => {
    const started = await authorize(bay, (await clientsOf(bay)).web);
    expect(errorOf(await signInOn(bay, 'Sam', started.id))).toEqual(wrongPassword);
    expect(await waiting(bay, started)).toBe(true);
  });

  it('gives no callback while a second factor is owed, and one once the code is given', async () => {
    const enrolled = ok<{ secret: string | null }>(await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('auth.mfa.enrol', { method: 'authenticator' }), 'Kim adds an authenticator app');
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    const first = await signInOn(harbor, 'Kim', started.id);
    expect([first.ok && (first.data as { needs: string }).needs, callbackOf(first)]).toEqual(['second-factor', null]);
    expect(await waiting(harbor, started)).toBe(true);
    const wrongCode = await signInOn(harbor, 'Kim', started.id, passwords['Kim'], { code: '000000' });
    expect(callbackOf(wrongCode)).toBeNull();
    const code = signIn(h).codeFor(enrolled.secret ?? '');
    expect(callbackOf(await signInOn(harbor, 'Kim', started.id, passwords['Kim'], { code }))).toMatch(/^https:\/\//);
  });

  it("is refused, as a wrong password, for a removed User with her right password", async () => {
    const kim = h.world.user('Kim');
    ok(await owner().call('users.remove', { userId: kim.id }), 'removing Kim');
    try {
      const started = await authorize(harbor, (await clientsOf(harbor)).web);
      expect(errorOf(await signInOn(harbor, 'Kim', started.id))).toEqual(wrongPassword);
      expect(await waiting(harbor, started)).toBe(true);
    } finally {
      ok(await owner().call('users.restore', { userId: kim.id }), 'restoring Kim');
    }
  });

  it("regression: a finished sign-in sent with an operation id keeps no callback code in the replay store", async () => {
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    const operationId = `auth-request-${randomBytes(6).toString('hex')}`;
    const out = await signIn(h).page(harbor).call('auth.sessions.create', { email: h.world.user('Sam').email, password: passwords['Sam'] ?? '', authRequest: started.id }, { operationId });
    const code = new URL(callbackOf(out) ?? 'https://x.invalid').searchParams.get('code');
    expect(code, `the sign-in answers a callback with a code: ${JSON.stringify(errorOf(out)).slice(0, 200)}`).toBeTruthy();
    const { rows } = await h.pools.admin.query<{ result: unknown }>(`SELECT result FROM tool_operations WHERE tool = 'auth.sessions.create'`);
    expect(rows.filter((r) => JSON.stringify(r.result).includes(code ?? '')).length, 'stored answers holding the code').toBe(0);
  });
});

describe("a token from Harbor Digital's sign-in", () => {
  it("is refused on Bay's host, though Lee may sign in there", async () => {
    const started = await authorize(harbor, (await clientsOf(harbor)).web);
    const callbackUrl = callbackOf(await signInOn(harbor, 'Lee', started.id));
    const token = await exchange(harbor, started, callbackUrl ?? '');
    expect(token.status, JSON.stringify(token.body)).toBe(200);
    const access = String(token.body['access_token']);
    expect((await withToken(harbor, access, 'Cedar', 'contacts.list', {})).ok, 'on its own host').toBe(true);
    const there = await withToken(bay, access, 'Birch', 'contacts.list', {});
    expect(errorOf(there)).toMatchObject({ code: 'unauthenticated' });
  });
});
