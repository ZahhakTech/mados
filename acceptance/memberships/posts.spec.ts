// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as W from '../contracts/workflows.ts';
import { chain, enrolled, enrollmentsOf, live, note, trigger } from '../_support/workflows.ts';
import {
  KIM, M, MISSING, USER, asMissing, assistant, call, community, done, loggedByAssistant, member, mentions, named, refused, rest, settle, undo, userId, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join', 'memberships.posts.create', 'memberships.posts.list',
];

export const uses: BindingFile['uses'] = {
  'memberships.community.post.ac2': BASE,
  'memberships.community.post.ac3': [...BASE, 'memberships.moderation.rules.update', 'memberships.comments.create', 'memberships.posts.update'],
  'memberships.community.post.ac4': [...BASE, 'memberships.comments.create'],
  'memberships.community.post.ac6': [...BASE, 'memberships.communities.update', 'grants.create'],
  'memberships.community.post.ac7': [...BASE, 'memberships.channels.create', 'memberships.comments.create', 'memberships.posts.search'],
  'memberships.community.post.ac8': [...BASE, 'workflows.create', 'workflows.publish'],
  'memberships.community.post.ac9': [...BASE, 'memberships.posts.update', 'memberships.comments.create', 'activity-log.undo'],
  'memberships.community.post.ac10': [...BASE],
};

export const pending: BindingFile['pending'] = {
  'memberships.community.post.ac1': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
  'memberships.community.post.ac5': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

const TERMS = 'Be kind. No selling.';

async function studio(h: Harness, expect: Expect, names: readonly string[]) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open', terms: TERMS });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  const channel = group.channels[0]?.id ?? MISSING;
  return { group, members, channel };
}

const post = (expect: Expect, m: SignedIn, channelId: string, body: string) =>
  done(expect, m.d, M.PostsCreate, { channelId, body, acceptTerms: true }, `${m.contact.firstName ?? 'A Member'} posting '${body}'`);

const listed = async (expect: Expect, d: SignedIn['d'], channelId: string, what: string) => (await done(expect, d, M.PostsList, { channelId }, what)).posts;

