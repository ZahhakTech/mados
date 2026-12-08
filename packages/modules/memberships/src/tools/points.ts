// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere, openedFor } from '../access.ts';
import { groupMember, inGroup, membersIn } from '../community.ts';
import { contactName, liveMember, shownKey, shownNames } from '../members.ts';
import { BadgeRule, Level, Rules, award, awardsOf, balanceOf, heldAward, insertAward, levelOf, logAward, rulesOf, type AwardRow, type BadgeData, type PointsRules } from '../points.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, getObject, insertObject, listObjects, logObject, updateObject } from '../store.ts';
import { Id, Instant, nameOf, requireContacts, unique, heldContacts } from './common.ts';
import { memberPart } from './portal.ts';

const RulesOut = z.object({ post: z.number().int(), comment: z.number().int(), reactionReceived: z.number().int(), lessonCompleted: z.number().int(), quizPassed: z.number().int(), levels: z.array(Level) });

const BadgeOut = z.object({ id: Id, name: z.string(), description: z.string(), icon: z.string().nullable(), rule: BadgeRule.nullable(), expiresDays: z.number().int().nullable() });
const AwardOut = z.object({ id: Id, badgeId: Id, contactId: Id, source: z.enum(['rule', 'hand', 'workflow']), awardedAt: Instant, expiresAt: Instant.nullable() });

const badgeOut = (b: { id: string; name: string; data: Partial<BadgeData> }) => ({ id: b.id, name: b.name, description: b.data.description ?? '', icon: b.data.icon ?? null, rule: b.data.rule ?? null, expiresDays: b.data.expiresDays ?? null });
const awardOut = (a: AwardRow) => ({ id: a.id, badgeId: a.badge_id, contactId: a.contact_id, source: a.source, awardedAt: a.awarded_at.toISOString(), expiresAt: a.expires_at === null ? null : a.expires_at.toISOString() });

function checkLevels(levels: readonly z.output<typeof Level>[]): void {
  const sorted = [...levels].sort((a, b) => a.level - b.level);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev && cur && prev.level === cur.level) throw invalid('levels', `Level ${cur.level} is set twice.`);
    if (prev && cur && cur.points <= prev.points) throw invalid('levels', `Level ${cur.level} needs ${cur.points} points, but level ${prev.level} needs ${prev.points}: each level needs more points than the one before.`);
  }
}

async function leaderboard(db: ClientBase, place: Place, since: Date | null, contactIds: readonly string[] | null, limit: number) {
  const values: unknown[] = [place.subAccountId, place.accountId];
  let where = '';
  if (since !== null) {
    values.push(since);
    where += ` AND created_at >= $${values.length}`;
  }
  if (contactIds !== null) {
    values.push(contactIds);
    where += ` AND contact_id = ANY ($${values.length}::uuid[])`;
  }
  return rows<{ contact_id: string; points: string }>(
    db,
    `SELECT contact_id, sum(points)::text AS points FROM membership_points WHERE sub_account_id = $1 AND account_id = $2 ${where}
      GROUP BY contact_id HAVING sum(points) > 0 ORDER BY sum(points) DESC, min(created_at), contact_id LIMIT ${limit}`,
    values,
  );
}

