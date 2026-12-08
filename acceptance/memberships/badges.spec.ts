// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import * as R from '../contracts/records.ts';
import * as W from '../contracts/workflows.ts';
import { chain, enrolled, key, live, trigger } from '../_support/workflows.ts';
import {
  M, MISSING, USER, asKim, call, community, course, done, entryCount, forbidden, lastEntry, lessonsOf, loggedBy, member, mentions, named, offer, rest, settle, undo, without, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'memberships.badges.list',
];
const LEARNING = ['memberships.courses.create', 'memberships.courses.publish', 'memberships.offers.create', 'memberships.offers.publish', 'memberships.progress.update'];

export const uses: BindingFile['uses'] = {
  'memberships.badge.issue.ac1': [...BASE, ...LEARNING, 'memberships.communities.create', 'memberships.communities.join', 'memberships.posts.create', 'memberships.posts.list'],
  'memberships.badge.issue.ac2': [...BASE, 'workflows.create', 'workflows.publish', 'records.tags.add'],
  'memberships.badge.issue.ac3': [...BASE],
  'memberships.badge.issue.ac4': [...BASE],
  'memberships.badge.issue.ac5': [...BASE, ...LEARNING, 'memberships.points.rules.update', 'memberships.points.adjust', 'memberships.leaderboards.get'],
  'memberships.badge.issue.ac6': [...BASE, 'activity-log.undo'],
};

const badge = (h: Harness, expect: Expect, name: string, extra: { rule?: { on: 'course-completed'; courseId: string | null } | { on: 'level'; level: number }; expiresDays?: number } = {}) =>
  done(expect, rest(h, USER), M.BadgesCreate, { name: named(name), ...extra }, `the badge '${name}'`);

async function held(expect: Expect, m: SignedIn, badgeId: string, what: string) {
  return (await done(expect, m.d, M.BadgesList, {}, what)).awards.filter((a) => a.badgeId === badgeId && a.contactId === m.contact.id);
}

async function heldBy(h: Harness, expect: Expect, contactId: string, badgeId: string, what: string) {
  return (await done(expect, rest(h, USER), M.BadgesList, { contactIds: [contactId] }, what)).awards.filter((a) => a.badgeId === badgeId && a.contactId === contactId);
}

const award = (h: Harness, expect: Expect, badgeId: string, contactId: string, what: string) => done(expect, rest(h, USER), M.BadgesAward, { badgeId, contactIds: [contactId] }, what);

