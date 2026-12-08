// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Item, insertEntitlement, logEntitlement, unendedEntitlement } from './access.ts';
import { groupsOf } from './community.ts';
import { actor } from './tools/common.ts';
import { listObjects, type ObjectRow } from './store.ts';

export const POINTS_LINE = 'membership-points';
export const BADGE_AWARD_LINE = 'membership-badge-award';
export const LEVEL_REACHED = 'memberships.level.reached';
export const BADGE_AWARDED = 'memberships.badge.awarded';

export type PointsReason = 'post' | 'comment' | 'reaction-received' | 'lesson-completed' | 'quiz-passed' | 'adjustment';

export const Level = z.object({ level: z.number().int().min(2).max(100), points: z.number().int().min(1).max(10_000_000), unlocks: z.array(Item).max(50).default([]) });
export const Rules = z.object({
  post: z.number().int().min(0).max(1000).default(1),
  comment: z.number().int().min(0).max(1000).default(1),
  reactionReceived: z.number().int().min(0).max(1000).default(1),
  lessonCompleted: z.number().int().min(0).max(1000).default(5),
  quizPassed: z.number().int().min(0).max(1000).default(5),
  levels: z.array(Level).max(50).default([]),
});
export type PointsRules = z.output<typeof Rules>;

const RULE_OF: Readonly<Record<Exclude<PointsReason, 'adjustment'>, keyof Omit<PointsRules, 'levels'>>> = {
  post: 'post',
  comment: 'comment',
  'reaction-received': 'reactionReceived',
  'lesson-completed': 'lessonCompleted',
  'quiz-passed': 'quizPassed',
};

export async function rulesOf(db: ClientBase, place: Place): Promise<{ row: ObjectRow<Partial<PointsRules>> | null; rules: PointsRules }> {
  const [row] = await listObjects<Partial<PointsRules>>(db, place, 'points-rules');
  return { row: row ?? null, rules: Rules.parse(row?.data ?? {}) };
}

export async function balanceOf(db: ClientBase, place: Place, contactId: string): Promise<number> {
  const row = await one<{ total: string | null }>(db, 'SELECT sum(points)::text AS total FROM membership_points WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [
    place.subAccountId,
    place.accountId,
    contactId,
  ]);
  return Number(row?.total ?? 0);
}

export function levelOf(rules: PointsRules, balance: number): number {
  return rules.levels.filter((l) => balance >= l.points).reduce((max, l) => Math.max(max, l.level), 1);
}

interface PointsRow {
  id: string;
  contact_id: string;
  points: number;
  reason: PointsReason;
  ref: string;
  community_id: string | null;
  note: string | null;
  created_at: Date;
}

const pointsState = (p: PointsRow) => ({ contactId: p.contact_id, points: p.points, reason: p.reason, ref: p.ref, note: p.note });

export function logPoints(context: ToolContext, before: PointsRow | null, after: PointsRow): void {
  context.activity.change({ recordKind: POINTS_LINE, recordId: after.id, before: before === null ? null : json(pointsState(before)), after: json(pointsState(after)), versionBefore: before === null ? null : 1, versionAfter: before === null ? 1 : 2 });
}

export const pointsUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ points: number }>(db, 'SELECT points FROM membership_points WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? 1 : null;
  },
  async restore(db, place, id, state) {
    const s = state as { contactId?: string; points?: number; reason?: PointsReason; ref?: string; note?: string | null } | null;
    if (s === null) {
      const gone = await one<{ id: string }>(db, 'DELETE FROM membership_points WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id', [place.subAccountId, place.accountId, id]);
      if (!gone) throw notFound();
      return { version: 2 };
    }
    await db.query(
      `INSERT INTO membership_points (sub_account_id, account_id, id, contact_id, points, reason, ref, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (sub_account_id, account_id, id) DO UPDATE SET points = EXCLUDED.points`,
      [place.subAccountId, place.accountId, id, s.contactId, s.points ?? 0, s.reason ?? 'adjustment', s.ref ?? id, s.note ?? null],
    );
    return { version: 1 };
  },
};

export async function award(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  contactId: string,
  reason: PointsReason,
  ref: string,
  options: { communityId?: string | null; points?: number; note?: string | null } = {},
): Promise<number> {
  const { rules } = await rulesOf(db, place);
  const points = reason === 'adjustment' ? (options.points ?? 0) : rules[RULE_OF[reason]];
  if (points === 0) return 0;
  const before = await balanceOf(db, place, contactId);
  const row = await one<PointsRow>(
    db,
    `INSERT INTO membership_points (sub_account_id, account_id, id, contact_id, points, reason, ref, community_id, note, by_principal, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11) ON CONFLICT (sub_account_id, account_id, contact_id, reason, ref) DO NOTHING
     RETURNING id, contact_id, points, reason, ref, community_id, note, created_at`,
    [place.subAccountId, place.accountId, uuidv7(), contactId, points, reason, ref, options.communityId ?? null, options.note ?? null, JSON.stringify(actor(context)), new Date(context.now())],
  );
  if (!row) return 0;
  logPoints(context, null, row);
  await levelUp(context, db, place, contactId, rules, before, before + points);
  return points;
}

