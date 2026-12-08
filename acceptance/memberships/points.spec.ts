// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { In } from '../contracts/shared.ts';
import {
  M, MISSING, PL, USER, asKim, call, community, course, done, entitlementsOf, forbidden, home, lessonsOf, member, mentions, named, offer, refused, rest, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.points.rules.update', 'memberships.leaderboards.get',
];
const GROUP = ['memberships.communities.create', 'memberships.communities.join', 'memberships.posts.create'];
const LEARNING = ['memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.progress.update'];

export const uses: BindingFile['uses'] = {
  'memberships.gamification.points.ac1': [...BASE, ...GROUP, ...LEARNING],
  'memberships.gamification.points.ac2': [...BASE, 'memberships.points.adjust'],
  'memberships.gamification.points.ac3': [...BASE],
  'memberships.gamification.points.ac4': [...BASE, ...GROUP, ...LEARNING, 'memberships.portal.home', 'memberships.entitlements.list'],
  'memberships.gamification.points.ac5': [...BASE, 'memberships.points.adjust', 'activity-log.undo'],
  'memberships.gamification.points.ac6': [...BASE, ...GROUP, 'memberships.reactions.set'],
  'memberships.gamification.points.ac7': [...BASE, ...GROUP, 'memberships.points.adjust'],
};

const rules = (h: Harness, expect: Expect, input: In<typeof M.PointsRulesUpdate>, what: string) => done(expect, rest(h, USER), M.PointsRulesUpdate, input, what);

