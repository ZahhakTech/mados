// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { fakeIdp, type FakeIdp, type IdpClaims } from '../src/fakes-idp.ts';
import { signIn } from '../src/sign-in.ts';

let h: Harness;
let n = 0;

beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Connected {
  idp: FakeIdp;
  clientId: string;
  provider: string;
  host: string;
}

async function connect(domains?: string[]): Promise<Connected> {
  n += 1;
  const sam = h.world.user('Sam');
  const idp = fakeIdp(h, `idp-attack-${n}.harbor.example`);
  const clientId = `harbor-attack-${n}`;
  const outcome = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('auth.sso.connect', {
    brandId: h.world.brand('Harbor Digital').id,
    issuer: idp.issuer,
    clientId,
    clientSecret: 'secret-from-the-idp',
    emailDomains: domains ?? [sam.email.split('@')[1] ?? ''],
  });
  if (!outcome.ok) throw new Error(`the Owner could not connect the provider: ${JSON.stringify(outcome.error)}`);
  return { idp, clientId, provider: String((outcome.data as { id: string }).id), host: h.world.brandFor(sam, h.world.subAccount('Acme')).host };
}

function signInWith(c: Connected, claims: Omit<IdpClaims, 'sub'> & { sub?: string }, options: { rogue?: boolean; clientId?: string } = {}): Promise<Outcome> {
  const sam = h.world.user('Sam');
  const code = c.idp.code(options.clientId ?? c.clientId, { sub: `sam-${n}`, email: sam.email, email_verified: true, ...claims }, options.rogue ? { rogue: true } : {});
  return signIn(h).page(c.host).call('auth.sessions.create', { external: { provider: c.provider, code } });
}

const userOf = (outcome: Outcome) => (outcome.ok ? (outcome.data as { userId?: string }).userId : null);

describe('a company identity provider\'s ID token', () => {
  it("signs Sam in when it is the connection's own, for his email (so each refusal below is the token's)", async () => {
    const c = await connect();
    const outcome = await signInWith(c, {});
    expect(userOf(outcome), JSON.stringify(outcome)).toBe(h.world.user('Sam').id);
  });

  it('is refused when its audience is another client only', async () => {
    const c = await connect();
    const outcome = await signInWith(c, { aud: 'someone-elses-app', azp: 'someone-elses-app' });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('regression: is refused when its azp names another client, though its audiences list ours among others', async () => {
    const c = await connect();
    const outcome = await signInWith(c, { aud: [c.clientId, 'someone-elses-app'], azp: 'someone-elses-app' });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('is refused when it is signed with a key the provider never published', async () => {
    const c = await connect();
    const outcome = await signInWith(c, {}, { rogue: true });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('is refused when its issuer is not the connection\'s', async () => {
    const c = await connect();
    const outcome = await signInWith(c, { iss: 'https://idp.elsewhere.example' });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('is refused when the provider says the email is not verified', async () => {
    const c = await connect();
    const outcome = await signInWith(c, { email_verified: false });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('comes from a code that works once', async () => {
    const c = await connect();
    const sam = h.world.user('Sam');
    const code = c.idp.code(c.clientId, { sub: `sam-once-${n}`, email: sam.email, email_verified: true });
    const page = signIn(h).page(c.host);
    expect(userOf(await page.call('auth.sessions.create', { external: { provider: c.provider, code } }))).toBe(sam.id);
    expect(await page.call('auth.sessions.create', { external: { provider: c.provider, code } })).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });
});

describe("a connection's email domains", () => {
  it("regression: an email outside the connection's domains does not sign in through it", async () => {
    const c = await connect(['harbor-sso.example']);
    const outcome = await signInWith(c, {});
    expect(outcome).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });

  it('must name at least one: a connection with none is refused, naming emailDomains', async () => {
    const before = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_objects WHERE kind = 'sign-in'");
    const idp = fakeIdp(h, `idp-attack-none-${++n}.harbor.example`);
    const outcome = await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('auth.sso.connect', {
      brandId: h.world.brand('Harbor Digital').id,
      issuer: idp.issuer,
      clientId: `harbor-none-${n}`,
      clientSecret: 'secret-from-the-idp',
      emailDomains: [],
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(JSON.stringify(outcome.ok ? null : outcome.error.fields)).toContain('emailDomains');
    const after = await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM platform_objects WHERE kind = 'sign-in'");
    expect(after.rows[0]?.n, 'nothing is connected').toBe(before.rows[0]?.n);
  });

  it('matches a domain typed with "@", spaces or a trailing dot, as kept', async () => {
    const domain = h.world.user('Sam').email.split('@')[1] ?? '';
    for (const typed of [`@${domain}`, ` ${domain}. `]) {
      const c = await connect([typed]);
      const outcome = await signInWith(c, {});
      expect(userOf(outcome), `${JSON.stringify(typed)}: ${JSON.stringify(outcome)}`).toBe(h.world.user('Sam').id);
    }
  });

  it("an email in the connection's domains signs in, its case and spaces aside", async () => {
    const sam = h.world.user('Sam');
    const c = await connect([(sam.email.split('@')[1] ?? '').toUpperCase()]);
    const outcome = await signInWith(c, { email: ` ${sam.email.toUpperCase()} ` });
    expect(userOf(outcome), JSON.stringify(outcome)).toBe(sam.id);
  });
});
