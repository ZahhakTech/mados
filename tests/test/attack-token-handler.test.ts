// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { zitadelSignIn, type SignInPassThrough } from '@mados/identity';
import { boot, type Harness } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';
import { fakeZitadelTokens, type FakeZitadelTokens } from '../src/fake-zitadel-tokens.ts';

const OWNER = 'Owner of Harbor';
const SECOND = 'app2.harbor-digital.example';

let h: Harness;
let zitadel: FakeZitadelTokens;
let pass: SignInPassThrough;
let harbor: { host: string; web: string; cli: string };
let juniper: { host: string; web: string; cli: string };
let portal: { host: string; clientId: string };

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  h = await boot();
  const brand = h.world.brand('Harbor Digital');
  const other = h.world.brand('Juniper');
  harbor = { host: brand.host, web: brand.clients.web, cli: brand.clients.cli };
  juniper = { host: other.host, web: other.clients.web, cli: other.clients.cli };
  await h.pools.migrator.query("INSERT INTO identity.hosts (account_id, brand_id, host, kind) VALUES ($1, $2, $3, 'app')", [brand.accountId, brand.id, SECOND]);
  portal = await h.portal('Harbor Digital');
  const { rows } = await h.pools.migrator.query<{ host: string; account_id: string }>('SELECT host, account_id FROM identity.hosts');
  const accountOf = new Map(rows.map((r) => [r.host.replace(/:\d+$/, ''), r.account_id]));
  zitadel = fakeZitadelTokens({ instanceOf: (domain) => accountOf.get(domain) ?? `no instance for ${domain}` });
  pass = composedPassThrough();
}, 10 * 60_000);

afterAll(async () => {
  await h?.close();
});

interface Gate {
  reached: Promise<void>;
  release: () => void;
}
const gates: { matches: (path: string, form: URLSearchParams) => boolean; reach: () => void; go: Promise<void> }[] = [];
function pauseAt(matches: (path: string, form: URLSearchParams) => boolean): Gate {
  let reach = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const go = new Promise<void>((resolve) => (release = resolve));
  gates.push({ matches, reach, go });
  return { reached, release };
}
const atRefresh = (path: string, form: URLSearchParams) => path === '/oauth/v2/token' && form.get('grant_type') === 'refresh_token';
const atRevoke = (path: string) => path === '/oauth/v2/revoke';
const gatedFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const body = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
  const text = typeof body === 'string' ? body : body instanceof ArrayBuffer || ArrayBuffer.isView(body) ? new TextDecoder().decode(body) : '';
  const form = new URLSearchParams(text);
  const i = gates.findIndex((g) => g.matches(url.pathname, form));
  if (i >= 0) {
    const [gate] = gates.splice(i, 1);
    gate?.reach();
    await gate?.go;
  }
  return zitadel.fetch(input, init);
};

function composedPassThrough(): SignInPassThrough {
  const systemKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const real = globalThis.fetch;
  globalThis.fetch = gatedFetch;
  try {
    return zitadelSignIn({
      url: zitadel.origin,
      systemKey,
      pool: h.pools.migrator,
      sealKey: randomBytes(32),
      appSecrets: { keep: () => Promise.reject(new Error('no App secrets here')), read: () => Promise.resolve(null) },
    }).passThrough;
  } finally {
    globalThis.fetch = real;
  }
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function send(host: string, path: string, form: Record<string, string>, o: { method?: string; query?: Record<string, string> } = {}): Promise<Answer> {
  const method = o.method ?? 'POST';
  const query = o.query ? `?${new URLSearchParams(o.query).toString()}` : '';
  const request = new Request(`https://${host}${path}${query}`, {
    method,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: new URLSearchParams(form).toString() }),
  });
  const response = await pass.fetch(request, host);
  const text = await response.text();
  try {
    return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  } catch {
    return { status: response.status, body: { text } };
  }
}

const subjectOf = (name: string) => h.world.user(name).subject;

async function exchange(host: string, clientId: string, subject: string): Promise<Answer> {
  const { code, verifier, redirectUri } = zitadel.code({ host, clientId, subject });
  return send(host, '/oauth/v2/token', { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: clientId });
}

const renew = (host: string, clientId: string, refreshToken: string) => send(host, '/oauth/v2/token', { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });

