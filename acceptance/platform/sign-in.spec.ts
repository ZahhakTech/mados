
import type { Outcome } from '../../tests/src/drivers.ts';
import { LOCKOUT_MS, signIn } from '../../tests/src/sign-in.ts';
import { fakeIdp } from '../../tests/src/fakes-idp.ts';
import { virtualAuthenticator } from '../../tests/src/passkeys.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { bay } from '../_support/brands.ts';
import { HARBOR_ADMIN, P, account, uid } from '../_support/platform.ts';
import { call, done, forbidden, mentions, poll, refused } from '../_support/steps.ts';
import { key } from '../_support/workflows.ts';
import { attempt, enrolFactor, likeWrong, reply, signsIn } from '../_support/sign-in.ts';

export const pending: BindingFile['pending'] = {};

export const uses: BindingFile['uses'] = {
  'platform.sign-in.password.ac1': ['web.manifest.get'],
  'platform.sign-in.password.ac3': ['brands.create', 'brands.list'],
  'platform.sign-in.password.ac5': ['auth.password-reset.request'],
  'platform.sign-in.password.ac7': ['users.remove', 'users.restore'],
  'platform.sign-in.two-factor.ac1': ['auth.mfa.enrol'],
  'platform.sign-in.two-factor.ac2': ['auth.mfa.enrol'],
  'platform.sign-in.two-factor.ac4': ['auth.mfa.require'],
  'platform.sign-in.sso.ac4': ['auth.sso.connect', 'auth.sso.enforce'],
  'platform.sign-in.sso.ac1': ['auth.sso.connect'],
  'platform.sign-in.sso.ac3': ['auth.sso.connect'],
  'platform.sign-in.sso.ac5': ['auth.social.link'],
  'platform.sign-in.two-factor.ac5': ['auth.mfa.enrol', 'brands.create', 'brands.list'],
};

async function harborIdp(h: Harness, expect: Expect) {
  const idp = fakeIdp(h, `idp-${key('i')}.harbor.example`);
  const sam = h.world.user('Sam');
  const connection = await done(
    expect,
    account(h),
    P.SsoConnect,
    { brandId: h.world.brand('Harbor Digital').id, issuer: idp.issuer, clientId: 'harbor-mados', clientSecret: 'secret-from-the-idp', emailDomains: [sam.email.split('@')[1] ?? ''] },
    "the Owner connecting Harbor's identity provider",
  );
  return { idp, connection, host: h.world.brandFor(sam, h.world.subAccount('Acme')).host };
}