export default {
  'memberships.badge.issue.ac1': async ({ h, expect }) => {
    const first = await badge(h, expect, 'First course', { rule: { on: 'course-completed', courseId: null } });
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome', 'Breathing']);
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const studio = await community(h, expect, 'Studio', { joinPolicy: 'open' });
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
    await done(expect, ada.d, M.CommunitiesJoin, { id: studio.id }, "Ada joining 'Studio'");
    for (const lesson of lessonsOf(yoga)) await done(expect, ada.d, M.ProgressUpdate, { lessonId: lesson.id, completed: true }, `Ada completing '${lesson.name}'`);
    await settle(h);
    expect.equal((await held(expect, ada, first.id, 'Ada opening her portal profile')).length, 1, "'First course' shows on her portal profile");
    const channelId = studio.channels[0]?.id ?? MISSING;
    const post = await done(expect, ada.d, M.PostsCreate, { channelId, body: 'Finished Yoga basics today!', acceptTerms: true }, "Ada posting in 'Studio'");
    const listed = await done(expect, ada.d, M.PostsList, { channelId }, "reading 'Studio'");
    const shown = listed.posts.find((p) => p.id === post.id);
    expect.ok(shown?.author.badges?.some((b) => b.id === first.id) === true, `and next to her posts in 'Studio' (author ${JSON.stringify(shown?.author ?? null).slice(0, 200)})`);
  },
  'memberships.badge.issue.ac2': async ({ h, expect }) => {
    const helper = await badge(h, expect, 'Helper');
    const workflow = await live(h, expect, named('Helper badge'), chain([trigger(W.TRIGGERS.tagAdded, { tag: 'helper' })], [{ id: key('badge'), kind: 'badge', action: 'award', badgeId: helper.id }]));
    const bob = await member(h, expect, 'Bob');
    await done(expect, rest(h, USER), R.TagsAdd, { recordId: bob.contact.id, tags: ['helper'] }, "adding the tag 'helper' to Bob");
    await enrolled(h, expect, workflow.id, bob.contact.id, 'the workflow to run for Bob');
    await settle(h);
    const awards = await heldBy(h, expect, bob.contact.id, helper.id, "reading Bob's badges");
    expect.equal(awards.map((a) => a.source), ['workflow'], "Bob holds 'Helper', awarded by the workflow");
    const entry = await lastEntry(h, awards[0]?.id ?? MISSING);
    expect.equal(entry.principalKind, 'workflow', "and the Activity log names the workflow's principal");
  },
  'memberships.badge.issue.ac3': async ({ h, expect }) => {
    const helper = await badge(h, expect, 'Helper');
    const bob = await member(h, expect, 'Bob');
    await asKim(h, without('edit'), async (kim) => forbidden(expect, await call(kim, M.BadgesAward, { badgeId: helper.id, contactIds: [bob.contact.id] }), "Kim awarding 'Helper' to Bob"));
    expect.equal((await heldBy(h, expect, bob.contact.id, helper.id, "reading Bob's badges")).length, 0, 'nothing changes: Bob holds no Helper badge');
  },
  'memberships.badge.issue.ac4': async ({ h, expect }) => {
    const helper = await badge(h, expect, 'Helper');
    const bob = await member(h, expect, 'Bob');
    const first = (await award(h, expect, helper.id, bob.contact.id, "awarding 'Helper' to Bob")).awards[0];
    if (!first) throw new Error("Bob was not awarded 'Helper'");
    const mark = await entryCount(h, first.id);
    const again = await award(h, expect, helper.id, bob.contact.id, "awarding 'Helper' to Bob again");
    expect.equal([again.awards.length, again.alreadyHeld], [0, [bob.contact.id]], 'no new award: the answer names Bob as holding it');
    mentions(expect, again.message ?? '', ['hold'], 'the message says he holds it');
    const now = await heldBy(h, expect, bob.contact.id, helper.id, "reading Bob's badges");
    expect.equal(now.map((a) => [a.id, a.awardedAt]), [[first.id, first.awardedAt]], 'nothing changes: he holds the one award he had');
    expect.equal(await entryCount(h, first.id), mark, 'and no new Activity log entry is written');
  },
  'memberships.badge.issue.ac5': async ({ h, expect }) => {
    await done(expect, rest(h, USER), M.PointsRulesUpdate, { lessonCompleted: 40, levels: [{ level: 2, points: 40 }, { level: 3, points: 80 }] }, 'levels at 40 and 80 points, 40 points a lesson');
    const regular = await badge(h, expect, 'Regular', { rule: { on: 'level', level: 3 } });
    const yoga = await course(h, expect, named('Yoga basics'), ['Welcome', 'Breathing', 'Balance']);
    const gold = await offer(h, expect, named('Gold'), [{ kind: 'course', id: yoga.id }]);
    const ada = await member(h, expect, 'Ada Lovelace', { offers: [gold.id] });
    const [one, two, three] = lessonsOf(yoga);
    if (!one || !two || !three) throw new Error('the course has fewer than three lessons');
    const level = async (what: string) => (await done(expect, ada.d, M.LeaderboardsGet, {}, what)).me?.level;
    const complete = (lesson: { id: string; name: string }) => done(expect, ada.d, M.ProgressUpdate, { lessonId: lesson.id, completed: true }, `Ada completing '${lesson.name}'`);
    await complete(one);
    expect.equal(await level('her level'), 2, 'Ada is at level 2');
    await complete(two);
    await settle(h);
    expect.equal([await level('her level'), (await held(expect, ada, regular.id, 'her badges')).length], [3, 1], "she reaches level 3 and holds 'Regular'");
    const adjusted = await done(expect, rest(h, USER), M.PointsAdjust, { contactId: ada.contact.id, points: -10, note: 'A lesson counted twice' }, 'taking 10 points away');
    expect.equal(adjusted.level, 2, 'she drops to level 2 after the adjustment');
    await complete(three);
    await settle(h);
    expect.equal(await level('her level'), 3, 'she reaches level 3 again');
    expect.equal((await held(expect, ada, regular.id, 'her badges')).length, 1, "she holds 'Regular' once");
  },
  'memberships.badge.issue.ac6': async ({ h, expect }) => {
    const helper = await badge(h, expect, 'Helper');
    const bob = await member(h, expect, 'Bob');
    const given = (await award(h, expect, helper.id, bob.contact.id, "awarding 'Helper' to Bob")).awards[0];
    if (!given) throw new Error("Bob was not awarded 'Helper'");
    await done(expect, rest(h, USER), M.BadgesRevoke, { badgeId: helper.id, contactId: bob.contact.id }, "revoking Bob's 'Helper'");
    expect.equal((await held(expect, bob, helper.id, 'Bob opening his profile')).length, 0, 'the badge is gone from his profile');
    await loggedBy(h, expect, given.id, USER, 'the revoke');
    await h.clock.advance(60_000);
    await undo(h, expect, given.id);
    expect.equal((await held(expect, bob, helper.id, 'Bob opening his profile again')).length, 1, "'Helper' shows on Bob's profile again");
  },
} satisfies Bindings;