function refreshKind(body: Record<string, unknown>): 'none' | 'ours' | 'zitadel' | 'other' {
  const token = body['refresh_token'];
  if (typeof token !== 'string') return 'none';
  if (zitadel.issued.some((i) => i.token === token)) return 'zitadel';
  return token.startsWith('mrt_') ? 'ours' : 'other';
}

function handleOf(answer: Answer): string {
  const token = answer.body['refresh_token'];
  if (typeof token !== 'string') throw new Error(`no refresh token in ${answer.status} ${JSON.stringify(answer.body)}`);
  return token;
}

function zitadelsLatest(subject: string): string {
  const found = zitadel.issued.filter((i) => i.subject === subject).at(-1);
  if (!found) throw new Error(`Zitadel gave ${subject} no refresh token`);
  return found.token;
}

async function resetPassword(name: string): Promise<void> {
  const email = h.world.user(name).email;
  const mark = h.fakes.email.sent.length;
  const asked = await signIn(h).page(harbor.host).call('auth.password-reset.request', { email });
  if (!asked.ok) throw new Error(`asking for a reset: ${JSON.stringify(asked.error)}`);
  let token: string | null = null;
  for (const end = Date.now() + 15_000; token === null && Date.now() < end; await settle(100)) {
    const mail = h.fakes.email.sent.slice(mark).find((m) => m.to.includes(email));
    const url = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.text ?? ''} ${mail?.html ?? ''}`)?.[0];
    token = url ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
  }
  if (token === null) throw new Error('no reset link came');
  const done = await signIn(h).page(harbor.host).call('auth.password-reset.complete', { token, password: `Reset-${randomBytes(12).toString('base64url')}-9q!` });
  if (!done.ok) throw new Error(`completing the reset: ${JSON.stringify(done.error)}`);
  await settle(20);
}

async function sessionsEnded(name: string, ms = 10_000): Promise<Date | null> {
  const user = h.world.user(name);
  for (const end = Date.now() + ms; ; await settle(50)) {
    const { rows } = await h.pools.migrator.query<{ at: Date | null }>('SELECT sessions_ended_at AS at FROM users WHERE account_id = $1 AND id = $2', [user.accountId, user.id]);
    const at = rows[0]?.at ?? null;
    if (at !== null || Date.now() >= end) return at;
  }
}

const owner = () => h.as(OWNER, { subAccount: null }).driver('rest');

describe('a sign-in and its renewals', () => {
  it("a code exchange gives a handle of ours, never Zitadel's refresh token; a renewal rotates the handle; the replaced handle is given that renewal's own answer (its handle, never a new one) without asking Zitadel, and that handle renews on; nothing is kept in the clear", async () => {
    const subject = subjectOf(OWNER);
    const first = await exchange(harbor.host, harbor.web, subject);
    const handle = handleOf(first);
    const renewed = await renew(harbor.host, harbor.web, handle);
    const next = handleOf(renewed);
    const asked = zitadel.requests.length;
    const old = await renew(harbor.host, harbor.web, handle);
    const zitadelAsked = zitadel.requests.length - asked;
    const again = await renew(harbor.host, harbor.web, next);
    const { rows } = await h.pools.migrator.query<Record<string, unknown>>('SELECT sealed, handle_sha256, previous_handle_sha256, spent_handles, answer_sealed FROM identity.refresh_chains');
    const stored = JSON.stringify(rows);
    const given = [first, renewed, old, again].flatMap((a) => [a.body['access_token'], a.body['id_token'], a.body['refresh_token']]).filter((t): t is string => typeof t === 'string');
    expect({
      first: { status: first.status, refresh: refreshKind(first.body), accessToken: typeof first.body['access_token'] },
      renewed: { status: renewed.status, refresh: refreshKind(renewed.body), rotated: next !== handle },
      old: { status: old.status, refresh: refreshKind(old.body), sameHandle: old.body['refresh_token'] === next, sameAccessToken: old.body['access_token'] === renewed.body['access_token'] },
      zitadelAsked,
      again: { status: again.status, refresh: refreshKind(again.body), rotated: typeof again.body['refresh_token'] === 'string' && again.body['refresh_token'] !== next },
      inTheClear: zitadel.issued.some((i) => stored.includes(i.token)) || [handle, ...given].some((x) => stored.includes(x)),
    }).toEqual({
      first: { status: 200, refresh: 'ours', accessToken: 'string' },
      renewed: { status: 200, refresh: 'ours', rotated: true },
      old: { status: 200, refresh: 'ours', sameHandle: true, sameAccessToken: true },
      zitadelAsked: 0,
      again: { status: 200, refresh: 'ours', rotated: true },
      inTheClear: false,
    });
  });
});

async function renewedAgo(handle: string, seconds: number): Promise<void> {
  const { rowCount } = await h.pools.migrator.query(`UPDATE identity.refresh_chains SET renewed_at = renewed_at - make_interval(secs => $2) WHERE handle_sha256 = $1`, [
    createHash('sha256').update(handle).digest('hex'),
    seconds,
  ]);
  if (rowCount !== 1) throw new Error(`no chain holds ${handle.slice(0, 8)}… as its handle`);
}

const outcome = (a: Answer) => ({ status: a.status, error: a.body['error'] ?? null, refresh: refreshKind(a.body) });
const RENEWED = { status: 200, error: null, refresh: 'ours' };
const REFUSED = { status: 400, error: 'invalid_grant', refresh: 'none' };

describe('a renewal whose answer was lost: the grace of the handle it replaced', () => {
  it('the replaced handle is given the same answer however often it is presented in the grace, at once too (three tabs of one session), never a reuse; the handle it gives renews on', async () => {
    const subject = subjectOf(OWNER);
    const one = handleOf(await exchange(harbor.host, harbor.web, subject));
    const two = handleOf(await renew(harbor.host, harbor.web, one));
    const tabs = await Promise.all([renew(harbor.host, harbor.web, one), renew(harbor.host, harbor.web, one)]);
    const after = await renew(harbor.host, harbor.web, two);
    expect({ tabs: tabs.map((a) => ({ ...outcome(a), handle: a.body['refresh_token'] === two })), after: outcome(after) }).toEqual({
      tabs: [
        { ...RENEWED, handle: true },
        { ...RENEWED, handle: true },
      ],
      after: RENEWED,
    });
  });

  it('the grace is 30 seconds: 25 seconds after the renewal the replaced handle renews; 31 seconds after, it is a reuse that ends the chain, so the successor renews nothing', async () => {
    const subject = subjectOf(OWNER);
    const early = handleOf(await exchange(harbor.host, harbor.web, subject));
    const earlyNext = handleOf(await renew(harbor.host, harbor.web, early));
    await renewedAgo(earlyNext, 25);
    const within = await renew(harbor.host, harbor.web, early);

    const late = handleOf(await exchange(harbor.host, harbor.web, subject));
    const lateNext = handleOf(await renew(harbor.host, harbor.web, late));
    const sealed = zitadelsLatest(subject);
    await renewedAgo(lateNext, 31);
    const past = await renew(harbor.host, harbor.web, late);
    const successor = await renew(harbor.host, harbor.web, lateNext);
    expect({ within: outcome(within), past: outcome(past), successor: outcome(successor), revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed) }).toEqual({
      within: RENEWED,
      past: REFUSED,
      successor: REFUSED,
      revokedAtZitadel: true,
    });
  });

  it('a handle two renewals back is a reuse: it ends the chain, so the handle now renews nothing', async () => {
    const subject = subjectOf(OWNER);
    const one = handleOf(await exchange(harbor.host, harbor.web, subject));
    const two = handleOf(await renew(harbor.host, harbor.web, one));
    const three = handleOf(await renew(harbor.host, harbor.web, two));
    const sealed = zitadelsLatest(subject);
    const older = await renew(harbor.host, harbor.web, one);
    const current = await renew(harbor.host, harbor.web, three);
    expect({ older: outcome(older), current: outcome(current), revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed) }).toEqual({ older: REFUSED, current: REFUSED, revokedAtZitadel: true });
  });

  it("a password reset wins over the grace: the replaced handle renews nothing, and the chain's Zitadel token is revoked", async () => {
    const name = 'Sam';
    const subject = subjectOf(name);
    const one = handleOf(await exchange(harbor.host, harbor.web, subject));
    await renew(harbor.host, harbor.web, one);
    const sealed = zitadelsLatest(subject);
    await resetPassword(name);
    const after = await renew(harbor.host, harbor.web, one);
    expect({ after: outcome(after), revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed) }).toEqual({ after: REFUSED, revokedAtZitadel: true });
  });

  it('sign-out wins over the grace, whichever handle it presents: the current one signed out, the replaced one renews nothing; the replaced one signed out, the current one renews nothing', async () => {
    const subject = subjectOf('Admin of Harbor');
    const revoke = (token: string) => send(harbor.host, '/oauth/v2/revoke', { token, token_type_hint: 'refresh_token', client_id: harbor.cli });

    const a1 = handleOf(await exchange(harbor.host, harbor.cli, subject));
    const a2 = handleOf(await renew(harbor.host, harbor.cli, a1));
    const outCurrent = await revoke(a2);
    const replacedAfter = await renew(harbor.host, harbor.cli, a1);

    const b1 = handleOf(await exchange(harbor.host, harbor.cli, subject));
    const b2 = handleOf(await renew(harbor.host, harbor.cli, b1));
    const outReplaced = await revoke(b1);
    const currentAfter = await renew(harbor.host, harbor.cli, b2);
    expect({ outCurrent: outCurrent.status, replacedAfter: outcome(replacedAfter), outReplaced: outReplaced.status, currentAfter: outcome(currentAfter) }).toEqual({
      outCurrent: 200,
      replacedAfter: REFUSED,
      outReplaced: 200,
      currentAfter: REFUSED,
    });
  });
});

async function chainEnded(handle: string): Promise<boolean> {
  const { rows } = await h.pools.migrator.query<{ ended: boolean }>('SELECT ended_at IS NOT NULL AS ended FROM identity.refresh_chains WHERE handle_sha256 = $1', [createHash('sha256').update(handle).digest('hex')]);
  const row = rows[0];
  if (!row) throw new Error(`no chain holds ${handle.slice(0, 8)}… as its handle`);
  return row.ended;
}

describe('two tabs of one session renewing it a moment apart', () => {
  it('regression: renewals by the handle the first renewal replaced, a moment after it and then two at once, are each given the handle it gave; an hour later that handle renews and the chain lives on', async () => {
    const subject = subjectOf(OWNER);
    const start = handleOf(await exchange(harbor.host, harbor.web, subject));
    const first = await renew(harbor.host, harbor.web, start);
    const second = await renew(harbor.host, harbor.web, start);
    const atOnce = await Promise.all([renew(harbor.host, harbor.web, start), renew(harbor.host, harbor.web, start)]);
    const held = handleOf(first);
    await renewedAgo(held, 3600);
    const later = await renew(harbor.host, harbor.web, held);
    const laterHandle = typeof later.body['refresh_token'] === 'string' ? later.body['refresh_token'] : held;
    expect({
      first: outcome(first),
      gaveTheFirstsHandle: [second, ...atOnce].map((a) => ({ ...outcome(a), handle: a.body['refresh_token'] === held })),
      later: outcome(later),
      ended: await chainEnded(laterHandle),
    }).toEqual({
      first: RENEWED,
      gaveTheFirstsHandle: [
        { ...RENEWED, handle: true },
        { ...RENEWED, handle: true },
        { ...RENEWED, handle: true },
      ],
      later: RENEWED,
      ended: false,
    });
  });

  it('regression: after the grace gave a tab the handle again, the handle before presented an hour later is still a reuse: it ends the chain and revokes its Zitadel token, so the handle now renews nothing', async () => {
    const subject = subjectOf(OWNER);
    const one = handleOf(await exchange(harbor.host, harbor.web, subject));
    const two = handleOf(await renew(harbor.host, harbor.web, one));
    const again = await renew(harbor.host, harbor.web, one);
    const sealed = zitadelsLatest(subject);
    await renewedAgo(two, 3600);
    const reused = await renew(harbor.host, harbor.web, one);
    const now = await renew(harbor.host, harbor.web, two);
    expect({ again: { ...outcome(again), handle: again.body['refresh_token'] === two }, reused: outcome(reused), now: outcome(now), revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed) }).toEqual({
      again: { ...RENEWED, handle: true },
      reused: REFUSED,
      now: REFUSED,
      revokedAtZitadel: true,
    });
  });

  it("regression: the replaced handle within the grace is given its answer only as its own client's: presented as the CLI's it is refused, and the chain lives on", async () => {
    const one = handleOf(await exchange(harbor.host, harbor.web, subjectOf('Acme User')));
    const two = handleOf(await renew(harbor.host, harbor.web, one));
    const asCli = await renew(harbor.host, harbor.cli, one);
    const home = await renew(harbor.host, harbor.web, two);
    expect({ asCli: outcome(asCli), home: outcome(home) }).toEqual({ asCli: REFUSED, home: RENEWED });
  });
});

describe("a person's sessions ended", () => {
  it("a password reset: the open tab's old handle renews nothing (400 invalid_grant), and Zitadel's token of that chain is revoked at Zitadel", async () => {
    const name = 'Sam';
    const subject = subjectOf(name);
    const handle = handleOf(await exchange(harbor.host, harbor.web, subject));
    const sealed = zitadelsLatest(subject);
    await resetPassword(name);
    const zitadelWouldRenew = zitadel.live(sealed);
    const after = await renew(harbor.host, harbor.web, handle);
    expect({
      zitadelWouldRenew,
      after: { status: after.status, error: after.body['error'], refresh: refreshKind(after.body) },
      revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed),
      liveAtZitadel: zitadel.live(sealed),
    }).toEqual({ zitadelWouldRenew: true, after: { status: 400, error: 'invalid_grant', refresh: 'none' }, revokedAtZitadel: true, liveAtZitadel: false });
  });

  it("revive: tab A's chain, a reset, then a fresh sign-in (chain B): A's old handle renews nothing, B's renews", async () => {
    const name = 'Kim';
    const subject = subjectOf(name);
    const a = handleOf(await exchange(harbor.host, harbor.web, subject));
    await resetPassword(name);
    const b = handleOf(await exchange(harbor.host, harbor.web, subject));
    const tabA = await renew(harbor.host, harbor.web, a);
    const tabB = await renew(harbor.host, harbor.web, b);
    expect({
      tabA: { status: tabA.status, error: tabA.body['error'], refresh: refreshKind(tabA.body) },
      tabB: { status: tabB.status, refresh: refreshKind(tabB.body) },
    }).toEqual({ tabA: { status: 400, error: 'invalid_grant', refresh: 'none' }, tabB: { status: 200, refresh: 'ours' } });
  });

  it('a removal, then a restore: the old handle renews nothing, though Zitadel revived its token on reactivation', async () => {
    const name = 'Lee';
    const subject = subjectOf(name);
    const userId = h.world.user(name).id;
    const handle = handleOf(await exchange(harbor.host, harbor.web, subject));
    const sealed = zitadelsLatest(subject);
    await settle(20);
    const removed = await owner().call('users.remove', { userId });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    await h.clock.advance(0);
    const ended = await sessionsEnded(name);
    zitadel.deactivate(harbor.host, subject);
    const whileRemoved = zitadel.live(sealed);
    const restored = await owner().call('users.restore', { userId });
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    zitadel.reactivate(harbor.host, subject);
    const revivedAtZitadel = zitadel.live(sealed);
    const after = await renew(harbor.host, harbor.web, handle);
    expect({
      sessionsEndedSet: ended !== null,
      whileRemoved,
      revivedAtZitadel,
      after: { status: after.status, error: after.body['error'], refresh: refreshKind(after.body) },
      liveAtZitadel: zitadel.live(sealed),
    }).toEqual({ sessionsEndedSet: true, whileRemoved: false, revivedAtZitadel: true, after: { status: 400, error: 'invalid_grant', refresh: 'none' }, liveAtZitadel: false });
  });

  it("a removed User's chain renews nothing, even when Zitadel still has them active and the chain began after their sessions ended", async () => {
    const name = 'Birch User';
    const subject = subjectOf(name);
    const userId = h.world.user(name).id;
    const removed = await owner().call('users.remove', { userId });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    try {
      await h.clock.advance(0);
      const ended = await sessionsEnded(name);
      await settle(20);
      const handle = handleOf(await exchange(harbor.host, harbor.web, subject));
      const sealed = zitadelsLatest(subject);
      const after = await renew(harbor.host, harbor.web, handle);
      expect({
        sessionsEndedSet: ended !== null,
        after: { status: after.status, error: after.body['error'], refresh: refreshKind(after.body) },
        revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed),
      }).toEqual({ sessionsEndedSet: true, after: { status: 400, error: 'invalid_grant', refresh: 'none' }, revokedAtZitadel: true });
    } finally {
      await owner().call('users.restore', { userId });
    }
  });
});

describe('tokens that are not a live handle of this host', () => {
  it("Zitadel's own refresh token sent to us renews nothing, and never reaches Zitadel", async () => {
    const subject = subjectOf('Admin of Harbor');
    const { code, verifier, redirectUri } = zitadel.code({ host: harbor.host, clientId: harbor.web, subject });
    const direct = await zitadel.fetch(`${zitadel.origin}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-mados-instance-host': harbor.host, 'x-mados-public-host': harbor.host },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: harbor.web }).toString(),
    });
    const raw = String(((await direct.json()) as Record<string, unknown>)['refresh_token']);
    const asked = zitadel.requests.length;
    const sent = await renew(harbor.host, harbor.web, raw);
    expect({
      sent: { status: sent.status, error: sent.body['error'], refresh: refreshKind(sent.body) },
      reachedZitadel: zitadel.requests.slice(asked).filter((r) => r.grant === 'refresh_token').length,
      stillUnused: zitadel.live(raw),
    }).toEqual({ sent: { status: 400, error: 'invalid_grant', refresh: 'none' }, reachedZitadel: 0, stillUnused: true });
  });

  it('a revoked handle renews nothing, and its Zitadel token is revoked at Zitadel', async () => {
    const subject = subjectOf('Admin of Harbor');
    const handle = handleOf(await exchange(harbor.host, harbor.cli, subject));
    const sealed = zitadelsLatest(subject);
    const revoked = await send(harbor.host, '/oauth/v2/revoke', { token: handle, token_type_hint: 'refresh_token', client_id: harbor.cli });
    const after = await renew(harbor.host, harbor.cli, handle);
    expect({
      revoked: revoked.status,
      after: { status: after.status, error: after.body['error'] },
      revokedAtZitadel: zitadel.revoked.some((r) => r.token === sealed && r.clientId === harbor.cli),
    }).toEqual({ revoked: 200, after: { status: 400, error: 'invalid_grant' }, revokedAtZitadel: true });
  });

  it("a handle of one Brand host renews nothing on another host, of the same Account or another's, and a revoke there leaves it working at home", async () => {
    const subject = subjectOf('Acme Admin');
    const handle = handleOf(await exchange(harbor.host, harbor.web, subject));
    const sameAccount = await renew(SECOND, harbor.web, handle);
    const otherAccount = await renew(juniper.host, harbor.web, handle);
    const revokedThere = await send(SECOND, '/oauth/v2/revoke', { token: handle, token_type_hint: 'refresh_token', client_id: harbor.web });
    const home = await renew(harbor.host, harbor.web, handle);
    expect({
      sameAccount: { status: sameAccount.status, error: sameAccount.body['error'], refresh: refreshKind(sameAccount.body) },
      otherAccount: { status: otherAccount.status, error: otherAccount.body['error'], refresh: refreshKind(otherAccount.body) },
      revokedThere: revokedThere.status,
      home: { status: home.status, refresh: refreshKind(home.body) },
    }).toEqual({
      sameAccount: { status: 400, error: 'invalid_grant', refresh: 'none' },
      otherAccount: { status: 400, error: 'invalid_grant', refresh: 'none' },
      revokedThere: 200,
      home: { status: 200, refresh: 'ours' },
    });
  });

  it("a handle of the web client presented as the CLI's renews nothing", async () => {
    const handle = handleOf(await exchange(harbor.host, harbor.web, subjectOf('Acme User')));
    const asCli = await renew(harbor.host, harbor.cli, handle);
    expect({ status: asCli.status, error: asCli.body['error'], refresh: refreshKind(asCli.body) }).toEqual({ status: 400, error: 'invalid_grant', refresh: 'none' });
  });

  it('a tampered handle renews nothing, and the real one still renews after', async () => {
    const handle = handleOf(await exchange(harbor.host, harbor.web, subjectOf(OWNER)));
    const last = handle.at(-1) === 'A' ? 'B' : 'A';
    const tampered = [`${handle.slice(0, -1)}${last}`, 'mrt_', `${handle} `, `MRT_${handle.slice(4)}`, handle.slice(4), `${handle}${handle.slice(4)}`];
    const answers: number[] = [];
    for (const token of tampered) answers.push((await renew(harbor.host, harbor.web, token)).status);
    const real = await renew(harbor.host, harbor.web, handle);
    expect({ answers, real: { status: real.status, refresh: refreshKind(real.body) } }).toEqual({ answers: tampered.map(() => 400), real: { status: 200, refresh: 'ours' } });
  });

  it("a handle renewed twice at once: exactly one renewal wins, the winner's new handle renews again and the loser's is refused", async () => {
    const handle = handleOf(await exchange(harbor.host, harbor.web, subjectOf('Acme User')));
    zitadel.holdRefreshes(2);
    const both = await Promise.all([renew(harbor.host, harbor.web, handle), renew(harbor.host, harbor.web, handle)]);
    const won = both.find((a) => a.status === 200 && refreshKind(a.body) === 'ours');
    const winnerAgain = won === undefined ? null : await renew(harbor.host, harbor.web, handleOf(won));
    const loserAgain = await renew(harbor.host, harbor.web, handle);
    expect({
      both: both.map((a) => ({ status: a.status, refresh: refreshKind(a.body) })).sort((x, y) => x.status - y.status),
      winnerAgain: winnerAgain === null ? 'no winner' : { status: winnerAgain.status, refresh: refreshKind(winnerAgain.body), error: winnerAgain.body['error'] },
      loserAgain: { status: loserAgain.status, error: loserAgain.body['error'], refresh: refreshKind(loserAgain.body) },
    }).toEqual({
      both: [
        { status: 200, refresh: 'ours' },
        { status: 400, refresh: 'none' },
      ],
      winnerAgain: { status: 200, refresh: 'ours', error: undefined },
      loserAgain: { status: 400, error: 'invalid_grant', refresh: 'none' },
    });
  });
});

