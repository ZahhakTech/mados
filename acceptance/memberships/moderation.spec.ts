// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import {
  HOUR, M, MISSING, USER, asKim, asMissing, call, community, done, forbidden, mailsTo, member, mentions, refused, rest, undo, userId, without, type SignedIn,
} from '../_support/memberships.ts';
import * as OPS from '../contracts/platform.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.communities.create', 'memberships.communities.join', 'memberships.communities.open', 'memberships.posts.create', 'memberships.posts.list',
];

export const uses: BindingFile['uses'] = {
  'memberships.community.moderate.ac1': ['memberships.communities.create', 'memberships.moderation.rules.update', 'memberships.moderation.rules.test'],
  'memberships.community.moderate.ac3': [...BASE, 'memberships.dms.send', 'memberships.dms.list', 'memberships.comments.create'],
  'memberships.community.moderate.ac4': [...BASE, 'memberships.posts.hide'],
  'memberships.community.moderate.ac5': [...BASE, 'memberships.bans.create'],
  'memberships.community.moderate.ac6': [...BASE, 'memberships.bans.create'],
  'memberships.community.moderate.ac8': [...BASE, 'memberships.reports.create', 'memberships.posts.hide', 'operations.duties.do'],
  'memberships.community.moderate.ac9': [...BASE, 'memberships.reports.create', 'memberships.posts.search', 'memberships.communities.members', 'memberships.posts.hide', 'operations.duties.do'],
  'memberships.community.moderate.ac10': [...BASE, 'memberships.reports.create', 'memberships.reports.list'],
  'memberships.community.moderate.ac11': [...BASE, 'memberships.posts.hide', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {
  'memberships.community.moderate.ac2': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
  'memberships.community.moderate.ac7': "needs the neutral member apps (memberships.app.neutral), and the harness drives no mobile app: the step reads the post gone from them while the web portal and branded apps keep it",
};

async function studio(h: Harness, expect: Expect, names: readonly string[]) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, i === 0 ? {} : { open: false });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members, channel: group.channels[0]?.id ?? MISSING };
}

const post = (expect: Expect, m: SignedIn, channelId: string, body: string) =>
  done(expect, m.d, M.PostsCreate, { channelId, body, acceptTerms: true }, `${m.contact.firstName ?? 'A Member'} posting '${body}'`);

const shownTo = async (expect: Expect, m: SignedIn, channelId: string) => (await done(expect, m.d, M.PostsList, { channelId }, `${m.contact.firstName ?? 'A Member'} reading 'Studio'`)).posts;

const duties = (h: Harness) => h.operator('Harbor', { approved: false }).driver('internal');