async function newestNaming(h: Harness, contactId: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    `SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE l.after::text LIKE '%' || $1 || '%' ORDER BY e.at DESC, e.id DESC LIMIT 1`,
    [contactId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error(`no Activity log entry names ${contactId}`);
  return id;
}

async function studio(h: Harness, expect: Expect, names: readonly string[], options: { offers?: readonly string[] } = {}) {
  const group = await community(h, expect, 'Studio', { joinPolicy: 'open' });
  const members: SignedIn[] = [];
  for (const [i, name] of names.entries()) {
    const m = await member(h, expect, name, { ...(i === 0 ? {} : { open: false }), ...(options.offers ? { offers: options.offers } : {}) });
    await done(expect, m.d, M.CommunitiesJoin, { id: group.id }, `${name} joining 'Studio'`);
    members.push(m);
  }
  return { group, members, channel: group.channels[0]?.id ?? MISSING };
}

const mine = async (expect: Expect, m: SignedIn, communityId?: string) => (await done(expect, m.d, M.LeaderboardsGet, communityId === undefined ? {} : { communityId }, 'her leaderboard')).me;

export default {
  'memberships.gamification.points.ac1': async ({ h, expect }) => {
    await rules(h, expect, { post: 1, lessonCompleted: 5, comment: 0, reactionReceived: 0, quizPassed: 0 }, '1 point a post, 5 a completed lesson');
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome', 'Breathing']);
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const { group, members, channel } = await studio(h, expect, ['Ada Lovelace'], { offers: [gold.id] });
    const [ada] = members as [SignedIn];
    const before = await mine(expect, ada);
    await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: 'Hello Studio', acceptTerms: true }, 'Ada posting once');
    const first = lessonsOf(yoga)[0];
    if (!first) throw new Error('no lesson one');
    await done(expect, ada.d, M.ProgressUpdate, { lessonId: first.id, completed: true }, 'Ada completing lesson one');
    const all = await mine(expect, ada);
    const inGroup = await mine(expect, ada, group.id);
    expect.equal([all?.balance, inGroup?.balance], [6, 6], 'her one balance shows 6 points, in the group and in the course');
    expect.ok(all?.rank !== null && all?.rank !== undefined && (before?.rank === null || before?.rank === undefined || all.rank < before.rank), `and she moves up the leaderboard (${before?.rank ?? 'unranked'} to ${all?.rank ?? 'unranked'})`);
  },
  'memberships.gamification.points.ac2': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: 6, note: 'Her six points' }, 'Ada at 6 points');
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.PointsAdjust, { contactId: ada.contact.id, points: 100 }), 'Kim adding 100 points to Ada'));
    expect.equal((await mine(expect, ada))?.balance, 6, 'her balance stays 6');
  },
  'memberships.gamification.points.ac3': async ({ h, expect }) => {
    await rules(h, expect, { levels: [{ level: 2, points: 50 }] }, 'level 2 at 50 points');
    const message = refused(expect, await call(rest(h, USER), M.PointsRulesUpdate, { levels: [{ level: 2, points: 50 }, { level: 3, points: 40 }] }), 'invalid_input', 'level 3 at 40 points', 'levels');
    mentions(expect, message, ['more points'], 'each level needs more points than the one before');
  },
  'memberships.gamification.points.ac4': async ({ h, expect }) => {
    const pilates = await course(h, expect, named('Pilates'), ['Core']);
    await rules(h, expect, { post: 1, levels: [{ level: 2, points: 50, unlocks: [{ kind: 'course', id: pilates.id }] }] }, "level 2 at 50 points, unlocking 'Pilates'");
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: 49, note: 'Her 49 points' }, 'Ada at 49 points');
    expect.ok(!(await home(expect, ada)).courses.some((c) => c.id === pilates.id), "'Pilates' is not hers yet");
    await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: 'One more point', acceptTerms: true }, 'Ada earning one more point');
    expect.ok((await home(expect, ada, 'Ada opening her home')).courses.some((c) => c.id === pilates.id), "'Pilates' opens for her at once");
    const held = await entitlementsOf(h, expect, ada.contact.id);
    expect.ok(held.some((e) => e.item?.id === pilates.id && e.source === 'level'), `her entitlements show it came from her level (${JSON.stringify(held.map((e) => [e.source, e.item?.id === pilates.id]))})`);
  },
  'memberships.gamification.points.ac5': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: 3, note: 'A start' }, 'Ada at 3 points');
    const before = await mine(expect, ada);
    const added = await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: 100, note: 'By mistake' }, 'adding 100 points to Ada by mistake');
    expect.equal(added.balance, 103, 'the mistake shows');
    await h.clock.advance(60_000);
    await done(expect, rest(h, USER), PL.ActivityUndo, { entryId: await newestNaming(h, ada.contact.id) }, 'undoing the adjustment');
    const after = await mine(expect, ada);
    expect.equal([after?.balance, after?.rank], [before?.balance, before?.rank], "Ada's balance and rank return to what they were");
  },
  'memberships.gamification.points.ac6': async ({ h, expect }) => {
    await rules(h, expect, { post: 0, reactionReceived: 1 }, '1 point for each reaction received');
    const { members, channel } = await studio(h, expect, ['Ada Lovelace']);
    const [ada] = members as [SignedIn];
    const post = await done(expect, ada.d, M.PostsCreate, { channelId: channel, body: 'My own post', acceptTerms: true }, 'Ada posting');
    const before = (await mine(expect, ada))?.balance;
    await done(expect, ada.d, M.ReactionsSet, { postId: post.id, emoji: '👍' }, 'Ada reacting to her own post');
    expect.equal((await mine(expect, ada))?.balance, before, 'no points are given');
  },
  'memberships.gamification.points.ac7': async ({ h, expect }) => {
    const ada = await member(h, expect, 'Ada Lovelace');
    await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: 1_000, note: 'Top of the board' }, "Ada leading Acme's leaderboard");
    const birch = rest(h, 'Birch Admin', 'Birch');
    const group = await done(expect, birch, M.CommunitiesCreate, { name: named('Birch circle'), joinPolicy: 'open' }, 'a Birch group');
    const zygmunt = await member(h, expect, 'Zygmunt');
    await done(expect, zygmunt.d, M.CommunitiesJoin, { id: group.id }, 'Zygmunt joining it');
    const board = await done(expect, zygmunt.d, M.LeaderboardsGet, { communityId: group.id }, "Zygmunt opening the Birch group's leaderboard");
    expect.ok(!board.leaders.some((l) => l.contactId === ada.contact.id), "no Member of Acme's is listed");
    const whole = await done(expect, zygmunt.d, M.LeaderboardsGet, {}, "and Birch's whole leaderboard");
    expect.ok(!JSON.stringify(whole).includes(ada.contact.id), 'there neither');
  },
} satisfies Bindings;