export default {
  'memberships.community.post.ac2': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const message = refused(expect, await call(ada.d, M.PostsCreate, { channelId: channel, body: 'Hello everyone' }), 'invalid_input', 'Ada starting her first post', 'acceptTerms');
    mentions(expect, message, ['Be kind'], 'the terms show first');
    expect.equal((await listed(expect, ada.d, channel, "reading 'Studio'")).length, 0, 'nothing is posted until she accepts them');
    const accepted = await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: 'Hello everyone', acceptTerms: true }, 'Ada accepting the terms and posting');
    expect.equal(accepted.status, 'visible', 'once she accepts, her post appears');
  },
  'memberships.community.post.ac8': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const workflow = await live(h, expect, named('New post in Studio'), chain([trigger(W.TRIGGERS.groupPost, { groupId: group.id })], [note('Posted in Studio')]));
    await post(expect, ada, channel, 'Hello Studio');
    await enrolled(h, expect, workflow.id, ada.contact.id, 'the workflow to start for Ada');
    await settle(h);
    expect.equal((await enrollmentsOf(h, expect, workflow.id, ada.contact.id)).length, 1, "the workflow starts once for Ada's Contact");
  },
  'memberships.community.post.ac3': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    await done(expect, rest(h, USER), M.ModerationRulesUpdate, { communityId: group.id, rules: [{ id: 'slurs', kind: 'words', words: ['grotbag'], on: true }] }, "'Studio' blocking slurs");
    const hers = await post(expect, bob, channel, 'Morning class at 7?');
    const comment = await done(expect, ada.d, M.CommentsCreate, { postId: hers.id, body: 'What a grotbag idea', acceptTerms: true }, 'Ada commenting with a slur');
    expect.equal(comment.status, 'held', 'the comment is held');
    expect.ok((comment.heldReason ?? '').trim().length > 0 && !/^[a-z_.-]+$/.test(comment.heldReason ?? ''), `with a plain reason (${comment.heldReason ?? 'none'})`);
    const seen = (await listed(expect, bob.d, channel, "Bob reading 'Studio'")).flatMap((p) => p.comments);
    expect.ok(!seen.some((c) => c.id === comment.id), 'it does not appear');
    const edited = await done(expect, ada.d, M.PostsUpdate, { id: comment.id, body: 'What a good idea' }, 'Ada editing it');
    expect.equal(edited.body, 'What a good idea', 'she can edit it');
  },
  'memberships.community.post.ac4': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const hers = await post(expect, ada, channel, 'Stretch with me on Sunday');
    const bob = await member(h, expect, 'Bob', { open: false });
    asMissing(expect, await call(bob.d, M.CommentsCreate, { postId: hers.id, body: 'Count me in', acceptTerms: true }), await call(bob.d, M.CommentsCreate, { postId: MISSING, body: 'Count me in', acceptTerms: true }), "Bob, not in 'Studio', commenting through the post's link");
    expect.equal((await listed(expect, ada.d, channel, "Ada reading 'Studio'")).find((p) => p.id === hers.id)?.comments.length, 0, 'nothing is posted');
  },
  'memberships.community.post.ac6': async ({ h, expect }) => {
    const { group, channel } = await studio(h, expect, []);
    await done(expect, rest(h, USER), M.CommunitiesUpdate, { id: group.id, hostIds: [userId(h, KIM)] }, "Kim hosting 'Studio'");
    const { driver, grant } = await assistant(h, expect, {}, KIM);
    const note = await done(expect, driver, M.PostsCreate, { channelId: channel, body: 'Welcome to Studio! Say hello below.' }, "the assistant posting a welcome note for Kim");
    expect.equal([note.author.kind, note.author.id], ['user', userId(h, KIM)], 'the post shows Kim as its author');
    await loggedByAssistant(h, expect, note.id, grant.id, KIM, 'the post');
  },
  'memberships.community.post.ac7': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const coaches = await done(expect, rest(h, USER), M.ChannelsCreate, { communityId: group.id, name: 'Coaches', kind: 'private', memberIds: [bob.contact.id] }, "the private channel 'Coaches' without Ada");
    const hidden = await post(expect, bob, coaches.id, 'Coaches: stretching drills for May');
    const open = await post(expect, bob, channel, 'Stretching before class helps');
    const comment = await done(expect, ada.d, M.CommentsCreate, { postId: open.id, body: 'Stretching works for me too', acceptTerms: true }, 'Ada commenting in the open channel');
    const found = (await done(expect, ada.d, M.PostsSearch, { query: 'stretching' }, "Ada searching 'stretching'")).results;
    expect.ok(found.some((r) => r.id === open.id) && found.some((r) => r.id === comment.id), 'she finds the posts and comments in channels she can see');
    expect.ok(found.every((r) => r.channelId !== coaches.id) && !found.some((r) => r.id === hidden.id), "and nothing from 'Coaches'");
  },
  'memberships.community.post.ac9': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const welcome = await done(expect, rest(h, USER), M.PostsCreate, { channelId: channel, body: 'Welcome! Start here.' }, 'the welcome post');
    await done(expect, rest(h, USER), M.PostsUpdate, { id: welcome.id, pinned: true }, 'pinning it');
    await done(expect, rest(h, USER), M.PostsUpdate, { id: welcome.id, commentsClosed: true }, 'closing its comments');
    mentions(expect, refused(expect, await call(ada.d, M.CommentsCreate, { postId: welcome.id, body: 'Hello!', acceptTerms: true }), 'forbidden', 'Ada commenting while comments are closed'), ['closed'], 'saying comments are closed');
    await h.clock.advance(60_000);
    await undo(h, expect, welcome.id);
    const comment = await done(expect, ada.d, M.CommentsCreate, { postId: welcome.id, body: 'Hello!', acceptTerms: true }, 'Ada commenting after the undo');
    expect.equal(comment.status, 'visible', 'Members can comment on it again');
  },
  'memberships.community.post.ac10': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const hers = await post(expect, ada, channel, 'My first class today');
    const zygmunt = await member(h, expect, 'Zygmunt');
    asMissing(expect, await call(zygmunt.d, M.PostsList, { channelId: channel }), await call(zygmunt.d, M.PostsList, { channelId: MISSING }), "Zygmunt opening the link of Ada's post in 'Studio'");
    asMissing(expect, await call(zygmunt.d, M.CommentsCreate, { postId: hers.id, body: 'Hi' }), await call(zygmunt.d, M.CommentsCreate, { postId: MISSING, body: 'Hi' }), 'or commenting on it');
  },
} satisfies Bindings;
