// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, KIM, M, MISSING, USER, asKim, asMissing, call, community, done, entries, forbidden, loggedBy, mailsTo, member, mentions, named, refused, rest, settle, userId, without,
} from '../_support/memberships.ts';

const BASE = ['memberships.communities.create', 'memberships.communities.get', 'memberships.communities.list'];
const MEMBER = [
  ...BASE, 'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.open', 'memberships.communities.join',
];

export const uses: BindingFile['uses'] = {
  'memberships.community.create.ac1': MEMBER,
  'memberships.community.create.ac2': BASE,
  'memberships.community.create.ac4': [...MEMBER, 'memberships.communities.update', 'memberships.communities.members'],
  'memberships.community.create.ac5': [...MEMBER, 'memberships.communities.update', 'memberships.communities.members', 'memberships.join-requests.decide'],
  'memberships.community.create.ac6': [...MEMBER, 'memberships.communities.update', 'memberships.posts.create', 'memberships.posts.list', 'memberships.communities.leave'],
  'memberships.community.create.ac7': [...BASE, 'memberships.communities.update'],
  'memberships.community.create.ac8': BASE,
  'memberships.community.create.ac9': MEMBER,
};

async function askable(h: Parameters<typeof community>[0], expect: Parameters<typeof community>[1], question: string) {
  const studio = await community(h, expect, 'Studio', { joinPolicy: 'request', questions: [question] });
  await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: studio.id, listed: true }, "listing 'Studio' in the portal");
  return studio;
}