export async function levelUp(context: ToolContext, db: ClientBase, place: Place, contactId: string, rules: PointsRules, from: number, to: number): Promise<void> {
  const was = levelOf(rules, from);
  const now = levelOf(rules, to);
  if (now <= was) return;
  let groupIds: string[] | undefined;
  for (const level of rules.levels.filter((l) => l.level > was && l.level <= now)) {
    for (const item of level.unlocks) {
      if (await unendedEntitlement(db, place, contactId, { itemId: item.id })) continue;
      const made = await insertEntitlement(db, place, context.now(), { contactId, item, source: 'level', sourceRef: `level:${level.level}`, grantedBy: actor(context), startsAt: new Date(context.now()), endsAt: null });
      logEntitlement(context, null, made);
    }
    groupIds ??= await groupsOf(db, place, contactId, context.now());
    context.activity.event({ type: LEVEL_REACHED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, level: level.level, groupIds } });
    await awardByRule(context, db, place, contactId, { on: 'level', level: level.level });
  }
}

export const BadgeRule = z.discriminatedUnion('on', [
  z.object({ on: z.literal('course-completed'), courseId: z.uuid().nullable().default(null) }),
  z.object({ on: z.literal('level'), level: z.number().int().min(2).max(100) }),
  z.object({ on: z.literal('group-joined'), communityId: z.uuid().nullable().default(null) }),
]);
export type BadgeRuleT = z.output<typeof BadgeRule>;

export interface BadgeData {
  description: string;
  icon: string | null;
  rule: BadgeRuleT | null;
  expiresDays: number | null;
}

export interface AwardRow {
  id: string;
  badge_id: string;
  contact_id: string;
  source: 'rule' | 'hand' | 'workflow';
  awarded_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  version: string;
}

const AWARD_COLUMNS = 'a.id, a.badge_id, a.contact_id, a.source, a.awarded_at, a.expires_at, a.revoked_at, a.version';

export async function heldAward(db: ClientBase, place: Place, badgeId: string, contactId: string, lock = false): Promise<AwardRow | null> {
  const row = await one<AwardRow>(
    db,
    `SELECT ${AWARD_COLUMNS} FROM membership_badge_awards a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.badge_id = $3 AND a.contact_id = $4 AND a.revoked_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, badgeId, contactId],
  );
  return row ?? null;
}

export async function awardsOf(db: ClientBase, place: Place, contactIds: readonly string[], at: number): Promise<AwardRow[]> {
  if (contactIds.length === 0) return [];
  return rows<AwardRow>(
    db,
    `SELECT ${AWARD_COLUMNS} FROM membership_badge_awards a WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.contact_id = ANY ($3::uuid[]) AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > $4)`,
    [place.subAccountId, place.accountId, contactIds, new Date(at)],
  );
}

const awardState = (a: AwardRow) => ({ badgeId: a.badge_id, contactId: a.contact_id, source: a.source, awardedAt: a.awarded_at.toISOString(), expiresAt: a.expires_at?.toISOString() ?? null, revokedAt: a.revoked_at?.toISOString() ?? null });

export function logAward(context: ToolContext, before: AwardRow | null, after: AwardRow): void {
  context.activity.change({
    recordKind: BADGE_AWARD_LINE,
    recordId: after.id,
    before: before === null ? null : json(awardState(before)),
    after: json(awardState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export const awardUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_badge_awards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as { revokedAt?: string | null } | null;
    const row = await one<{ version: string }>(
      db,
      'UPDATE membership_badge_awards SET revoked_at = $4::timestamptz, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      [place.subAccountId, place.accountId, id, s === null ? new Date(0).toISOString() : (s.revokedAt ?? null)],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export async function insertAward(context: ToolContext, db: ClientBase, place: Place, badge: ObjectRow<Partial<BadgeData>>, contactId: string, source: AwardRow['source']): Promise<AwardRow> {
  const at = context.now();
  const days = badge.data.expiresDays ?? null;
  const row = await one<AwardRow>(
    db,
    `INSERT INTO membership_badge_awards AS a (sub_account_id, account_id, id, badge_id, contact_id, source, awarded_by, awarded_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9) RETURNING ${AWARD_COLUMNS}`,
    [place.subAccountId, place.accountId, uuidv7(), badge.id, contactId, source, JSON.stringify(actor(context)), new Date(at), days === null ? null : new Date(at + days * 86_400_000)],
  );
  if (!row) throw new Error('a badge award came back empty');
  logAward(context, null, row);
  context.activity.event({ type: BADGE_AWARDED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, badgeId: badge.id, awardId: row.id, source } });
  return row;
}

export async function awardByRule(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  contactId: string,
  moment: { on: 'course-completed'; courseId: string } | { on: 'level'; level: number } | { on: 'group-joined'; communityId: string },
): Promise<void> {
  const badges = await listObjects<Partial<BadgeData>>(db, place, 'badge');
  for (const badge of badges) {
    const rule = badge.data.rule;
    if (!rule || rule.on !== moment.on) continue;
    if (rule.on === 'course-completed' && moment.on === 'course-completed' && rule.courseId !== null && rule.courseId !== moment.courseId) continue;
    if (rule.on === 'level' && moment.on === 'level' && rule.level !== moment.level) continue;
    if (rule.on === 'group-joined' && moment.on === 'group-joined' && rule.communityId !== null && rule.communityId !== moment.communityId) continue;
    if (await heldAward(db, place, badge.id, contactId)) continue;
    await insertAward(context, db, place, badge, contactId, 'rule');
  }
}