async function dutyOf(h: Harness, postId: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>('SELECT id FROM operator_duties WHERE object_id = $1 ORDER BY created_at DESC LIMIT 1', [postId]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no Operator duty for the post ${postId}`);
  return id;
}

export default {
  'memberships.community.moderate.ac1': async ({ h, expect }) => {
    const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    const saved = await done(expect, rest(h, USER), M.ModerationRulesUpdate, { communityId: group.id, rules: [{ id: 'new-links', kind: 'links-from-new-members', days: 7, on: false }] }, 'drafting a rule holding links from Members who joined this week');
    expect.equal(saved.rules.map((r) => r.on), [false], 'the rule is still off');
    const tried = await done(expect, rest(h, USER), M.ModerationRulesTest, { communityId: group.id, text: 'see my site at example.com', joinedDaysAgo: 2 }, "testing 'see my site at example.com' in the box");
    expect.equal(tried.held, true, 'the box shows the post would be held');
    expect.equal(tried.rule, 'new-links', 'naming the rule');
  },
  'memberships.community.moderate.ac3': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'Bob here: anyone for Sunday?');
    await done(expect, bob.d, M.CommentsCreate, { postId: his.id, body: 'Bumping this' }, 'Bob commenting on his post');
    const mine = await post(expect, ada, channel, 'Ada here: new to Studio');
    const comment = await done(expect, bob.d, M.CommentsCreate, { postId: mine.id, body: 'Welcome Ada!' }, "Bob commenting on Ada's post");
    await done(expect, bob.d, M.DmsSend, { toContactId: ada.contact.id, body: 'Hi Ada, coffee?' }, 'Bob messaging Ada');
    const mark = mailsTo(h, bob.contact.email ?? '').length;
    await done(expect, ada.d, M.BlocksCreate, { contactId: bob.contact.id }, 'Ada blocking Bob');
    const seen = await shownTo(expect, ada, channel);
    expect.ok(!seen.some((p) => p.author.id === bob.contact.id), "Bob's posts are hidden from Ada");
    expect.ok(!seen.flatMap((p) => p.comments).some((c) => c.id === comment.id || c.author.id === bob.contact.id), 'and his comments');
    expect.equal((await done(expect, ada.d, M.DmsList, { withContactId: bob.contact.id }, "Ada's messages with Bob")).messages.length, 0, 'and his messages');
    expect.equal(mailsTo(h, bob.contact.email ?? '').length, mark, 'Bob is not told');
  },
  'memberships.community.moderate.ac4': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Cy', 'Bob']);
    const [cy, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'Selling my old mat');
    const message = refused(expect, await call(cy.d, M.PostsHide, { id: his.id }), 'forbidden', "Cy hiding Bob's post");
    mentions(expect, message, ['report'], 'only staff hide posts; she can report it instead');
    expect.ok((await shownTo(expect, cy, channel)).some((p) => p.id === his.id), 'the post stays');
  },
  'memberships.community.moderate.ac5': async ({ h, expect }) => {
    const { group, members } = await studio(h, expect, ['Bob']);
    const [bob] = members as [SignedIn];
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.BansCreate, { communityId: group.id, contactId: bob.contact.id }), "Kim banning Bob from 'Studio'"));
    expect.ok((await call(bob.d, M.CommunitiesOpen, { id: group.id })).ok, 'Bob keeps access');
  },
  'memberships.community.moderate.ac6': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'Bob posting before the ban');
    await done(expect, rest(h, USER), M.BansCreate, { communityId: group.id, contactId: bob.contact.id }, "banning Bob from 'Studio'");
    asMissing(expect, await call(bob.d, M.CommunitiesOpen, { id: group.id }), await call(bob.d, M.CommunitiesOpen, { id: MISSING }), 'Bob loses access');
    expect.ok(!(await shownTo(expect, ada, channel)).some((p) => p.id === his.id), 'his posts are hidden');
    expect.ok(!(await call(bob.d, M.CommunitiesJoin, { id: group.id })).ok, 'he cannot ask to join again');
    const { rows } = await h.pools.migrator.query<{ principalKind: string; principalId: string }>(
      `SELECT e.principal_kind AS "principalKind", e.principal_id AS "principalId" FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
        WHERE l.after::text LIKE '%' || $1 || '%' AND l.after::text LIKE '%banned%' ORDER BY e.at DESC, e.id DESC LIMIT 1`,
      [bob.contact.id],
    );
    expect.equal([rows[0]?.principalKind, rows[0]?.principalId], ['user', userId(h, USER)], 'the Activity log names the User');
  },
  'memberships.community.moderate.ac8': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'You are all hopeless');
    await done(expect, ada.d, M.ReportsCreate, { postId: his.id, reason: 'harassment' }, "Ada reporting Bob's post");
    await h.clock.advance(2 * HOUR);
    const message = refused(expect, await call(duties(h), OPS.DutiesDo, { itemId: await dutyOf(h, his.id) }), 'forbidden', 'the Operator hiding the post from our queue 2 hours on');
    mentions(expect, message, ['24 hours'], "the business's moderators have the first 24 hours");
    expect.ok((await shownTo(expect, ada, channel)).some((p) => p.id === his.id), 'nothing changes');
  },
  'memberships.community.moderate.ac9': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'You are all hopeless');
    const other = await post(expect, bob, channel, 'Another post of Bob');
    await done(expect, ada.d, M.ReportsCreate, { postId: his.id, reason: 'harassment' }, "Ada reporting Bob's post");
    await h.clock.advance(25 * HOUR);
    const d = h.operator('Harbor', { subAccount: 'Acme', approved: false }).driver('internal');
    forbidden(expect, await call(d, M.PostsList, { channelId: channel }), "the Operator reading Bob's other posts");
    forbidden(expect, await call(d, M.PostsSearch, { query: 'Bob', communityId: group.id }), 'or searching them');
    forbidden(expect, await call(d, M.CommunitiesMembers, { id: group.id }), 'or reading his profile among the Members');
    forbidden(expect, await call(d, M.PostsHide, { id: other.id, neutralOnly: true }), 'or hiding another of his posts');
    await done(expect, duties(h), OPS.DutiesDo, { itemId: await dutyOf(h, his.id) }, 'the Operator hiding the reported post from our queue 25 hours on');
  },
  'memberships.community.moderate.ac10': async ({ h, expect }) => {
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'You are all hopeless');
    await done(expect, ada.d, M.ReportsCreate, { postId: his.id, reason: 'harassment' }, "Ada reporting Bob's post");
    const message = refused(expect, await call(ada.d, M.ReportsCreate, { postId: his.id, reason: 'harassment' }), 'invalid_input', 'Ada reporting it again', 'postId');
    mentions(expect, message, ['already'], 'the error says she already reported it');
    const reports = (await done(expect, rest(h, USER), M.ReportsList, { communityId: group.id }, "listing 'Studio' reports")).reports.filter((r) => r.target.id === his.id);
    expect.equal(reports.length, 1, 'no second report is made');
  },
  'memberships.community.moderate.ac11': async ({ h, expect }) => {
    const { members, channel } = await studio(h, expect, ['Ada Lovelace', 'Bob']);
    const [ada, bob] = members as [SignedIn, SignedIn];
    const his = await post(expect, bob, channel, 'A perfectly fine post');
    await done(expect, rest(h, USER), M.PostsHide, { id: his.id }, "hiding Bob's post by mistake");
    expect.ok(!(await shownTo(expect, ada, channel)).some((p) => p.id === his.id), 'it is hidden');
    await h.clock.advance(60_000);
    await undo(h, expect, his.id);
    expect.ok((await shownTo(expect, ada, channel)).some((p) => p.id === his.id && p.status === 'visible'), 'the post shows again');
  },
} satisfies Bindings;
