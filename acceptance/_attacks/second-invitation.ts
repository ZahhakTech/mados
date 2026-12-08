// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import { virtualAuthenticator, type VirtualAuthenticator } from '../../tests/src/passkeys.ts';
import { signIn } from '../../tests/src/sign-in.ts';
import { NEUTRAL_HOST } from '../../tests/src/seed.ts';
import { linkIn, mailTo, neutral, staffOperator, visitorOn } from '../account/helpers-accounts.ts';
import { P } from '../_support/platform.ts';
import { call, done, rest } from '../_support/steps.ts';

const said = (o: Outcome) => JSON.stringify(o).slice(0, 400);

async function operatorInvitation(inviter: Driver, email: string): Promise<{ secret: string; outcome: Outcome }> {
  const secret = randomBytes(32).toString('base64url');
  const keySha256 = createHash('sha256').update(secret).digest('hex');
  return { secret, outcome: await inviter.call('operators.invite', { email, keySha256 }) };
}

async function acceptWithPasskey(page: Driver, device: VirtualAuthenticator, token: string): Promise<Outcome> {
  const started = await page.call('auth.invitations.passkey-options', { token });
  if (!started.ok) return started;
  const given = started.data as { passkeyId: string; options: { publicKey?: { challenge?: string }; challenge?: string } };
  const challenge = given.options.publicKey?.challenge ?? given.options.challenge ?? '';
  return page.call('auth.invitations.accept', { token, passkey: { passkeyId: given.passkeyId, credential: device.register(NEUTRAL_HOST, challenge) } });
}

async function anOperator(h: Harness, expect: Expect): Promise<Driver> {
  const listed = expect.done<{ operators: { id: string }[] }>(await staffOperator(h).call('operators.list', {}), "listing our staff realm's Operators");
  let id = listed.operators[0]?.id;
  if (id === undefined) {
    const first = await operatorInvitation(staffOperator(h), `first-${randomUUID().slice(0, 8)}@staff.example`);
    expect.done(first.outcome, 'inviting a first Operator');
    id = expect.done<{ userId: string }>(await acceptWithPasskey(neutral(h), virtualAuthenticator(), first.secret), 'the first Operator accepting with a passkey').userId;
  }
  return h.staffOperator({ userId: id }).driver('internal');
}

async function passkeySignIn(h: Harness, device: VirtualAuthenticator, email: string): Promise<string | null> {
  const out = await call(neutral(h), P.SessionCreate, { email, passkey: device.assert(NEUTRAL_HOST, signIn(h).passkeyChallenge(NEUTRAL_HOST)) });
  return out.ok ? (out.data as { userId: string }).userId : null;
}

async function passwordSignIn(h: Harness, host: string, email: string, password: string): Promise<string | null> {
  const out = await call(visitorOn(h, host), P.SessionCreate, { email, password });
  return out.ok ? (out.data as { userId: string }).userId : null;
}

const checks: AttackChecks = {
  'a second Operator invitation adds no passkey to the Operator who accepted the first': async ({ h, expect }) => {
    const inviter = await anOperator(h, expect);
    const email = `operator-${randomUUID().slice(0, 8)}@staff.example`;
    const a = await operatorInvitation(inviter, email);
    expect.done(a.outcome, 'inviting the Operator (link A)');
    const b = await operatorInvitation(inviter, email);
    const victim = virtualAuthenticator();
    const joined = expect.done<{ userId: string }>(await acceptWithPasskey(neutral(h), victim, a.secret), 'the person accepting link A with their passkey');
    expect.equal(await passkeySignIn(h, victim, email), joined.userId, 'their own passkey signs them in');
    if (b.outcome.ok) {
      const holder = virtualAuthenticator();
      const second = await acceptWithPasskey(neutral(h, '198.51.100.77'), holder, b.secret);
      expect.ok(!second.ok, `accepting link B for someone who is already an Operator is refused: ${said(second)}`);
      expect.equal(await passkeySignIn(h, holder, email), null, "link B's passkey never signs in as the Operator");
    }
    expect.equal(await passkeySignIn(h, victim, email), joined.userId, 'and their own passkey still does');
  },

  'a second staff invitation sets no password on the User who accepted the first': async ({ h, expect }) => {
    const email = `staff-${randomUUID().slice(0, 8)}@example.com`;
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, 'Acme Admin'), P.UsersInvite, { email, role: { builtIn: 'user' } }, 'inviting them to Acme (link A)');
    await h.engine?.settle();
    const [linkA] = (await mailTo(h, mark, email, 1)).map((m) => linkIn(m));
    const between = h.fakes.email.sent.length;
    await done(expect, rest(h, 'Birch Admin', 'Birch'), P.UsersInvite, { email, role: { builtIn: 'user' } }, 'inviting the same email to Birch (link B)');
    await h.engine?.settle();
    const [linkB] = (await mailTo(h, between, email, 1)).map((m) => linkIn(m));
    if (!linkA || !linkB || linkA.token === linkB.token) throw new Error(`two invitation emails with their own links reach ${email}: ${JSON.stringify([linkA, linkB])}`);
    const host = new URL(linkA.url).host;
    const own = `Own-${randomUUID()}`;
    const theirs = `Theirs-${randomUUID()}`;
    const joined = expect.done<{ userId: string }>(await visitorOn(h, host).call('auth.invitations.accept', { token: linkA.token, password: own }), 'the person accepting link A with their password');
    const second = await visitorOn(h, new URL(linkB.url).host, '198.51.100.78').call('auth.invitations.accept', { token: linkB.token, password: theirs });
    expect.ok(!second.ok, `accepting link B for someone who is already a User is refused: ${said(second)}`);
    expect.equal(await passwordSignIn(h, host, email, theirs), null, "link B's password never signs in as the User");
    expect.equal(await passwordSignIn(h, host, email, own), joined.userId, 'and their own password still does');
  },
};

export default checks;