export function pointTools(): AnyTool[] {
  const rulesUpdate = recordTool({
    name: 'memberships.points.rules.update',
    title: 'Set how Members earn points',
    description: 'Sets the points a post, a comment, a reaction received, a completed lesson and a passed quiz earn, and the levels: each at more points than the one before, each able to unlock courses or channels.',
    input: z.object({
      post: z.number().int().min(0).max(1000).optional(),
      comment: z.number().int().min(0).max(1000).optional(),
      reactionReceived: z.number().int().min(0).max(1000).optional(),
      lessonCompleted: z.number().int().min(0).max(1000).optional(),
      quizPassed: z.number().int().min(0).max(1000).optional(),
      levels: z.array(Level).max(50).optional(),
    }),
    output: RulesOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ post: 1, lessonCompleted: 5 }, { levels: [{ level: 2, points: 50, unlocks: [] }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row, rules } = await rulesOf(db, place);
      if (input.levels) {
        checkLevels(input.levels);
        for (const level of input.levels) {
          for (const item of level.unlocks) {
            const found = await rows<{ id: string }>(db, 'SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND kind = $4 AND deleted_at IS NULL', [
              place.subAccountId,
              place.accountId,
              item.id,
              item.kind,
            ]);
            if (found.length === 0) throw notFound();
          }
        }
      }
      const next: PointsRules = Rules.parse({ ...rules, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) });
      if (sameValue(next, rules)) return kept(context, next);
      if (row === null) {
        const made = await insertObject(db, place, context.now(), { kind: 'points-rules', name: 'Points', status: 'live', data: next });
        logObject(context, null, made);
      } else {
        const after = await updateObject(db, place, row, context.now(), { data: next });
        logObject(context, row, after);
      }
      return next;
    },
  });

  const rulesGet = recordTool({
    name: 'memberships.points.rules.get',
    title: 'Read how Members earn points',
    description: 'The points a post, a comment, a reaction received, a completed lesson and a passed quiz earn, and the levels with what each unlocks, as memberships.points.rules.update set them (the defaults until then).',
    input: z.object({}),
    output: RulesOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}],
    handler: async (_input, context) => (await rulesOf(dbOf(context), placeOf(context.tenant))).rules,
  });

  const adjust = recordTool({
    name: 'memberships.points.adjust',
    title: "Adjust a Member's points",
    description: "Adds points to a Member, or takes them away (a negative number), with a reason. It is logged, and undo puts their balance and rank back.",
    input: z.object({ contactId: Id, points: z.number().int().min(-1_000_000).max(1_000_000), note: z.string().max(500).optional() }),
    output: z.object({ contactId: Id, balance: z.number().int(), level: z.number().int() }),
    tables: ['membership_points', 'membership_entitlements'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ contactId: EXAMPLE_ID, points: 100, note: 'Helped run the event' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await heldContacts(context, db, place, [input.contactId]);
      await liveMember(db, place, input.contactId);
      if (input.points === 0) throw invalid('points', 'Adjust by a number other than 0.');
      await award(context, db, place, input.contactId, 'adjustment', uuidv7(), { points: input.points, note: input.note ?? null });
      const balance = await balanceOf(db, place, input.contactId);
      return { contactId: input.contactId, balance, level: levelOf((await rulesOf(db, place)).rules, balance) };
    },
  });

  const board = recordTool({
    name: 'memberships.leaderboards.get',
    title: 'Read a leaderboard',
    description: "The top Members by points for the last 7 days, 30 days or all time, across the portal or among one group's Members; for a Member, their own balance, level and rank too. Only this portal's Members are ever listed.",
    input: z.object({ period: z.enum(['7d', '30d', 'all']).optional(), communityId: Id.optional(), limit: z.coerce.number().int().min(1).max(100).optional() }),
    output: z.object({
      period: z.enum(['7d', '30d', 'all']),
      leaders: z.array(z.object({ rank: z.number().int(), contactId: Id, name: z.string().nullable(), points: z.number().int(), level: z.number().int() })),
      me: z.object({ balance: z.number().int(), level: z.number().int(), rank: z.number().int().nullable() }).nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{}, { period: '7d' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const period = input.period ?? 'all';
      const since = period === 'all' ? null : new Date(context.now() - (period === '7d' ? 7 : 30) * 86_400_000);
      let me: string | null = null;
      if (context.tenant.principal.kind === 'member') {
        await memberPart(db, place, 'communities');
        me = await memberHere(context, db, place);
      }
      let among: string[] | null = null;
      if (input.communityId !== undefined) {
        await getObject(db, place, 'community', input.communityId);
        if (me !== null && !inGroup(await groupMember(db, place, input.communityId, me), await openedFor(db, place, me, context.now()), input.communityId)) throw notFound();
        among = (await membersIn(db, place, input.communityId, context.now())).map((m) => m.contactId);
      }
      const { rules } = await rulesOf(db, place);
      const top = await leaderboard(db, place, since, among, input.limit ?? 20);
      const all = me === null ? [] : await leaderboard(db, place, since, among, 10_000);
      const names = await shownNames(db, place, top.map((row) => ({ kind: 'member' as const, id: row.contact_id })));
      const leaders = [];
      for (const [i, row] of top.entries()) {
        leaders.push({ rank: i + 1, contactId: row.contact_id, name: names.get(shownKey({ kind: 'member', id: row.contact_id })) ?? null, points: Number(row.points), level: levelOf(rules, await balanceOf(db, place, row.contact_id)) });
      }
      let mine = null;
      if (me !== null) {
        const balance = await balanceOf(db, place, me);
        const index = all.findIndex((r) => r.contact_id === me);
        mine = { balance, level: levelOf(rules, balance), rank: index === -1 ? null : index + 1 };
      }
      return { period, leaders, me: mine };
    },
  });

  const badgeCreate = recordTool({
    name: 'memberships.badges.create',
    title: 'Create a badge',
    description: 'Creates a badge, optionally awarded by a rule (on any or one course completed, a level reached, any or one group joined) and lasting some days.',
    input: z.object({ name: z.string().max(80), description: z.string().max(1000).optional(), icon: z.string().max(200).optional(), rule: BadgeRule.optional(), expiresDays: z.number().int().min(1).max(3650).optional() }),
    output: BadgeOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    examples: [{ name: 'First course', rule: { on: 'course-completed', courseId: null } }, { name: 'Helper' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.rule?.on === 'course-completed' && input.rule.courseId !== null) await getObject(db, place, 'course', input.rule.courseId);
      if (input.rule?.on === 'group-joined' && input.rule.communityId !== null) await getObject(db, place, 'community', input.rule.communityId);
      const data: BadgeData = { description: input.description ?? '', icon: input.icon ?? null, rule: input.rule ?? null, expiresDays: input.expiresDays ?? null };
      const made = await insertObject(db, place, context.now(), { kind: 'badge', name: nameOf(input.name), status: 'live', data });
      logObject(context, null, made);
      return badgeOut(made);
    },
  });

  const badgeAward = recordTool({
    name: 'memberships.badges.award',
    title: 'Award a badge',
    description: 'Awards a badge to Members, by hand or from a workflow. A Member holds each badge once: one who holds it already keeps it, and the answer names them (alreadyHeld); nothing changes for them.',
    input: z.object({ badgeId: Id, contactIds: z.array(Id).min(1).max(1000) }),
    output: z.object({ awards: z.array(AwardOut), alreadyHeld: z.array(Id), message: z.string().nullable() }),
    tables: ['membership_badge_awards'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ badgeId: EXAMPLE_ID, contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const badge = await getObject<Partial<BadgeData>>(db, place, 'badge', input.badgeId);
      const contacts = await heldContacts(context, db, place, input.contactIds);
      const source = context.tenant.principal.kind === 'workflow' || context.tenant.principal.kind === 'workflow-ai-step' ? 'workflow' : 'hand';
      const made: AwardRow[] = [];
      const held: string[] = [];
      const names: string[] = [];
      for (const contactId of contacts) {
        await liveMember(db, place, contactId);
        if (await heldAward(db, place, badge.id, contactId, true)) {
          held.push(contactId);
          names.push((await contactName(context, place, contactId)) ?? 'A Member');
          continue;
        }
        made.push(await insertAward(context, db, place, badge, contactId, source));
      }
      const message = held.length ? `${names.join(', ')} already ${held.length === 1 ? 'holds' : 'hold'} "${badge.name}"; nothing changed for ${held.length === 1 ? 'them' : 'those'}.` : null;
      const out = { awards: made.map(awardOut), alreadyHeld: held, message };
      return made.length === 0 ? kept(context, out) : out;
    },
  });

  const badgeRevoke = recordTool({
    name: 'memberships.badges.revoke',
    title: 'Revoke a badge',
    description: "Takes a badge from a Member: it disappears from their profile and posts everywhere. Undo gives it back.",
    input: z.object({ badgeId: Id, contactId: Id }),
    output: z.object({ badgeId: Id, contactId: Id, held: z.literal(false) }),
    tables: ['membership_badge_awards'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ badgeId: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await getObject(db, place, 'badge', input.badgeId);
      await requireContacts(context, db, place, [input.contactId]);
      const before = await heldAward(db, place, input.badgeId, input.contactId, true);
      if (!before) return kept(context, { badgeId: input.badgeId, contactId: input.contactId, held: false as const });
      const after = { ...before, revoked_at: new Date(context.now()), version: String(Number(before.version) + 1) };
      await db.query('UPDATE membership_badge_awards SET revoked_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, after.revoked_at]);
      logAward(context, before, after);
      return { badgeId: input.badgeId, contactId: input.contactId, held: false as const };
    },
  });

  const badgeList = recordTool({
    name: 'memberships.badges.list',
    title: 'List badges',
    description: "The portal's badges, and the badges Members hold: a Member's own (or another Member's, as their profile shows them), staff's for any Member.",
    input: z.object({ contactIds: z.array(Id).max(200).optional() }),
    output: z.object({ badges: z.array(BadgeOut), awards: z.array(AwardOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{}, { contactIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let ids = unique(input.contactIds ?? []);
      if (context.tenant.principal.kind === 'member') {
        await memberPart(db, place, 'communities');
        const me = await memberHere(context, db, place);
        if (ids.length === 0) ids = [me];
      } else if (ids.length) ids = await requireContacts(context, db, place, ids);
      const badges = await listObjects<Partial<BadgeData>>(db, place, 'badge');
      return { badges: badges.map(badgeOut), awards: (await awardsOf(db, place, ids, context.now())).map(awardOut) };
    },
  });

  return [rulesUpdate, rulesGet, adjust, board, badgeCreate, badgeAward, badgeRevoke, badgeList];
}