export default {
  'platform.sign-in.password.ac1': async ({ h, expect }) => {
    const password = signIn(h).setPassword('Sam');
    const session = await signsIn(h, expect, 'Sam', password, "Sam signing in with his password on Harbor's app host");
    expect.ok(session.subAccountIds.includes(h.world.subAccount('Acme').id), 'Sam reaches Acme');
    expect.equal(session.needs, 'nothing', 'and needs nothing more to get in');
    const look = expect.done<{ name: string }>(await call(signIn(h).page(h.world.brand('Harbor Digital').host), P.WebManifest, {}), "the Brand Harbor's app host shows (its web manifest)");
    expect.equal(look.name, 'Harbor Digital', "the page shows Harbor's Brand");
    for (const other of h.world.brands.filter((b) => b.name !== 'Harbor Digital')) expect.ok(!look.name.includes(other.name), `and no trace of ${other.name}`);
  },

  'platform.sign-in.password.ac2': async ({ h, expect }) => {
    const password = signIn(h).setPassword('Sam');
    await signsIn(h, expect, 'Sam', password, 'Sam signs in with his own password');
    const sam = h.world.user('Sam');
    const { outcome } = await attempt(h, h.world.brand('Harbor Digital').host, sam.email, `not-${password}`);
    expect.refused(outcome, 'unauthenticated', 'Sam entering a wrong password');
    if (!outcome.ok) expect.ok(/email or password/i.test(outcome.error.message), `the reply says the email or password is wrong: ${outcome.error.message}`);
  },

  'platform.sign-in.password.ac3': async ({ h, expect }) => {
    const password = signIn(h).setPassword('Sam');
    await signsIn(h, expect, 'Sam', password, "Sam's password signs in on Harbor's host");
    const b = await bay(h, expect);
    expect.ok(!b.subAccountIds.includes(h.world.subAccount('Acme').id), 'Acme is not under Bay');
    await likeWrong(h, expect, b.appHost, h.world.user('Sam').email, password, "Sam's correct password on Bay's host");
  },

  'platform.sign-in.password.ac4': async ({ h, expect }) => {
    const password = signIn(h).setPassword('Sam');
    await signsIn(h, expect, 'Sam', password, "Sam's password signs in on Harbor's host");
    const juniper = h.world.brands.find((b) => b.accountId === h.world.account('Juniper').id);
    if (!juniper) throw new Error('Juniper has no Brand in the seed');
    await likeWrong(h, expect, juniper.host, h.world.user('Sam').email, password, "Sam's Harbor password on Juniper's host");
  },

  'platform.sign-in.password.ac7': async ({ h, expect }) => {
    const password = signIn(h).setPassword('Kim');
    await signsIn(h, expect, 'Kim', password, 'Kim signs in before she is removed');
    await done(expect, account(h, HARBOR_ADMIN), P.UsersRemove, { userId: uid(h, 'Kim') }, 'the Admin removing Kim');
    try {
      const kim = h.world.user('Kim');
      await likeWrong(h, expect, h.world.brandFor(kim, h.world.subAccount('Acme')).host, kim.email, password, 'Kim signing in with her old password');
    } finally {
      await done(expect, account(h, HARBOR_ADMIN), P.UsersRestore, { userId: uid(h, 'Kim') }, 'restoring Kim for later steps');
    }
  },

  'platform.sign-in.password.ac5': async ({ h, expect }) => {
    const harbor = h.world.brand('Harbor Digital');
    const other = h.world.brands.find((b) => b.host !== harbor.host);
    const sam = h.world.user('Sam').email;
    const mark = h.fakes.email.sent.length;
    await done(expect, h.anonymous('Harbor Digital').driver('rest'), P.PasswordResetRequest, { email: sam }, "Sam asking for a reset on Harbor's app host");
    const mail = await poll(async () => h.fakes.email.sent.slice(mark).find((m) => m.to.includes(sam)) ?? null, 'the reset email to Sam', 15_000);
    const body = `${mail.subject} ${mail.text ?? ''} ${mail.html ?? ''}`;
    expect.ok(body.includes(harbor.name), `the email shows Harbor's Brand: ${body.slice(0, 300)}`);
    const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail.text ?? ''} ${mail.html ?? ''}`)?.[0] ?? '';
    expect.equal(new URL(link).host, harbor.host, "its link is on Harbor's app host");
    const there = await h.fetch(link, { method: 'GET', headers: {} });
    expect.ok(there.status < 400, `the link works on Harbor's host, got ${there.status}`);
    if (other) {
      const moved = new URL(link);
      moved.host = other.host;
      const elsewhere = await h.fetch(moved.toString(), { method: 'GET', headers: {} });
      expect.ok(elsewhere.status >= 400, `and only there: on ${other.host} it is refused, got ${elsewhere.status}`);
    }
  },

  'platform.sign-in.password.ac6': async ({ h, expect }) => {
    const visitor = h.anonymous('Harbor Digital').driver('rest');
    const mark = h.fakes.email.sent.length;
    const unknown = await done(expect, visitor, P.PasswordResetRequest, { email: 'nobody@example.com' }, 'a reset for nobody@example.com');
    const known = await done(expect, visitor, P.PasswordResetRequest, { email: h.world.user('Sam').email }, "a reset for Sam's email");
    expect.equal(unknown, known, 'the reply matches the one for a known email');
    expect.equal(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes('nobody@example.com')).length, 0, 'no email is sent to nobody@example.com');
  },

  'platform.sign-in.two-factor.ac1': async ({ h, expect }) => {
    const user = h.world.user('Sam');
    const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
    const password = signIn(h).setPassword('Sam');
    const enrolled = await enrolFactor(h, expect, 'Sam', { method: 'authenticator' }, 'Sam adds an authenticator app');
    expect.ok(typeof enrolled.secret === 'string' && enrolled.secret !== '', "the app's secret is shown to Sam once");
    const page = signIn(h).page(host);
    const first = expect.done<{ needs: string }>(await call(page, P.SessionCreate, { email: user.email, password }), 'Sam signs in again with his password');
    expect.equal(first.needs, 'second-factor', 'Sam is asked for a code after his password');
    const code = signIn(h).codeFor(enrolled.secret ?? '');
    const signedIn = expect.done<{ needs: string }>(await call(page, P.SessionCreate, { email: user.email, password, code }), 'Sam enters the code his app shows');
    expect.equal(signedIn.needs, 'nothing', 'a right code signs him in');
  },
  'platform.sign-in.two-factor.ac2': async ({ h, expect }) => {
    const user = h.world.user('Sam');
    const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
    const password = signIn(h).setPassword('Sam');
    await enrolFactor(h, expect, 'Sam', { method: 'authenticator' }, 'Sam adds an authenticator app');
    const page = signIn(h).page(host);
    const first = expect.done<{ needs: string }>(await call(page, P.SessionCreate, { email: user.email, password }), 'Sam signs in with his password');
    expect.equal(first.needs, 'second-factor', 'Sam is asked for a code after his password');
    const tries: Outcome[] = [];
    for (let i = 0; i < 5; i++) tries.push(await call(page, P.SessionCreate, { email: user.email, password, code: '000000' }));
    expect.ok(tries.every((t) => !t.ok || (t.data as { needs?: string }).needs !== 'nothing'), `no session is made by a wrong code: ${JSON.stringify(tries.map(reply))}`);
    expect.refused(await call(page, P.SessionCreate, { email: user.email, password, code: '000000' }), 'quota_exceeded', 'after five wrong codes, attempts pause for a while');
    await h.clock.advance(LOCKOUT_MS);
  },

  'platform.sign-in.two-factor.ac4': async ({ h, expect }) => {
    const user = h.world.user('Kim');
    const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
    const password = signIn(h).setPassword('Kim');
    await done(expect, account(h), P.MfaRequire, { required: true }, "the Owner requires two-factor for all of Harbor's staff");
    try {
      const session = expect.done<{ needs: string }>(await call(signIn(h).page(host), P.SessionCreate, { email: user.email, password }), 'Kim signs in next');
      expect.equal(session.needs, 'set-up-second-factor', 'Kim must set two-factor up before she can do anything');
    } finally {
      await done(expect, account(h), P.MfaRequire, { required: false }, 'two-factor no longer required');
    }
  },

  'platform.sign-in.two-factor.ac3': async ({ h, expect }) => {
    forbidden(expect, await call(account(h, HARBOR_ADMIN), P.MfaRequire, { required: true }), "Harbor's Admin requiring two-factor");
  },

  'platform.sign-in.sso.ac2': async ({ h, expect }) => {
    const input = { brandId: h.world.brand('Harbor Digital').id, issuer: 'https://idp.harbor.example', clientId: 'mados', clientSecret: 'secret-from-the-idp', emailDomains: ['harbor.example'] };
    forbidden(expect, await call(account(h, HARBOR_ADMIN), P.SsoConnect, input), "Harbor's Admin connecting single sign-on");
  },

  'platform.sign-in.sso.ac1': async ({ h, expect }) => {
    const sam = h.world.user('Sam');
    const { idp, connection, host } = await harborIdp(h, expect);
    const code = idp.code('harbor-mados', { sub: `sam-${key('s')}`, email: sam.email, email_verified: true });
    const session = expect.done<{ userId: string; subAccountIds: string[]; needs: string }>(
      await call(signIn(h).page(host), P.SessionCreate, { external: { provider: connection.id, code } }),
      'Sam signing in through Harbor\'s identity provider',
    );
    expect.equal(session.userId, sam.id, "the session is Sam's");
    expect.ok(session.subAccountIds.includes(h.world.subAccount('Acme').id), 'Sam reaches Acme');
    expect.equal(session.needs, 'nothing', 'without a password');
  },

  'platform.sign-in.sso.ac3': async ({ h, expect }) => {
    const { idp, connection, host } = await harborIdp(h, expect);
    const domain = h.world.user('Sam').email.split('@')[1] ?? '';
    const users = async () => Number((await h.pools.migrator.query<{ n: string }>('SELECT count(*)::text AS n FROM users')).rows[0]?.n ?? '0');
    const before = await users();
    const code = idp.code('harbor-mados', { sub: `new-${key('n')}`, email: `never.invited.${key('e')}@${domain}`, email_verified: true });
    const text = refused(expect, await call(signIn(h).page(host), P.SessionCreate, { external: { provider: connection.id, code } }), 'unauthenticated', 'a person never invited signing in through it');
    mentions(expect, text, ['invit'], 'the page says to ask for an invitation');
    expect.equal(await users(), before, 'no User is made');
  },

  'platform.sign-in.sso.ac5': async ({ h, expect }) => {
    const sam = h.world.user('Sam');
    const host = h.world.brandFor(sam, h.world.subAccount('Acme')).host;
    const google = fakeIdp(h, 'accounts.google.com');
    const client = signIn(h).social.google.clientId;
    const sub = `google-${key('g')}`;
    await done(expect, h.as('Sam', { subAccount: 'Acme' }).driver('rest'), P.SocialLink, { provider: 'google', code: google.code(client, { sub, email: sam.email, email_verified: true }) }, "Sam linking his 'google' account");
    const session = expect.done<{ userId: string; subAccountIds: string[] }>(
      await call(signIn(h).page(host), P.SessionCreate, { external: { provider: 'google', code: google.code(client, { sub, email: sam.email, email_verified: true }) } }),
      'Sam signing in with Google',
    );
    expect.equal(session.userId, sam.id, "the session is Sam's");
    expect.ok(session.subAccountIds.includes(h.world.subAccount('Acme').id), 'Sam reaches Acme');
  },

  'platform.sign-in.two-factor.ac5': async ({ h, expect }) => {
    const sam = h.world.user('Sam');
    const host = h.world.brandFor(sam, h.world.subAccount('Acme')).host;
    const device = virtualAuthenticator();
    await enrolFactor(h, expect, 'Sam', { method: 'passkey', passkey: device.register(host, signIn(h).passkeyChallenge(host)) }, "Sam making a passkey on Harbor's app host");
    const here = await call(signIn(h).page(host), P.SessionCreate, { email: sam.email, passkey: device.assert(host, signIn(h).passkeyChallenge(host)) });
    expect.equal(expect.done<{ userId: string }>(here, "Sam's passkey on Harbor's app host").userId, sam.id, 'it signs him in there');
    const b = await bay(h, expect);
    const asMade = await call(signIn(h).page(b.appHost), P.SessionCreate, { email: sam.email, passkey: device.assert(host, signIn(h).passkeyChallenge(b.appHost)) });
    expect.refused(asMade, 'unauthenticated', "Sam's passkey used on Bay's host");
    const asBay = await call(signIn(h).page(b.appHost), P.SessionCreate, { email: sam.email, passkey: device.assert(b.appHost, signIn(h).passkeyChallenge(b.appHost)) });
    expect.refused(asBay, 'unauthenticated', "the same device's key presented for Bay's host");
  },

  'platform.sign-in.sso.ac4': async ({ h, expect }) => {
    const user = h.world.user('Sam');
    const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
    const password = signIn(h).setPassword('Sam');
    const domain = user.email.split('@')[1] ?? '';
    const issuer = 'https://idp.harbor.example';
    h.fakes.http.serve('idp.harbor.example', (request) =>
      new URL(request.url).pathname === '/.well-known/openid-configuration'
        ? { status: 200, headers: { 'content-type': 'application/json' }, body: { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] } }
        : { status: 404 },
    );
    const made = await done(
      expect,
      account(h),
      P.SsoConnect,
      { brandId: h.world.brand('Harbor Digital').id, issuer, clientId: 'mados', clientSecret: 'secret-from-the-idp', emailDomains: [domain] },
      "the Owner connecting Harbor's identity provider for Sam's email domain",
    );
    await done(expect, account(h), P.SsoEnforce, { id: made.id, enforced: true }, 'the Owner requiring single sign-on for it');
    try {
      const session = expect.done<{ needs: string }>(await call(signIn(h).page(host), P.SessionCreate, { email: user.email, password }), 'Sam tries his password');
      expect.equal(session.needs, 'identity-provider', 'he is sent to the identity provider instead');
    } finally {
      await done(expect, account(h), P.SsoEnforce, { id: made.id, enforced: false }, 'single sign-on no longer required, for later steps');
    }
  },
} satisfies Bindings;