export default {
  'memberships.community.create.ac5': async ({ h, expect }) => {
    const studio = await askable(h, expect, 'Why do you want to join?');
    const bob = await member(h, expect, 'Bob');
    await done(expect, bob.d, M.CommunitiesJoin, { id: studio.id, answers: ['To practise.'] }, "Bob asking to join 'Studio'");
    const mark = h.fakes.email.sent.length;
    await done(expect, rest(h, USER), M.JoinRequestsDecide, { communityId: studio.id, contactId: bob.contact.id, approve: true }, 'approving his request');
    expect.ok((await call(bob.d, M.CommunitiesOpen, { id: studio.id })).ok, "Bob sees 'Studio' at once");
    await settle(h);
    expect.equal(mailsTo(h, bob.contact.email ?? '', mark).length, 1, 'and gets one email about it');
  },
  'memberships.community.create.ac1': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const studio = await community(h, expect, 'Studio');
    expect.equal([studio.listed, studio.joinPolicy], [false, 'invite'], "'Studio' starts private: not listed, joined only by invite");
    const join = await call(ada.d, M.CommunitiesJoin, { id: studio.id });
    asMissing(expect, join, await call(ada.d, M.CommunitiesJoin, { id: MISSING }), "Ada asking to join 'Studio'");
    asMissing(expect, await call(ada.d, M.CommunitiesOpen, { id: studio.id }), await call(ada.d, M.CommunitiesOpen, { id: MISSING }), "Ada opening 'Studio'");
    expect.equal((await entries(h, studio.id)).length, 1, 'one Activity log entry');
    await loggedBy(h, expect, studio.id, USER, "making 'Studio'");
  },
  'memberships.community.create.ac2': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, USER), M.CommunitiesList, {}, 'listing the communities')).communities.length;
    await asKim(h, without('create'), async (kim) => forbidden(expect, await call(kim, M.CommunitiesCreate, { name: named('Studio') }), 'Kim making a community'));
    expect.equal((await done(expect, rest(h, USER), M.CommunitiesList, {}, 'listing them again')).communities.length, before, 'nothing is written');
  },
  'memberships.community.create.ac3': async ({ h, expect }) => {
    const name = named('Studio');
    await done(expect, rest(h, USER), M.CommunitiesCreate, { name }, `making '${name}'`);
    const before = (await done(expect, rest(h, USER), M.CommunitiesList, {}, 'listing the communities')).communities.length;
    const message = refused(expect, await call(rest(h, USER), M.CommunitiesCreate, { name }), 'invalid_input', `making another '${name}'`, 'name');
    mentions(expect, message, ['taken'], 'the error says the name is taken in this portal');
    expect.equal((await done(expect, rest(h, USER), M.CommunitiesList, {}, 'listing them again')).communities.length, before, 'nothing is written');
  },
  'memberships.community.create.ac4': async ({ h, expect }) => {
    const question = 'Why do you want to join?';
    const studio = await askable(h, expect, question);
    const bob = await member(h, expect, 'Bob');
    const asked = await done(expect, bob.d, M.CommunitiesJoin, { id: studio.id, answers: ['To practise every week.'] }, "Bob asking to join 'Studio'");
    expect.equal(asked.status, 'requested', 'his request waits');
    const requests = (await done(expect, rest(h, USER), M.CommunitiesMembers, { id: studio.id, status: 'requested' }, "reading 'Studio''s join requests")).members;
    const his = requests.find((r) => r.contactId === bob.contact.id);
    expect.equal(his?.answers, [{ question, answer: 'To practise every week.' }], 'his request and answer appear');
    asMissing(expect, await call(bob.d, M.CommunitiesOpen, { id: studio.id }), await call(bob.d, M.CommunitiesOpen, { id: MISSING }), 'and he sees no posts yet');
  },
  'memberships.community.create.ac6': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    const ada = await member(h, expect);
    await done(expect, ada.d, M.CommunitiesJoin, { id: studio.id }, "Ada joining 'Studio'");
    const channel = studio.channels[0]?.id ?? MISSING;
    const posts: { id: string }[] = [];
    for (const body of ['Hello everyone', 'Loving the classes']) posts.push(await done(expect, ada.d, M.PostsCreate, { channelId: channel, body, acceptTerms: true }, `Ada posting '${body}'`));
    await done(expect, ada.d, M.CommunitiesLeave, { id: studio.id }, "Ada leaving 'Studio'");
    asMissing(expect, await call(ada.d, M.CommunitiesOpen, { id: studio.id }), await call(ada.d, M.CommunitiesOpen, { id: MISSING }), 'she loses access at once');
    const left = (await done(expect, rest(h, USER), M.PostsList, { channelId: channel }, 'reading the channel')).posts;
    expect.ok(posts.every((p) => left.some((l) => l.id === p.id && l.status === 'visible')), 'her posts stay');
    expect.ok(left.filter((l) => posts.some((p) => p.id === l.id)).every((l) => JSON.stringify(l).includes(ada.contact.id) || JSON.stringify(l).includes('Ada')), 'under her name');
    expect.ok((await call(ada.d, M.CommunitiesJoin, { id: studio.id })).ok, 'she can ask to join again');
  },
  'memberships.community.create.ac7': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio', {}, KIM);
    expect.equal(studio.ownerId, userId(h, KIM), "Kim owns 'Studio'");
    forbidden(expect, await call(rest(h, USER), M.CommunitiesUpdate, { id: studio.id, ownerId: userId(h, USER) }), "Sam making himself the owner of 'Studio'");
    expect.equal((await done(expect, rest(h, USER), M.CommunitiesGet, { id: studio.id }, "reading 'Studio'")).ownerId, userId(h, KIM), 'Kim stays the owner');
  },
  'memberships.community.create.ac8': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.CommunitiesGet, { id: studio.id }), await call(birch, M.CommunitiesGet, { id: MISSING }), "Birch's Admin opening 'Studio' by its id");
  },
  'memberships.community.create.ac9': async ({ h, expect }) => {
    const studio = await community(h, expect, 'Studio');
    const ada = await member(h, expect);
    asMissing(expect, await call(ada.d, M.CommunitiesOpen, { id: studio.id }), await call(ada.d, M.CommunitiesOpen, { id: MISSING }), "Ada opening the private 'Studio' by its address");
  },
} satisfies Bindings;