describe('token requests the pass-through once did not read', () => {
  it("regression: a code exchange or a renewal with its parameters in the URL query, or sent as PUT, gets Zitadel's own refresh token, which renews after a password reset", async () => {
    const name = 'Cedar Admin';
    const subject = subjectOf(name);
    const one = zitadel.code({ host: harbor.host, clientId: harbor.web, subject });
    const viaQuery = await send(harbor.host, '/oauth/v2/token', {}, { query: { grant_type: 'authorization_code', code: one.code, code_verifier: one.verifier, redirect_uri: one.redirectUri, client_id: harbor.web } });
    const two = zitadel.code({ host: harbor.host, clientId: harbor.web, subject });
    const viaPut = await send(harbor.host, '/oauth/v2/token', { grant_type: 'authorization_code', code: two.code, code_verifier: two.verifier, redirect_uri: two.redirectUri, client_id: harbor.web }, { method: 'PUT' });
    await resetPassword(name);
    const tokenOf = (a: Answer) => (typeof a.body['refresh_token'] === 'string' ? a.body['refresh_token'] : 'none');
    const renewQuery = await send(harbor.host, '/oauth/v2/token', {}, { query: { grant_type: 'refresh_token', refresh_token: tokenOf(viaQuery), client_id: harbor.web } });
    const renewPut = await send(harbor.host, '/oauth/v2/token', { grant_type: 'refresh_token', refresh_token: tokenOf(viaPut), client_id: harbor.web }, { method: 'PUT' });
    expect({
      exchangeViaQuery: refreshKind(viaQuery.body),
      exchangeViaPut: refreshKind(viaPut.body),
      renewViaQueryAfterReset: { status: renewQuery.status, refresh: refreshKind(renewQuery.body) },
      renewViaPutAfterReset: { status: renewPut.status, refresh: refreshKind(renewPut.body) },
    }).toEqual({
      exchangeViaQuery: refreshKind(viaQuery.body) === 'ours' ? 'ours' : 'none',
      exchangeViaPut: refreshKind(viaPut.body) === 'ours' ? 'ours' : 'none',
      renewViaQueryAfterReset: { status: renewQuery.status >= 400 ? renewQuery.status : 'a refusal', refresh: 'none' },
      renewViaPutAfterReset: { status: renewPut.status >= 400 ? renewPut.status : 'a refusal', refresh: 'none' },
    });
  });

  it("regression: a device code exchange handed the client Zitadel's own refresh token", async () => {
    const deviceCode = zitadel.approvedDevice({ host: juniper.host, clientId: juniper.cli, subject: subjectOf('Owner of Juniper') });
    const answer = await send(juniper.host, '/oauth/v2/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: juniper.cli });
    expect({ status: answer.status, refresh: refreshKind(answer.body) }).toEqual({ status: 200, refresh: refreshKind(answer.body) === 'ours' ? 'ours' : 'none' });
  });
});

describe('races and people the chains did not cover', () => {
  it('regression: sign-out racing a renewal ends the chain: the handle the renewal answered renews nothing after the revoke', async () => {
    const handle = handleOf(await exchange(harbor.host, harbor.cli, subjectOf('Acme User')));
    const refreshHeld = pauseAt(atRefresh);
    const renewing = renew(harbor.host, harbor.cli, handle);
    await refreshHeld.reached;
    const revokeHeld = pauseAt(atRevoke);
    const revoking = send(harbor.host, '/oauth/v2/revoke', { token: handle, token_type_hint: 'refresh_token', client_id: harbor.cli });
    await revokeHeld.reached;
    refreshHeld.release();
    const renewed = await renewing;
    revokeHeld.release();
    const revoked = await revoking;
    const got = typeof renewed.body['refresh_token'] === 'string' ? renewed.body['refresh_token'] : null;
    const after = got === null ? null : await renew(harbor.host, harbor.cli, got);
    expect({
      revoked: revoked.status,
      afterSignOut: after === null ? 'no handle given' : { status: after.status, error: after.body['error'], refresh: refreshKind(after.body) },
    }).toEqual({ revoked: 200, afterSignOut: after === null ? 'no handle given' : { status: 400, error: 'invalid_grant', refresh: 'none' } });
  });

  it('regression: a renewal begun before a password reset and answered after it gets no new token', async () => {
    const name = 'Kim';
    const handle = handleOf(await exchange(harbor.host, harbor.web, subjectOf(name)));
    const held = pauseAt(atRefresh);
    const renewing = renew(harbor.host, harbor.web, handle);
    await held.reached;
    await resetPassword(name);
    held.release();
    const renewed = await renewing;
    expect({ status: renewed.status, error: renewed.body['error'], accessToken: typeof renewed.body['access_token'], refresh: refreshKind(renewed.body) }).toEqual({
      status: 400,
      error: 'invalid_grant',
      accessToken: 'undefined',
      refresh: 'none',
    });
  });
});

describe("a Member's chain on the Client portal", () => {
  async function signedInMember(): Promise<{ contactId: string; subject: string; handle: string }> {
    const acme = h.as(OWNER, { subAccount: 'Acme' }).driver('rest');
    const made = await acme.call('contacts.create', { firstName: `Member ${randomBytes(3).toString('hex')}`, email: `member.${randomBytes(4).toString('hex')}@portal.example` });
    if (!made.ok) throw new Error(`a Contact for the Member: ${JSON.stringify(made.error)}`);
    const contactId = (made.data as { id: string }).id;
    const sub = h.world.subAccount('Acme');
    const subject = `member-${randomBytes(6).toString('hex')}`;
    await h.pools.migrator.query(
      "INSERT INTO membership_members (sub_account_id, account_id, contact_id, status, invited_at, joined_at, subject) VALUES ($1, $2, $3, 'active', now(), now(), $4)",
      [sub.id, sub.accountId, contactId, subject],
    );
    await settle(20);
    return { contactId, subject, handle: handleOf(await exchange(portal.host, portal.clientId, subject)) };
  }

  it("regression: a Member's chain renews nothing after their password reset", async () => {
    const m = await signedInMember();
    const sub = h.world.subAccount('Acme');
    await h.pools.migrator.query('UPDATE membership_members SET sessions_ended_at = now(), permission_version = permission_version + 1 WHERE account_id = $1 AND sub_account_id = $2 AND contact_id = $3', [
      sub.accountId,
      sub.id,
      m.contactId,
    ]);
    const after = await renew(portal.host, portal.clientId, m.handle);
    expect({ status: after.status, error: after.body['error'], refresh: refreshKind(after.body) }).toEqual({ status: 400, error: 'invalid_grant', refresh: 'none' });
  });

  it("regression: a removed Member's chain renews nothing", async () => {
    const m = await signedInMember();
    const removed = await h.as(OWNER, { subAccount: 'Acme' }).driver('rest').call('memberships.members.remove', { contactIds: [m.contactId] });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    const after = await renew(portal.host, portal.clientId, m.handle);
    expect({ status: after.status, error: after.body['error'], refresh: refreshKind(after.body) }).toEqual({ status: 400, error: 'invalid_grant', refresh: 'none' });
  });
});
