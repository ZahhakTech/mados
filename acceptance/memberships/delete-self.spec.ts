// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import * as PL from '../contracts/platform.ts';
import { ident } from '../_support/steps.ts';
import {
  ADMIN, DAY, HOUR, KIM, M, MISSING, OWNER, PASSWORD, acceptInvite, ada, freeOffer, asKim, bob, buyOffer, call, community, course, done, entitlementsOf, forbidden, home, lackingIn, lastEntry,
  loggedBy, mailsTo, member, membersOf, mentions, monthly, named, offer, openPortal, portalOf, refused, rest, settle, signInWith, visitor,
} from '../_support/memberships.ts';
import { statusBecomes } from '../_support/payments.ts';

const DELETE = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send'];
const ERASURE = [...DELETE, 'memberships.members.delete-self', 'memberships.erasure-requests.file'];

export const uses: BindingFile['uses'] = {
  'memberships.member.delete-self.ac2': [...DELETE, 'memberships.auth.delete-code', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.communities.create', 'memberships.posts.create', 'memberships.posts.list', 'memberships.entitlements.list', 'needs-attention.list'],
  'memberships.member.delete-self.ac4': ERASURE,
  'memberships.member.delete-self.ac5': [...ERASURE, 'contacts.get'],
  'memberships.member.delete-self.ac6': ERASURE,
  'memberships.member.delete-self.ac7': [...DELETE, 'memberships.portal.home'],
  'memberships.member.delete-self.ac8': [...DELETE, 'contacts.create', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.entitlements.list'],
  'memberships.member.delete-self.ac9': [...DELETE, 'activity-log.undo', 'memberships.members.list'],
  'memberships.member.delete-self.ac3': [...DELETE, 'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.checkout.start', 'payments.checkouts.complete', 'memberships.members.delete-self', 'memberships.members.delete-self.preview', 'memberships.entitlements.list'],
};

export const pending: BindingFile['pending'] = {
  'memberships.member.delete-self.ac1': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app; ac2 deletes the same way from the web',
};

function emailedCode(h: Parameters<typeof rest>[0], email: string, mark: number): string | null {
  const mail = [...mailsTo(h, email, mark)].reverse().find((m) => `${m.subject ?? ''}`.toLowerCase().includes('delete'));
  const words = `${mail?.text ?? ''}`.split(/\s+/).filter((w) => /^[A-Za-z0-9_-]{20,}$/.test(w));
  return words.at(-1) ?? null;
}

async function adaDeleted(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const a = await ada(h, expect);
  await done(expect, a.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Ada deleting her portal account');
  await settle(h);
  const request = (await done(expect, rest(h, ADMIN), M.ErasureRequestsList, { status: 'open' }, 'listing the erasure requests')).requests.find((r) => r.contactId === a.contact.id);
  if (!request) throw new Error("no erasure request was filed for Ada's deletion");
  return { a, request };
}

export default {
  'memberships.member.delete-self.ac3': async ({ h, expect }) => {
    await openPortal(h, expect);
    const yoga = await course(h, expect, named('Yoga basics'));
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
    const b = await member(h, expect, 'Bob', { open: false });
    await buyOffer(h, expect, b, gold.id);
    const subscriptionId = (await entitlementsOf(h, expect, b.contact.id)).find((e) => e.offerId === gold.id)?.subscriptionId ?? '';
    expect.ok(subscriptionId !== '', "Bob pays monthly for 'Gold'");
    const preview = await done(expect, b.d, M.MembersDeleteSelfPreview, {}, 'Bob before he confirms');
    expect.ok(preview.ending.some((e) => e.subscriptionId === subscriptionId), `before he confirms, the 'Gold' subscription is listed as ending with the account (${JSON.stringify(preview.ending)})`);
    await done(expect, b.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Bob deleting his portal account');
    await settle(h);
    await statusBecomes(h, expect, subscriptionId, 'cancelled', "Bob's 'Gold' subscription");
    const charges = h.fakes.payments.sent.length;
    await h.clock.advance(32 * DAY);
    await settle(h);
    expect.equal(h.fakes.payments.sent.length, charges, 'afterwards no further charge is taken');
  },
  'memberships.member.delete-self.ac2': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const welcome = await offer(h, expect, named('Welcome'), [{ kind: 'community', id: studio.id }]);
    const a = await ada(h, expect, [welcome.id]);
    const channel = studio.channels[0]?.id ?? MISSING;
    const posts = [];
    for (const body of ['Hello everyone', 'Loving the classes']) posts.push(await done(expect, a.d, M.PostsCreate, { channelId: channel, body, acceptTerms: true }, `Ada posting '${body}'`));
    const portal = await portalOf(h, expect);
    const email = a.contact.email ?? '';
    const mark = h.fakes.email.sent.length;
    await done(expect, visitor(h), M.AuthDeleteCode, { portal: portal.slug, email }, "Ada, signed out, asking for a deletion code from the Brand's link");
    await settle(h);
    const code = emailedCode(h, email, mark);
    expect.ok(code !== null, 'a one-time code reaches her email');
    const deleted = await done(expect, visitor(h), M.MembersDeleteSelf, { portal: portal.slug, email, code: code ?? '' }, 'confirming the deletion with the code');
    expect.ok(deleted.kept.length > 0, 'the answer says what Acme keeps and why');
    await settle(h);
    refused(expect, await signInWith(h, portal.slug, email, PASSWORD), 'unauthenticated', 'her sign-in is gone');
    expect.ok(!(await call(a.d, M.PortalHome, {})).ok, 'her session ends');
    expect.ok((await entitlementsOf(h, expect, a.contact.id)).every((e) => e.offerId !== welcome.id), 'her entitlement is gone');
    const left = (await done(expect, rest(h, ADMIN), M.PostsList, { channelId: channel }, 'reading the channel')).posts;
    expect.ok(posts.every((p) => !left.some((l) => l.id === p.id && l.status === 'visible')), 'both posts are gone');
    const attention = JSON.stringify(await done(expect, rest(h, ADMIN), PL.NeedsAttentionList, {}, "reading Acme's Needs attention")).toLowerCase();
    expect.ok(attention.includes('erasure') || attention.includes(a.contact.id), "Acme's Needs attention shows an erasure request for Ada");
    expect.ok(mailsTo(h, email, mark).some((m) => `${m.subject ?? ''} ${m.text ?? ''}`.toLowerCase().includes('deleted')), 'she gets an email confirming it');
  },
  'memberships.member.delete-self.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await done(expect, b.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Bob deleting his portal account');
    await settle(h);
    const request = (await done(expect, rest(h, ADMIN), M.ErasureRequestsList, { status: 'open' }, 'listing the requests')).requests.find((r) => r.contactId === b.contact.id);
    expect.ok(request !== undefined, 'an erasure request for Bob is open');
    refused(expect, await call(rest(h, ADMIN), M.ErasureRequestsDecide, { id: request?.id ?? MISSING, action: 'decline' }), 'invalid_input', 'declining it without a reason', 'reason');
    expect.equal((await done(expect, rest(h, ADMIN), M.ErasureRequestsList, {}, 'listing again')).requests.find((r) => r.id === request?.id)?.status, 'open', 'the request stays open');
    const mark = h.fakes.email.sent.length;
    const reason = 'Invoices must be kept for seven years.';
    await done(expect, rest(h, ADMIN), M.ErasureRequestsDecide, { id: request?.id ?? MISSING, action: 'decline', reason }, 'declining it with a reason');
    const after = (await done(expect, rest(h, ADMIN), M.ErasureRequestsList, {}, 'listing again')).requests.find((r) => r.id === request?.id);
    expect.equal([after?.status, after?.reason], ['declined', reason], 'the reason is recorded');
    await settle(h);
    expect.ok(mailsTo(h, b.contact.email ?? '', mark).some((m) => `${m.text ?? ''} ${m.html ?? ''}`.includes('seven years')), 'and sent to Bob');
  },
  'memberships.member.delete-self.ac4': async ({ h, expect }) => {
    const { request } = await adaDeleted(h, expect);
    await asKim(h, lackingIn('contacts', 'delete'), async (kim) => forbidden(expect, await call(kim, M.ErasureRequestsDecide, { id: request.id, action: 'complete' }), 'Kim completing the erasure request'));
    const still = (await done(expect, rest(h, ADMIN), M.ErasureRequestsList, {}, 'listing the requests')).requests.find((r) => r.id === request.id);
    expect.equal(still?.status, 'open', 'the request stays open');
  },
  'memberships.member.delete-self.ac5': async ({ h, expect }) => {
    const { a, request } = await adaDeleted(h, expect);
    const decided = await done(expect, rest(h, ADMIN), M.ErasureRequestsDecide, { id: request.id, action: 'complete' }, 'the Admin completing it');
    expect.equal(decided.status, 'completed', 'the request closes');
    refused(expect, await call(rest(h, OWNER), C.ContactGet, { id: a.contact.id }), 'not_found', 'Ada is erased as a Contact');
    await loggedBy(h, expect, request.id, ADMIN, 'completing the request');
  },
  'memberships.member.delete-self.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    refused(expect, await call(a.d, M.MembersDeleteSelf, { password: 'not my password' }), 'unauthenticated', 'Ada confirming the deletion with a wrong password');
    await home(expect, a, 'nothing is deleted: her portal still opens');
    expect.ok((await membersOf(h, expect)).some((m) => m.contactId === a.contact.id), 'she is still a Member');
  },
  'memberships.member.delete-self.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await openPortal(h, expect, {}, 'Cedar');
    const cedarWelcome = await freeOffer(h, expect, 'Cedar welcome', 'Cedar');
    const cedarContact = await done(expect, rest(h, OWNER, 'Cedar'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, 'Ada in Cedar');
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, OWNER, 'Cedar'), M.MembersInvite, { contactIds: [cedarContact.id], offerIds: [cedarWelcome.id] }, "inviting Ada to Cedar's portal");
    const cedarPassword = 'cedar only password 3';
    const cedarAda = await acceptInvite(h, expect, cedarContact, mark, 'Cedar', cedarPassword);
    await done(expect, a.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Ada deleting her Acme portal account');
    const cedar = await portalOf(h, expect, 'Cedar');
    expect.done(await signInWith(h, cedar.slug, cedarContact.email ?? '', cedarPassword, 'Cedar'), 'the Cedar sign-in still works');
    await home(expect, cedarAda, 'the Cedar account still opens');
    const held = (await done(expect, rest(h, OWNER, 'Cedar'), M.EntitlementsList, { contactId: cedarContact.id }, "reading Ada's Cedar entitlements")).entitlements;
    expect.ok(held.some((e) => e.offerId === cedarWelcome.id && e.status === 'active'), 'and its entitlements are untouched');
  },
  'memberships.member.delete-self.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, a.d, M.MembersDeleteSelf, { password: PASSWORD }, 'Ada deleting her portal account');
    await h.clock.advance(HOUR);
    const deletion = await lastEntry(h, a.contact.id);
    const message = refused(expect, await call(rest(h, ADMIN), PL.ActivityUndo, { entryId: deletion.id }), 'invalid_input', "the Admin trying to restore Ada's portal account", 'entryId');
    mentions(expect, message, ['cannot be undone'], "the tool says a Member's own deletion cannot be undone by staff");
    const again = await done(expect, rest(h, ADMIN), M.MembersInvite, { contactIds: [a.contact.id] }, 'inviting Ada again');
    expect.equal(again.members.map((m) => [m.contactId, m.status]), [[a.contact.id, 'invited']], 'Ada can be invited again as a new Member');
  },
} satisfies Bindings;

void KIM;



