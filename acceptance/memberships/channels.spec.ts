// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { many } from '../_support/steps.ts';
import {
  ADMIN, KIM, M, MISSING, P, USER, approvalOf, approve, asKim, asMissing, assistant, buyOffer, call, community, course, done, forbidden, member, mentions, named, offer, openPortal, refused, rest, settle, undo,
  usd, without, type SignedIn,
} from '../_support/memberships.ts';
import * as C from '../contracts/contacts.ts';

const BASE = ['memberships.communities.create', 'memberships.channels.create', 'memberships.channels.update', 'memberships.channels.delete'];
const MEMBER = [
  ...BASE, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.join', 'memberships.communities.open', 'memberships.posts.create', 'memberships.posts.list',
];

const PRO = ['memberships.offers.create', 'memberships.offers.publish', 'memberships.offers.update', 'memberships.courses.create', 'memberships.courses.publish'];

export const uses: BindingFile['uses'] = {
  'memberships.community.channel.ac1': MEMBER,
  'memberships.community.channel.ac2': [...MEMBER, 'memberships.comments.create'],
  'memberships.community.channel.ac3': BASE,
  'memberships.community.channel.ac4': BASE,
  'memberships.community.channel.ac5': [...BASE, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.entitlements.grant', 'memberships.posts.list', 'grants.create', 'approvals.decide', 'records.bulk.start', 'contacts.get'],
  'memberships.community.channel.ac7': [...BASE, 'memberships.posts.create', 'memberships.posts.list', 'activity-log.undo'],
  'memberships.community.premium-channel.ac1': [...MEMBER, 'memberships.offers.create', 'memberships.offers.publish', 'memberships.offers.update', 'memberships.courses.create', 'memberships.courses.publish'],
  'memberships.community.premium-channel.ac2': [...MEMBER, 'memberships.offers.create', 'memberships.offers.publish', 'memberships.offers.update', 'memberships.courses.create', 'memberships.courses.publish'],
  'memberships.community.premium-channel.ac3': [...BASE, 'memberships.offers.create'],
  'memberships.community.premium-channel.ac5': [...MEMBER, ...PRO, 'memberships.checkout.start', 'payments.checkouts.complete'],
  'memberships.community.premium-channel.ac6': [...MEMBER, ...PRO, 'memberships.checkout.start', 'payments.checkouts.complete', 'payments.refunds.create'],
};

export const pending: BindingFile['pending'] = {
  'memberships.community.channel.ac6': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
  'memberships.community.premium-channel.ac4': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

async function studio(h: Harness, expect: Expect, names: readonly string[]) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members };
}

async function proOnSale(h: Harness, expect: Expect) {
  await openPortal(h, expect);
  const { group, members } = await studio(h, expect, ['Cy']);
  const [cy] = members as [SignedIn];
  const masterclass = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Masterclass', description: 'Deep dives each week' }, "adding 'Masterclass'");
  const extra = await course(h, expect, named('Pro extras'), ['One']);
  const pro = await offer(h, expect, named('Pro'), [{ kind: 'course', id: extra.id }], { plans: [{ amount: usd(99) }] });
  await done(expect, rest(h, USER), M.OffersUpdate, { id: pro.id, items: [{ kind: 'course', id: extra.id }, { kind: 'channel', id: masterclass.id }] }, "adding 'Masterclass' to 'Pro'");
  await done(expect, rest(h, USER), M.ChannelsUpdate, { id: masterclass.id, premium: true }, "making 'Masterclass' premium");
  const post = await done(expect, rest(h, USER), M.PostsCreate, { channelId: masterclass.id, body: 'Masterclass one: the spine' }, "an earlier 'Masterclass' post");
  return { group, cy, masterclass, pro, post };
}

const reads = async (m: SignedIn, channelId: string, postId: string) => {
  const listed = await call(m.d, M.PostsList, { channelId });
  return listed.ok && JSON.stringify(listed.data).includes(postId);
};

const channelsSeen = async (expect: Expect, m: SignedIn, groupId: string) => (await done(expect, m.d, M.CommunitiesOpen, { id: groupId }, 'opening Studio')).channels.map((c) => c.id);

