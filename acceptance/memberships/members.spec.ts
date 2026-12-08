// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { many } from '../_support/steps.ts';
import {
  ADMIN, BIRCH_ADMIN, DAY, KIM, LEE, M, MISSING, PASSWORD, PL, USER, acceptInvite, ada, freeOffer, approvalOf, approve, asKim, asMissing, assistant, call, cast, community, done, emailedLink,
  entitlementsOf, entries, forbidden, grant, home, invited, loggedBy, mailsTo, member, membersOf, mentions, named, offer, openPortal, portalOf, refused, rest, settle,
  signInWith, undo, userId, visitor, without, buyOffer, course, monthly,
} from '../_support/memberships.ts';
import { statusBecomes } from '../_support/payments.ts';

const INVITE = ['memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.list', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send'];
const REMOVE = [...INVITE, 'memberships.members.invite', 'memberships.portal.home', 'memberships.entitlements.list'];

export const uses: BindingFile['uses'] = {
  'memberships.member.add.ac1': INVITE,
  'memberships.member.add.ac2': INVITE,
  'memberships.member.add.ac3': INVITE,
  'memberships.member.add.ac5': [...INVITE, 'memberships.offers.create', 'memberships.offers.publish', 'memberships.communities.create', 'memberships.portal.home'],
  'memberships.member.add.ac6': INVITE,
  'memberships.member.add.ac7': [...INVITE, 'grants.create', 'approvals.get', 'approvals.decide'],
  'memberships.member.add.ac8': [...INVITE, 'activity-log.undo'],
  'memberships.member.remove.ac1': [...REMOVE, 'memberships.offers.create', 'memberships.offers.publish', 'contacts.get'],
  'memberships.member.remove.ac2': REMOVE,
  'memberships.member.remove.ac3': REMOVE,
  'memberships.member.remove.ac5': [...REMOVE, 'grants.create', 'approvals.get', 'approvals.decide'],
  'memberships.member.remove.ac6': [...REMOVE, 'memberships.offers.create', 'memberships.offers.publish', 'activity-log.undo'],
  'memberships.member.remove.ac7': REMOVE,
  'memberships.member.remove.ac4': [...REMOVE, 'memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.checkout.start', 'payments.checkouts.complete', 'payments.subscriptions.cancel'],
};

export default {
  'memberships.member.remove.ac4': async ({ h, expect }) => {
    await openPortal(h, expect);
    const yoga = await course(h, expect, named('Yoga basics'));
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }], monthly(49));
    const bob = await member(h, expect, 'Bob', { open: false });
    await buyOffer(h, expect, bob, gold.id);
    const paying = (await entitlementsOf(h, expect, bob.contact.id)).find((e) => e.offerId === gold.id);
    const subscriptionId = paying?.subscriptionId ?? '';
    expect.ok(subscriptionId !== '', `Bob pays monthly for 'Gold' (${JSON.stringify(paying ?? null).slice(0, 200)})`);
    const removed = await done(expect, rest(h, ADMIN), M.MembersRemove, { contactIds: [bob.contact.id], cancelSubscriptionIds: [subscriptionId] }, "removing Bob with the 'Gold' payment left ticked");
    expect.ok(removed.subscriptions?.some((s) => s.id === subscriptionId && s.cancelled) === true, `the 'Gold' subscription is cancelled with the removal (${JSON.stringify(removed.subscriptions ?? null)})`);
    await statusBecomes(h, expect, subscriptionId, 'cancelled', "Bob's 'Gold' subscription");
    const charges = h.fakes.payments.sent.length;
    await h.clock.advance(32 * DAY);
    await settle(h);
    expect.equal(h.fakes.payments.sent.length, charges, 'no further charge is taken');
    const entry = (await entries(h, subscriptionId)).at(-1);
    expect.ok(entry !== undefined && entry.lines.some((l) => l.recordId === subscriptionId) && JSON.stringify(entry.lines).includes(bob.contact.id), 'and one Activity log entry records both changes');
  },

  'memberships.member.add.ac1': async ({ h, expect }) => {
    await openPortal(h, expect);
    const a = await cast(h, expect, 'Ada Lovelace');
    const mark = h.fakes.email.sent.length;
    const before = (await entries(h, a.id)).length;
    const made = await done(expect, rest(h, USER), M.MembersInvite, { contactIds: [a.id] }, 'Sam inviting Ada');
    expect.equal(made.members.map((m) => [m.contactId, m.status]), [[a.id, 'invited']], 'Ada is made an invited Member');
    await settle(h);
    const mails = mailsTo(h, a.email ?? '', mark);
    const link = emailedLink(h, a.email ?? '', mark);
    expect.ok(mails.length === 1 && link !== null, `one invite email with a link reaches the fake email provider (${mails.length} emails)`);
    expect.ok((await membersOf(h, expect, { status: 'invited' })).some((m) => m.contactId === a.id), 'Ada is listed as an invited Member');
    const logged = (await entries(h, a.id)).slice(before);
    expect.equal(logged.length, 1, 'one Activity log entry');
    await loggedBy(h, expect, a.id, USER, 'the invite');
    const portal = await portalOf(h, expect);
    await done(expect, visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: PASSWORD }, 'Ada opening the link');
    refused(expect, await call(visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? '', newPassword: PASSWORD }), 'unauthenticated', 'the same link a second time: it is single use');
  },
  'memberships.member.add.ac2': async ({ h, expect }) => {
    await openPortal(h, expect);
    const a = await cast(h, expect, 'Ada Lovelace');
    const mark = h.fakes.email.sent.length;
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.MembersInvite, { contactIds: [a.id] }), 'Kim inviting Ada'));
    await settle(h);
    expect.equal(mailsTo(h, a.email ?? '', mark).length, 0, 'no invite is sent');
    expect.ok(!(await membersOf(h, expect, { includeRemoved: true })).some((m) => m.contactId === a.id), 'Ada is no Member');
  },
  'memberships.member.add.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const mark = h.fakes.email.sent.length;
    const again = await done(expect, rest(h, USER), M.MembersInvite, { contactIds: [a.contact.id] }, 'inviting Ada again');
    expect.equal(again.alreadyMembers, [a.contact.id], 'Ada is answered as already a Member: kept, no second Member is made');
    mentions(expect, again.message ?? '', ['Ada', 'already', 'link'], 'the answer says Ada is already a Member and offers to resend her sign-in link');
    await settle(h);
    expect.equal(mailsTo(h, a.contact.email ?? '', mark).length, 0, 'and sends no second invite');
    expect.equal((await membersOf(h, expect)).filter((m) => m.contactId === a.contact.id).length, 1, 'Ada is listed once');
  },
  'memberships.member.add.ac4': async ({ h, expect }) => {
    await openPortal(h, expect);
    const nobody = await done(expect, rest(h, 'Owner of Harbor'), C.ContactCreate, { firstName: 'Nameless', lastName: named('Walk-in') }, 'a Contact with neither an email nor a phone');
    const message = refused(expect, await call(rest(h, USER), M.MembersInvite, { contactIds: [nobody.id] }), 'invalid_input', 'inviting that Contact', 'contactIds');
    mentions(expect, message, ['email', 'phone'], 'the refusal says a Member needs an email or a phone to sign in');
    expect.ok(!(await membersOf(h, expect, { includeRemoved: true })).some((m) => m.contactId === nobody.id), 'nothing is written');
  },
  'memberships.member.add.ac5': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const g = await offer(h, expect, named('Gold'), [{ kind: 'community', id: studio.id }]);
    await openPortal(h, expect);
    const { contact: b, mark } = await invited(h, expect, 'Bob', [g.id]);
    await settle(h);
    expect.equal(mailsTo(h, b.email ?? '', mark).length, 1, 'Bob gets one invite');
    const bob = await acceptInvite(h, expect, b, mark);
    const seen = await home(expect, bob, 'Bob after signing in once');
    expect.ok(seen.offers.some((o) => o.id === g.id) && seen.communities.some((c) => c.id === studio.id), "he sees 'Gold' and 'Studio'");
    expect.equal(mailsTo(h, b.email ?? '', mark).length, 1, 'with no second invite or password');
  },
  'memberships.member.add.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await openPortal(h, expect, {}, 'Birch');
    const z = await cast(h, expect, 'Zygmunt');
    const birch = await membersOf(h, expect, {}, BIRCH_ADMIN, 'Birch');
    expect.ok(!birch.some((m) => m.contactId === a.contact.id), "Ada is not listed in Birch's Members");
    await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), M.MembersInvite, { contactIds: [z.id] }, "Birch's Admin inviting Zygmunt");
    expect.ok((await membersOf(h, expect, {}, BIRCH_ADMIN, 'Birch')).some((m) => m.contactId === z.id), "Zygmunt becomes a Member of Birch's portal");
    expect.ok(!(await membersOf(h, expect, { includeRemoved: true })).some((m) => m.contactId === z.id), "and of Birch's only");
  },
  'memberships.member.add.ac7': async ({ h, expect }) => {
    await openPortal(h, expect);
    const ids = await many(h, expect, 200);
    const { driver } = await assistant(h, expect);
    const mark = h.fakes.email.sent.length;
    const approvalId = approvalOf(expect, await call(driver, M.MembersInvite, { contactIds: ids }), 'the assistant inviting 200');
    const waiting = await done(expect, driver, PL.ApprovalGet, { id: approvalId }, 'polling the approval');
    expect.equal(waiting.status, 'waiting', 'the request waits in Approvals');
    await settle(h);
    expect.equal(h.fakes.email.sent.length, mark, 'nothing is sent while it waits');
    expect.ok(!(await membersOf(h, expect)).some((m) => ids.includes(m.contactId)), 'no Member is made while it waits');
    await approve(h, expect, approvalId, ADMIN);
    expect.done(await driver.call(M.MembersInvite.name, { contactIds: ids }, { approvalId }), 'the approved invite');
    const invited = (await membersOf(h, expect)).filter((m) => ids.includes(m.contactId));
    expect.equal(new Set(invited.map((m) => m.contactId)), new Set(ids), 'exactly the 200 Contacts named in the approval are invited');
  },
  'memberships.member.add.ac8': async ({ h, expect }) => {
    await openPortal(h, expect);
    const { contact: a, mark } = await invited(h, expect);
    await settle(h);
    const link = emailedLink(h, a.email ?? '', mark);
    const sent = mailsTo(h, a.email ?? '', mark).length;
    await undo(h, expect, a.id, USER);
    expect.ok(!(await membersOf(h, expect)).some((m) => m.contactId === a.id), 'Ada is no longer a Member');
    const portal = await portalOf(h, expect);
    refused(expect, await call(visitor(h), M.AuthSignIn, { portal: portal.slug, link: link ?? 'none-none-none', newPassword: PASSWORD }), 'unauthenticated', 'her link stops working');
    expect.equal(mailsTo(h, a.email ?? '', mark).length, sent, 'the email already sent stays sent');
    mentions(expect, h.registry.get(M.MembersInvite.name)?.description ?? '', ['not recalled'], 'and the undo says the email is not recalled');
  },

  'memberships.member.remove.ac1': async ({ h, expect }) => {
    const welcome = await freeOffer(h, expect);
    const a = await ada(h, expect, [welcome.id]);
    await done(expect, a.d, M.PortalHome, {}, 'Ada signed in');
    await done(expect, rest(h, ADMIN), M.MembersRemove, { contactIds: [a.contact.id] }, 'removing Ada');
    expect.ok(!(await call(a.d, M.PortalHome, {})).ok, 'her session ends: her next request is refused');
    const portal = await portalOf(h, expect);
    expect.ok(!(await signInWith(h, portal.slug, a.contact.email ?? '', PASSWORD)).ok, 'she cannot sign in');
    const held = (await entitlementsOf(h, expect, a.contact.id, true)).find((e) => e.offerId === welcome.id);
    expect.ok(held !== undefined && held.status !== 'active' && held.endedAt !== null, `her 'Welcome' entitlement is revoked (${held?.status})`);
    const still = await done(expect, rest(h, 'Owner of Harbor'), C.ContactGet, { id: a.contact.id }, 'reading Ada in Contacts');
    expect.equal(still.id, a.contact.id, 'Ada stays in Contacts');
    expect.ok((await entries(h, a.contact.id)).length > 1, 'with her history');
  },
  'memberships.member.remove.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await asKim(h, without('delete'), async (kim) => forbidden(expect, await call(kim, M.MembersRemove, { contactIds: [a.contact.id] }), 'Kim removing Ada'));
    await done(expect, a.d, M.PortalHome, {}, 'Ada keeps her access');
  },
  'memberships.member.remove.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, ADMIN), M.MembersRemove, { contactIds: [a.contact.id] }, 'removing Ada');
    await h.clock.advance(DAY);
    const mark = (await entries(h, a.contact.id)).length;
    const message = refused(expect, await call(rest(h, ADMIN), M.MembersRemove, { contactIds: [a.contact.id] }), 'not_found', 'removing Ada again through REST');
    mentions(expect, message, ['not a Member'], 'the error says Ada is not a Member');
    expect.equal((await entries(h, a.contact.id)).length, mark, 'nothing changes');
  },
  'memberships.member.remove.ac5': async ({ h, expect }) => {
    await openPortal(h, expect);
    const ids = await many(h, expect, 21);
    await done(expect, rest(h, ADMIN), M.MembersInvite, { contactIds: ids }, 'inviting 21 Members');
    const { driver } = await assistant(h, expect, {}, ADMIN);
    const approvalId = approvalOf(expect, await call(driver, M.MembersRemove, { contactIds: ids }), 'the assistant removing 21');
    expect.equal((await done(expect, driver, PL.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the request waits for a person');
    expect.equal((await membersOf(h, expect)).filter((m) => ids.includes(m.contactId)).length, 21, 'nothing changes while it waits');
    await approve(h, expect, approvalId, ADMIN);
    expect.done(await driver.call(M.MembersRemove.name, { contactIds: ids }, { approvalId }), 'the approved removal');
    expect.equal((await membersOf(h, expect)).filter((m) => ids.includes(m.contactId)).length, 0, 'all 21 lose access');
  },
  'memberships.member.remove.ac6': async ({ h, expect }) => {
    const welcome = await freeOffer(h, expect);
    const a = await ada(h, expect, [welcome.id]);
    await done(expect, rest(h, ADMIN), M.MembersRemove, { contactIds: [a.contact.id] }, 'removing Ada');
    const charges = [h.fakes.payments.sent.length, h.fakes.payments.refunds.length];
    await undo(h, expect, a.contact.id, ADMIN);
    const portal = await portalOf(h, expect);
    expect.done(await signInWith(h, portal.slug, a.contact.email ?? '', PASSWORD), 'Ada signing in again with the same password');
    const held = (await entitlementsOf(h, expect, a.contact.id)).find((e) => e.offerId === welcome.id);
    expect.equal(held?.status, 'active', "she holds 'Welcome' again");
    expect.equal([h.fakes.payments.sent.length, h.fakes.payments.refunds.length], charges, 'the undo charges and refunds nothing');
  },
  'memberships.member.remove.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const lee = rest(h, LEE, 'Birch');
    asMissing(expect, await call(lee, M.MembersRemove, { contactIds: [a.contact.id] }), await call(lee, M.MembersRemove, { contactIds: [MISSING] }), 'Lee removing Ada by her Member id');
    await done(expect, a.d, M.PortalHome, {}, 'Ada keeps her access');
  },
} satisfies Bindings;

void [KIM, grant, member, userId];
