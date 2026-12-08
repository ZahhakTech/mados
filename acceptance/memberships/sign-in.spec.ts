// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { restDriver } from '../../tests/src/drivers.ts';
import * as C from '../contracts/contacts.ts';
import { ident } from '../_support/steps.ts';
import {
  DAY, KIM, M, OWNER, PASSWORD, acceptInvite, ada, bob, call, done, emailedLink, invited, mailsTo, membersOf, mentions, openPortal, portalDriver, portalHost, portalOf, refused,
  rest, settle, signInWith, visitor,
} from '../_support/memberships.ts';

const AUTH = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.links.send', 'conversations.send'];

export const uses: BindingFile['uses'] = {
  'memberships.member.sign-in.ac1': [...AUTH, 'memberships.members.list', 'memberships.portal.home'],
  'memberships.member.sign-in.ac2': AUTH,
  'memberships.member.sign-in.ac3': AUTH,
  'memberships.member.sign-in.ac4': AUTH,
  'memberships.member.sign-in.ac5': AUTH,
  'memberships.member.sign-in.ac6': [...AUTH, 'memberships.portal.home'],
  'memberships.member.sign-in.ac7': [...AUTH, 'contacts.create'],
};

export const pending: BindingFile['pending'] = {
  'memberships.member.sign-in.ac8': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
  'memberships.member.sign-in.ac9': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

async function cedarAda(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], password: string) {
  await openPortal(h, expect, {}, 'Cedar');
  const contact = await done(expect, rest(h, OWNER, 'Cedar'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, 'Ada in Cedar');
  const mark = h.fakes.email.sent.length;
  await done(expect, rest(h, OWNER, 'Cedar'), M.MembersInvite, { contactIds: [contact.id] }, "inviting Ada to Cedar's portal");
  return acceptInvite(h, expect, contact, mark, 'Cedar', password);
}

export default {
  'memberships.member.sign-in.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const portal = await portalOf(h, expect);
    const host = await portalHost(h);
    const other = await h.provider.issue({ host: host.host, clientId: host.clientId, subject: b.subject, audience: [host.clientId, host.audience] });
    const elsewhere = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host.host, subAccountId: null, token: () => Promise.resolve(other.accessToken) });
    await done(expect, elsewhere, M.PortalHome, {}, 'Bob signed in on another device');
    await h.clock.advance(2_000);
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), M.AuthResetPassword, { portal: portal.slug, email: b.contact.email ?? '' }, 'Bob asking for a reset');
    await settle(h);
    const link = emailedLink(h, b.contact.email ?? '', mark);
    expect.ok(link !== null && mailsTo(h, b.contact.email ?? '', mark).length === 1, 'a reset link reached his email');
    const fresh = 'a brand new password 7';
    await done(expect, visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: fresh }, 'Bob setting a new password from the link');
    refused(expect, await call(visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: 'yet another one 9' }), 'unauthenticated', 'the reset link a second time: single use');
    expect.done(await signInWith(h, portal.slug, b.contact.email ?? '', fresh), 'the new password works');
    refused(expect, await signInWith(h, portal.slug, b.contact.email ?? '', PASSWORD), 'unauthenticated', 'the old one does not');
    expect.ok(!(await call(elsewhere, M.PortalHome, {})).ok, "his other sessions end: the other device's token opens nothing");
    const renewed = await h.provider.refresh({ host: host.host, clientId: host.clientId, refreshToken: other.refreshToken });
    expect.equal(renewed, null, 'and its refresh token no longer renews');
  },
  'memberships.member.sign-in.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const portal = await portalOf(h, expect);
    const email = a.contact.email ?? '';
    const stranger = `stranger.${Date.now()}@example.com`;
    const mark = h.fakes.email.sent.length;
    const waitOutSlowDown = () => h.clock.advance(31_000);
    const tenWrong = async (address: string) => {
      const seen: { code: string; message: string }[] = [];
      let wrong = 0;
      for (let tries = 0; wrong < 10 && tries < 40; tries++) {
        const outcome = await signInWith(h, portal.slug, address, 'not the password');
        if (outcome.ok) throw new Error('a wrong password signed in');
        seen.push({ code: outcome.error.code, message: outcome.error.message });
        if (outcome.error.code === 'quota_exceeded') await waitOutSlowDown();
        else wrong++;
      }
      return seen;
    };
    const hers = await tenWrong(email);
    const theirs = await tenWrong(stranger);
    expect.ok(hers.some((o) => o.code === 'quota_exceeded'), 'attempts slow down on the way');
    const paused = await signInWith(h, portal.slug, email, PASSWORD);
    refused(expect, paused, 'quota_exceeded', 'further attempts for that address, even with her password, are paused');
    const pausedStranger = await signInWith(h, portal.slug, stranger, PASSWORD);
    expect.equal(
      [hers.map((o) => `${o.code}: ${o.message}`), paused.ok ? null : paused.error.message],
      [theirs.map((o) => `${o.code}: ${o.message}`), pausedStranger.ok ? null : pausedStranger.error.message],
      "no answer says whether the address belongs to a Member: a stranger's address is answered alike",
    );
    await settle(h);
    expect.ok(mailsTo(h, email, mark).length >= 1, 'Ada gets an email about it');
  },
  'memberships.member.sign-in.ac1': async ({ h, expect }) => {
    await openPortal(h, expect);
    const { contact: a, mark } = await invited(h, expect);
    await settle(h);
    const link = emailedLink(h, a.email ?? '', mark);
    await h.clock.advance(2 * DAY);
    const portal = await portalOf(h, expect);
    const signed = await done(expect, visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: PASSWORD }, 'Ada opening her two-day-old invite and setting a password');
    const { d } = await portalDriver(h, signed.subject);
    const home = await done(expect, d, M.PortalHome, {}, 'Ada landing on her portal home');
    expect.equal(home.member.contactId, a.id, 'she is signed in as herself');
    refused(expect, await call(visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: PASSWORD }), 'unauthenticated', 'the link no longer works');
    const joined = (await membersOf(h, expect)).find((m) => m.contactId === a.id);
    expect.ok(joined?.status === 'active' && joined.joinedAt !== null, 'her Contact shows when she joined');
  },
  'memberships.member.sign-in.ac2': async ({ h, expect }) => {
    const portal = await openPortal(h, expect);
    const staff = h.world.user(KIM).email;
    const theirs = await signInWith(h, portal.slug, staff, PASSWORD);
    const nobody = await signInWith(h, portal.slug, `nobody.${Date.now()}@example.com`, PASSWORD);
    refused(expect, theirs, 'unauthenticated', "Kim signing in to Acme's portal with her staff email");
    expect.equal(theirs, nobody, 'refused exactly as an unknown sign-in');
  },
  'memberships.member.sign-in.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const portal = await portalOf(h, expect);
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), M.AuthMagicLink, { portal: portal.slug, email: a.contact.email ?? '' }, 'Ada asking for a sign-in link');
    await settle(h);
    const link = emailedLink(h, a.contact.email ?? '', mark);
    expect.ok(link !== null, 'the sign-in link reaches her');
    await h.clock.advance(20 * 60_000);
    const message = refused(expect, await call(visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '' }), 'unauthenticated', 'opening it 20 minutes later');
    mentions(expect, message, ['expired', 'new'], 'refused as expired, offering a new one');
  },
  'memberships.member.sign-in.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const birch = await openPortal(h, expect, {}, 'Birch');
    const host = await portalHost(h);
    const intoBirch = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host.host, subAccountId: h.world.subAccount('Birch').id, token: a.token });
    const crossed = await call(intoBirch, M.PortalHome, {});
    expect.ok(!crossed.ok || (crossed.data as { member?: { contactId?: string } }).member?.contactId === a.contact.id, "naming Birch opens no Birch home for her session");
    expect.ok(!crossed.ok || !JSON.stringify(crossed.data).includes(birch.portalId), 'nothing of Birch shows for her session');
    refused(expect, await signInWith(h, birch.slug, a.contact.email ?? '', PASSWORD, 'Birch'), 'unauthenticated', "Birch's portal asks her to sign in: her Acme password opens nothing there");
  },
  'memberships.member.sign-in.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const cedarPassword = 'cedar only password 3';
    await cedarAda(h, expect, cedarPassword);
    const acme = await portalOf(h, expect);
    const cedar = await portalOf(h, expect, 'Cedar');
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), M.AuthResetPassword, { portal: acme.slug, email: a.contact.email ?? '' }, 'Ada asking to reset her Acme password');
    await settle(h);
    const fresh = 'acme new password 5';
    await done(expect, visitor(h), M.AuthSignIn, { portal: acme.slug, link: emailedLink(h, a.contact.email ?? '', mark) ?? '', newPassword: fresh }, 'resetting it');
    expect.done(await signInWith(h, acme.slug, a.contact.email ?? '', fresh), 'Acme accepts its new password');
    refused(expect, await signInWith(h, acme.slug, a.contact.email ?? '', cedarPassword), 'unauthenticated', "Acme refuses Cedar's password");
    expect.done(await signInWith(h, cedar.slug, a.contact.email ?? '', cedarPassword, 'Cedar'), 'Cedar still accepts its own, unchanged password');
    refused(expect, await signInWith(h, cedar.slug, a.contact.email ?? '', fresh, 'Cedar'), 'unauthenticated', "Cedar refuses Acme's new password");
  },
} satisfies Bindings;


