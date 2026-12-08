// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { attention } from '../_support/money.ts';
import {
  ADMIN, KIM, M, PL, USER, asKim, call, community, course, done, forbidden, lessonsOf, member, mentions, named, refused, rest, userId, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join', 'memberships.welcome.update', 'memberships.onboarding.get', 'memberships.dms.list',
];

export const uses: BindingFile['uses'] = {
  'memberships.community.welcome.ac1': [...BASE, 'memberships.communities.update', 'memberships.join-requests.decide', 'memberships.posts.create', 'memberships.courses.create', 'memberships.courses.publish'],
  'memberships.community.welcome.ac2': [...BASE],
  'memberships.community.welcome.ac3': [...BASE],
  'memberships.community.welcome.ac4': [...BASE, 'memberships.communities.update', 'memberships.join-requests.decide', 'memberships.communities.leave'],
  'memberships.community.welcome.ac5': [...BASE, 'memberships.communities.update', 'users.remove', 'needs-attention.list'],
};

const WELCOME = 'Welcome to Studio! Introduce yourself in the main channel.';

async function askable(h: Harness, expect: Expect) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'request', questions: ['Why do you want to join?'] });
  await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, listed: true }, "listing 'Studio' in the portal");
  return group;
}

async function approved(h: Harness, expect: Expect, m: SignedIn, groupId: string, what: string) {
  await done(expect, m.d, M.CommunitiesJoin, { id: groupId, answers: ['To practise.'] }, `${what}: asking to join 'Studio'`);
  await done(expect, rest(h, USER), M.JoinRequestsDecide, { communityId: groupId, contactId: m.contact.id, approve: true }, `${what}: approving the request`);
}

const fromUser = async (expect: Expect, m: SignedIn, user: string) => (await done(expect, m.d, M.DmsList, {}, `${m.contact.firstName ?? 'the Member'}'s messages`)).messages.filter((d) => d.from.kind === 'user' && d.from.id === user);

export default {
  'memberships.community.welcome.ac5': async ({ h, expect }) => {
    const make = h.makers['user'];
    if (!make) throw new Error('the harness has no user maker');
    const acme = h.world.subAccount('Acme').id;
    const host = await make({ tool: 'memberships.welcome.update', field: 'hostId', fakes: h.fakes, subAccountId: acme, made: {}, call: () => Promise.reject(new Error('unused')) });
    const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, ownerId: userId(h, USER) }, "Sam owning 'Studio'");
    await done(expect, rest(h, USER), M.WelcomeUpdate, { communityId: group.id, on: true, message: WELCOME, hostId: host }, "'Studio' welcoming from its host");
    await done(expect, h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest'), PL.UsersRemove, { userId: host }, 'the welcome host leaving Acme');
    const cy = await member(h, expect, 'Cy');
    await done(expect, cy.d, M.CommunitiesJoin, { id: group.id }, "Cy joining 'Studio'");
    expect.equal((await fromUser(expect, cy, userId(h, USER))).map((d) => d.body), [WELCOME], 'the welcome message comes from Sam');
    mentions(expect, await attention(h, ADMIN, 'Acme'), ['host'], 'Needs attention asks an Admin to pick a new host');
  },
  'memberships.community.welcome.ac1': async ({ h, expect }) => {
    const yoga = await course(h, expect, named('Yoga basics'), ['Lesson one']);
    const group = await askable(h, expect);
    const lessonOne = lessonsOf(yoga)[0]?.id ?? '';
    await done(expect, rest(h, USER), M.WelcomeUpdate, {
      communityId: group.id,
      on: true,
      message: WELCOME,
      hostId: userId(h, KIM),
      steps: [{ id: 'intro', label: 'Introduce yourself', kind: 'introduce' }, { id: 'lesson', label: 'Watch lesson one', kind: 'lesson', lessonId: lessonOne }],
    }, "'Studio' welcoming from Kim with two steps");
    const bob = await member(h, expect, 'Bob');
    await approved(h, expect, bob, group.id, 'Bob');
    const welcomes = await fromUser(expect, bob, userId(h, KIM));
    expect.equal(welcomes.map((d) => d.body), [WELCOME], 'Bob gets one direct message from Kim');
    const steps = (await done(expect, bob.d, M.OnboardingGet, { communityId: group.id }, 'Bob opening his steps')).steps;
    expect.equal(steps.map((s) => [s.label, s.done]), [['Introduce yourself', false], ['Watch lesson one', false]], 'he sees both steps');
    await done(expect, bob.d, M.PostsCreate, { channelId: group.channels[0]?.id ?? '', body: 'Hi all, I am Bob and I love yoga', acceptTerms: true }, 'Bob posting an introduction');
    const after = (await done(expect, bob.d, M.OnboardingGet, { communityId: group.id }, 'Bob opening his steps again')).steps;
    expect.equal(after.map((s) => s.done), [true, false], 'posting an introduction ticks the first');
  },
  'memberships.community.welcome.ac2': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.WelcomeUpdate, { communityId: group.id, on: true, message: WELCOME }), 'Kim adding a welcome message'));
    const shown = await done(expect, rest(h, USER), M.OnboardingGet, { communityId: group.id }, "reading 'Studio' onboarding");
    expect.equal(shown.steps.length, 0, 'nothing changes');
  },
  'memberships.community.welcome.ac3': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    const message = refused(expect, await call(rest(h, USER), M.WelcomeUpdate, { communityId: group.id, on: true, message: '' }), 'invalid_input', 'turning on a welcome with no text', 'message');
    mentions(expect, message, ['empty'], 'saying the message is empty');
  },
  'memberships.community.welcome.ac4': async ({ h, expect }) => {
    const group = await askable(h, expect);
    await done(expect, rest(h, USER), M.WelcomeUpdate, { communityId: group.id, on: true, message: WELCOME, hostId: userId(h, USER) }, "'Studio' welcoming from Sam");
    const bob = await member(h, expect, 'Bob');
    await approved(h, expect, bob, group.id, 'Bob');
    await done(expect, bob.d, M.CommunitiesLeave, { id: group.id }, "Bob leaving 'Studio'");
    await approved(h, expect, bob, group.id, 'Bob again');
    await done(expect, bob.d, M.CommunitiesOpen, { id: group.id }, "Bob opening 'Studio'");
    expect.equal((await fromUser(expect, bob, userId(h, USER))).length, 1, 'no second welcome message was sent');
  },
} satisfies Bindings;