export default {
  'memberships.community.channel.ac5': async ({ h, expect }) => {
    await openPortal(h, expect);
    const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    const news = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'News', kind: 'announcement' }, "the announcement channel 'News'");
    const pass = await offer(h, expect, named('Studio pass'), [{ kind: 'community', id: group.id }]);
    const ids = await many(h, expect, 25);
    await done(expect, rest(h, USER), M.EntitlementsGrant, { offerId: pass.id, contactIds: ids }, "opening 'Studio' to 25 Members");
    await settle(h);
    const { driver } = await assistant(h, expect);
    const input = { channelId: news.id, body: 'New classes in May\nThe schedule is in the portal.', email: true };
    const mark = h.fakes.email.sent.length;
    const approvalId = approvalOf(expect, await call(driver, M.PostsCreate, input), "the assistant posting in 'News' and emailing every Member");
    await settle(h);
    const announced = () => h.fakes.email.sent.slice(mark).filter((m) => `${m.subject ?? ''} ${m.text ?? ''}`.includes('New classes in May'));
    expect.ok(!(await done(expect, rest(h, USER), M.PostsList, { channelId: news.id }, "reading 'News'")).posts.some((p) => p.body.startsWith('New classes in May')), 'the post waits for a person');
    expect.equal(announced().length, 0, 'and so do the emails');
    await approve(h, expect, approvalId);
    expect.done(await call(driver, M.PostsCreate, input, { approvalId }), 'the approved post');
    await settle(h);
    const named_ = new Set<string>();
    for (const id of ids) named_.add(((await done(expect, rest(h, USER), C.ContactGet, { id }, 'reading a Member')).email ?? '').toLowerCase());
    const to = announced().flatMap((m) => m.to.map((t) => t.toLowerCase()));
    expect.equal([to.length, new Set(to).size], [25, 25], 'once approved, each Member is emailed once');
    expect.ok(to.every((t) => named_.has(t)), 'exactly the Members named');
  },
  'memberships.community.channel.ac1': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace', 'Bob', 'Cy']);
    const [ada, bob, cy] = members as [SignedIn, SignedIn, SignedIn];
    const coaches = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Coaches', kind: 'private', memberIds: [ada.contact.id, bob.contact.id] }, "adding the private channel 'Coaches' for Ada and Bob");
    const post = await done(expect, ada.d, M.PostsCreate, { channelId: coaches.id, body: 'Coaches only: plan for May', acceptTerms: true }, "Ada posting in 'Coaches'");
    for (const m of [ada, bob]) expect.ok((await channelsSeen(expect, m, group.id)).includes(coaches.id), `${m.contact.firstName} sees 'Coaches'`);
    expect.ok(!(await channelsSeen(expect, cy, group.id)).includes(coaches.id), "Cy cannot find 'Coaches'");
    const theirs = await call(cy.d, M.PostsList, { channelId: coaches.id });
    expect.ok(!theirs.ok || !JSON.stringify(theirs.data).includes(post.id), 'nor its posts');
    void theirs;
  },
  'memberships.community.channel.ac2': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Cy']);
    const [cy] = members as [SignedIn];
    const news = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'News', kind: 'announcement' }, "adding the announcement channel 'News'");
    const hosts = await done(expect, rest(h, USER), M.PostsCreate, { channelId: news.id, body: 'New classes in May' }, "Sam posting in 'News'");
    const message = refused(expect, await call(cy.d, M.PostsCreate, { channelId: news.id, body: 'Me too!', acceptTerms: true }), 'forbidden', "Cy posting in 'News'");
    mentions(expect, message, ['host'], 'only hosts post there');
    await done(expect, cy.d, M.CommentsCreate, { postId: hosts.id, body: 'Great news', acceptTerms: true }, "Cy commenting on the host's post");
  },
  'memberships.community.channel.ac3': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio');
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.ChannelsCreate, { communityId: group.id, name: 'Tips' }), "Kim adding a channel to 'Studio'"));
    const after = await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, "reading 'Studio'");
    expect.equal(after.channels.length, group.channels.length, 'nothing changes');
  },
  'memberships.community.channel.ac4': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio');
    expect.equal(group.channels.length, 1, "'Studio' has only its first channel");
    const only = group.channels[0]?.id ?? MISSING;
    const message = refused(expect, await call(rest(h, USER), M.ChannelsDelete, { id: only }), 'invalid_input', 'deleting it');
    mentions(expect, message, ['channel'], 'a group needs at least one channel');
  },
  'memberships.community.channel.ac7': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio');
    const tips = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Tips' }, "adding 'Tips'");
    const post = await done(expect, rest(h, USER), M.PostsCreate, { channelId: tips.id, body: 'Tip one: breathe' }, "a post in 'Tips'");
    await done(expect, rest(h, USER), M.ChannelsDelete, { id: tips.id }, "deleting 'Tips'");
    await undo(h, expect, tips.id);
    const back = await done(expect, rest(h, USER), M.CommunitiesGet, { id: group.id }, "reading 'Studio'");
    expect.ok(back.channels.some((c) => c.id === tips.id), "'Tips' is back");
    const posts = (await done(expect, rest(h, USER), M.PostsList, { channelId: tips.id }, "reading 'Tips'")).posts;
    expect.ok(posts.some((p) => p.id === post.id), 'with its posts');
  },
  'memberships.community.premium-channel.ac5': async ({ h, expect }) => {
    const { cy, masterclass, pro, post } = await proOnSale(h, expect);
    expect.ok(!(await reads(cy, masterclass.id, post.id)), "Cy cannot read 'Masterclass' before buying");
    await buyOffer(h, expect, cy, pro.id);
    expect.ok(await reads(cy, masterclass.id, post.id), "having bought 'Pro' on the web, 'Masterclass' opens for her at once, with its earlier posts");
  },
  'memberships.community.premium-channel.ac6': async ({ h, expect }) => {
    const { group, cy, masterclass, pro, post } = await proOnSale(h, expect);
    const { paid } = await buyOffer(h, expect, cy, pro.id);
    expect.ok(await reads(cy, masterclass.id, post.id), "Cy reads 'Masterclass'");
    await done(expect, rest(h, ADMIN), P.RefundCreate, { paymentId: paid.payment?.id ?? MISSING }, 'refunding her purchase in full');
    await settle(h);
    expect.ok(!(await reads(cy, masterclass.id, post.id)), "'Masterclass' closes for Cy at once");
    const seen = (await done(expect, cy.d, M.CommunitiesOpen, { id: group.id }, "Cy opening 'Studio'")).channels.find((c) => c.id === masterclass.id);
    expect.ok(seen === undefined || seen.locked, "and shows locked");
  },
  'memberships.community.premium-channel.ac1': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Ada Lovelace', 'Cy']);
    const [ada, cy] = members as [SignedIn, SignedIn];
    const masterclass = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Masterclass', description: 'Deep dives each week' }, "adding 'Masterclass'");
    const extra = await course(h, expect, named('Pro extras'), ['One']);
    const pro = await offer(h, expect, named('Pro'), [{ kind: 'course', id: extra.id }]);
    await done(expect, rest(h, USER), M.OffersUpdate, { id: pro.id, items: [{ kind: 'course', id: extra.id }, { kind: 'channel', id: masterclass.id }] }, "adding 'Masterclass' to 'Pro'");
    await done(expect, rest(h, USER), M.ChannelsUpdate, { id: masterclass.id, premium: true }, "making 'Masterclass' premium");
    const post = await done(expect, rest(h, USER), M.PostsCreate, { channelId: masterclass.id, body: 'Masterclass one: the spine' }, "a 'Masterclass' post");
    await done(expect, rest(h, USER), M.EntitlementsGrant, { offerId: pro.id, contactIds: [ada.contact.id] }, "granting Ada 'Pro'");
    expect.ok(JSON.stringify((await done(expect, ada.d, M.PostsList, { channelId: masterclass.id }, "Ada reading 'Masterclass'")).posts).includes(post.id), "Ada, holding 'Pro', sees its posts");
    const seen = (await done(expect, cy.d, M.CommunitiesOpen, { id: group.id }, "Cy opening 'Studio'")).channels.find((c) => c.id === masterclass.id);
    expect.ok(seen !== undefined && seen.locked, "Cy sees 'Masterclass' by name, locked");
    const hers = await call(cy.d, M.PostsList, { channelId: masterclass.id });
    expect.ok(!hers.ok || !JSON.stringify(hers.data).includes(post.id), 'and none of its posts');
  },
  'memberships.community.premium-channel.ac2': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Cy']);
    const [cy] = members as [SignedIn];
    const masterclass = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Masterclass' }, "adding 'Masterclass'");
    const extra = await course(h, expect, named('Pro extras'), ['One']);
    const pro = await offer(h, expect, named('Pro'), [{ kind: 'course', id: extra.id }, { kind: 'channel', id: masterclass.id }]);
    await done(expect, rest(h, USER), M.ChannelsUpdate, { id: masterclass.id, premium: true }, "making 'Masterclass' premium");
    const post = await done(expect, rest(h, USER), M.PostsCreate, { channelId: masterclass.id, body: 'Secret technique' }, "a 'Masterclass' post");
    const opened = await call(cy.d, M.CommentsCreate, { postId: post.id, body: 'hi', acceptTerms: true });
    asMissing(expect, opened, await call(cy.d, M.CommentsCreate, { postId: MISSING, body: 'hi', acceptTerms: true }), "Cy reaching a 'Masterclass' post by its link");
    expect.ok(!JSON.stringify(opened).includes('Secret technique'), 'nothing of the post shows');
    void pro;
  },
  'memberships.community.premium-channel.ac3': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio');
    const masterclass = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Masterclass' }, "adding 'Masterclass'");
    const message = refused(expect, await call(rest(h, USER), M.ChannelsUpdate, { id: masterclass.id, premium: true }), 'invalid_input', "making 'Masterclass' premium while no published Offer holds it");
    mentions(expect, message, ['Offer'], 'a premium channel must be in a published Offer');
  },
} satisfies Bindings;

void KIM;
