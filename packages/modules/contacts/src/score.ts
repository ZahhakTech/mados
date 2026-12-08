// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { derivedId, json, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { dropTriggerListeners, setTriggerListener } from '@mados/engine';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';

export const SCORE_LIMIT = 1_000_000;

export function boundedScore(score: number): number {
  return Math.max(-SCORE_LIMIT, Math.min(SCORE_LIMIT, Math.trunc(score)));
}

export const APPLY_TOOL = 'contacts.engagement-score.apply';
export const RULES_SET_TOOL = 'contacts.engagement-score.rules.set';
export const SCORE_RULES_KIND = 'contact-score-rules';
export const SCORE_KIND = 'contact-score';
const LISTENER_KEY = 'contacts.engagement-score:';

export const SCORE_EVENTS = ['email-opened', 'email-clicked', 'form-submitted', 'appointment-booked', 'page-visited', 'payment-received', 'message-received'] as const;
export type ScoreEvent = (typeof SCORE_EVENTS)[number];

const OPTION_NAMES = ['formId', 'calendarId', 'templateId', 'path', 'channel'] as const;
type OptionName = (typeof OPTION_NAMES)[number];

export const MESSAGE_CHANNELS = ['sms', 'email', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat'] as const;

export const SCORE_TRIGGERS: Readonly<Record<ScoreEvent, { trigger: string; types: readonly string[]; options: readonly OptionName[] }>> = {
  'email-opened': { trigger: 'email.opened', types: ['email.opened'], options: [] },
  'email-clicked': { trigger: 'email.clicked', types: ['email.clicked'], options: ['templateId'] },
  'form-submitted': { trigger: 'form.submitted', types: ['sites.form.submitted'], options: ['formId'] },
  'appointment-booked': { trigger: 'appointment.booked', types: ['calendars.booking.created'], options: ['calendarId'] },
  'page-visited': { trigger: 'page.viewed', types: ['sites.page.viewed'], options: ['path'] },
  'payment-received': { trigger: 'payment.received', types: ['payments.payment.succeeded'], options: [] },
  'message-received': { trigger: 'message.received', types: ['conversations.message.received'], options: ['channel'] },
};

export const ScoreCap = z.object({
  points: z.number().int().min(1).max(SCORE_LIMIT).describe('The most points this rule adds to (or takes from) one Contact.'),
  days: z.number().int().min(1).max(3650).nullable().default(null).describe('Counted over the last this many days; null counts every event the rule ever counted.'),
});

export const ScoreRuleInput = z.object({
  id: z.uuid().optional().describe('An existing rule kept (its counted events and cap go on); leave it out for a new rule.'),
  event: z.enum(SCORE_EVENTS).describe('What the Contact does.'),
  points: z
    .number()
    .int()
    .min(-1000)
    .max(1000)
    .refine((p) => p !== 0, 'A rule adds or takes away at least 1 point.')
    .describe('Points added each time (negative takes them away).'),
  formId: z.uuid().optional().describe('form-submitted only: just this form.'),
  calendarId: z.uuid().optional().describe('appointment-booked only: just this Calendar.'),
  templateId: z.uuid().optional().describe('email-clicked only: just emails of this template.'),
  path: z.string().trim().min(1).max(500).optional().describe("page-visited only: just this page's path, such as /pricing."),
  channel: z.enum(MESSAGE_CHANNELS).optional().describe('message-received only: just messages on this Channel.'),
  cap: ScoreCap.nullable().optional().describe('An optional cap per Contact; none by default.'),
});

export const ScoreRule = z.object({
  id: z.uuid(),
  event: z.enum(SCORE_EVENTS),
  points: z.number().int(),
  formId: z.uuid().optional(),
  calendarId: z.uuid().optional(),
  templateId: z.uuid().optional(),
  path: z.string().optional(),
  channel: z.enum(MESSAGE_CHANNELS).optional(),
  cap: z.object({ points: z.number().int(), days: z.number().int().nullable() }).nullable(),
});
export type ScoreRule = z.output<typeof ScoreRule>;

export interface ScoreRules {
  id: string;
  rules: ScoreRule[];
  version: number;
}

export function scoreRulesId(place: Place): string {
  return derivedId('contact-score-rules', place.accountId, place.subAccountId);
}

export function ruleOptions(rule: Pick<ScoreRule, 'event'> & { [K in OptionName]?: string | undefined }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SCORE_TRIGGERS[rule.event].options) {
    const value = rule[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function foreignOption(rule: Partial<Record<OptionName, unknown>> & { event: ScoreEvent }): OptionName | null {
  return OPTION_NAMES.find((name) => rule[name] !== undefined && !SCORE_TRIGGERS[rule.event].options.includes(name)) ?? null;
}

function parsed(value: unknown): ScoreRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((r) => {
    const got = ScoreRule.safeParse(r);
    return got.success ? [got.data] : [];
  });
}

export async function loadScoreRules(db: ClientBase, place: Place, lock = false): Promise<ScoreRules> {
  if (lock) {
    await db.query('INSERT INTO contact_score_rules (sub_account_id, account_id, id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [place.subAccountId, place.accountId, scoreRulesId(place)]);
  }
  const row = await one<{ id: string; rules: unknown; version: string }>(
    db,
    `SELECT id, rules, version FROM contact_score_rules WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
  return row ? { id: row.id, rules: parsed(row.rules), version: Number(row.version) } : { id: scoreRulesId(place), rules: [], version: 0 };
}

export async function writeScoreRules(db: ClientBase, place: Place, rules: readonly ScoreRule[]): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    'UPDATE contact_score_rules SET rules = $3, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 RETURNING version',
    [place.subAccountId, place.accountId, JSON.stringify(rules)],
  );
  await keepListening(db, rules);
  return Number(row?.version ?? 0);
}

async function keepListening(db: ClientBase, rules: readonly ScoreRule[]): Promise<void> {
  await dropTriggerListeners(db, `${LISTENER_KEY}%`);
  for (const rule of rules) {
    const { trigger, types } = SCORE_TRIGGERS[rule.event];
    await setTriggerListener(db, { key: `${LISTENER_KEY}${rule.id}`, tool: APPLY_TOOL, types, triggers: [{ kind: trigger, options: ruleOptions(rule) }], data: { ruleId: rule.id } });
  }
}

export const scoreRulesOut = (s: ScoreRules) => ({ rules: s.rules });

export function logScoreRules(context: ToolContext, before: ScoreRules, after: ScoreRules): void {
  context.activity.change({
    recordKind: SCORE_RULES_KIND,
    recordId: before.id,
    before: json(scoreRulesOut(before)),
    after: json(scoreRulesOut(after)),
    versionBefore: before.version,
    versionAfter: after.version,
  });
}

export const scoreRulesUndoTarget: RecordUndoTarget = {
  right: { module: 'contacts', action: 'manage-settings' },
  async lockVersion(db, place) {
    return (await loadScoreRules(db, place, true)).version;
  },
  async restore(db, place, _id, state) {
    const s = (state ?? {}) as { rules?: unknown };
    return { version: await writeScoreRules(db, place, parsed(s.rules)) };
  },
};

export interface Score {
  score: number;
  version: number;
}

export async function lockScores(db: ClientBase, place: Place, contactIds: readonly string[]): Promise<Map<string, Score>> {
  const ids = [...new Set(contactIds)].sort();
  const out = new Map<string, Score>();
  if (ids.length === 0) return out;
  await db.query(
    'INSERT INTO contact_scores (sub_account_id, account_id, contact_id) SELECT $1, $2, id FROM unnest($3::uuid[]) AS t(id) ORDER BY id ON CONFLICT DO NOTHING',
    [place.subAccountId, place.accountId, ids],
  );
  const found = await rows<{ contact_id: string; score: number; version: string }>(
    db,
    'SELECT contact_id, score, version FROM contact_scores WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = ANY ($3::uuid[]) ORDER BY contact_id FOR UPDATE',
    [place.subAccountId, place.accountId, ids],
  );
  for (const row of found) out.set(row.contact_id, { score: row.score, version: Number(row.version) });
  return out;
}

export async function readScore(db: ClientBase, place: Place, contactId: string): Promise<number> {
  const row = await one<{ score: number }>(db, 'SELECT score FROM contact_scores WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3', [place.subAccountId, place.accountId, contactId]);
  return row?.score ?? 0;
}

export async function lockScore(db: ClientBase, place: Place, contactId: string): Promise<Score> {
  return (await lockScores(db, place, [contactId])).get(contactId) ?? { score: 0, version: 0 };
}

export async function writeScore(db: ClientBase, place: Place, contactId: string, score: number): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    'UPDATE contact_scores SET score = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 RETURNING version',
    [place.subAccountId, place.accountId, contactId, boundedScore(score)],
  );
  if (!row) throw new Error(`the score of ${contactId} was not locked first`);
  return Number(row.version);
}

export const scoreSnapshot = (score: number) => ({ engagementScore: score });

export function scoreIn(snapshot: unknown): number | null {
  const value = snapshot !== null && typeof snapshot === 'object' ? (snapshot as { engagementScore?: unknown }).engagementScore : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function scoreLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown, hidden: ReadonlySet<string>): Promise<unknown> {
  if (!hidden.has('engagementScore') || snapshot === null || typeof snapshot !== 'object') return Promise.resolve(snapshot);
  return Promise.resolve(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'engagementScore')));
}

export function logScore(context: ToolContext, contactId: string, before: Score, after: Score): void {
  context.activity.change({
    recordKind: SCORE_KIND,
    recordId: contactId,
    before: scoreSnapshot(before.score),
    after: scoreSnapshot(after.score),
    versionBefore: before.version,
    versionAfter: after.version,
  });
}

export async function takeBack(db: ClientBase, place: Place, contactId: string, before: unknown, after: unknown): Promise<{ from: Score; to: Score } | null> {
  const was = scoreIn(before);
  const left = scoreIn(after);
  if (was === null || left === null || was === left) return null;
  const from = await lockScore(db, place, contactId);
  const score = boundedScore(from.score + was - left);
  return { from, to: { score, version: await writeScore(db, place, contactId, score) } };
}

export async function countEvent(db: ClientBase, place: Place, rule: ScoreRule, eventId: string, contactId: string, at: Date): Promise<number | null> {
  let points = rule.points;
  if (rule.cap !== null) {
    const [used] = await rows<{ used: string | null }>(
      db,
      `SELECT sum(abs(points)) AS used FROM contact_score_events
        WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND rule_id = $4
          AND ($5::integer IS NULL OR counted_at > $6::timestamptz - make_interval(days => $5::integer))`,
      [place.subAccountId, place.accountId, contactId, rule.id, rule.cap.days, at],
    );
    const room = Math.max(0, rule.cap.points - Number(used?.used ?? 0));
    points = Math.sign(points) * Math.min(Math.abs(points), room);
  }
  const counted = await rows(
    db,
    `INSERT INTO contact_score_events (sub_account_id, account_id, event_id, rule_id, contact_id, points, counted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING RETURNING event_id`,
    [place.subAccountId, place.accountId, eventId, rule.id, contactId, points, at],
  );
  return counted.length === 0 ? null : points;
}

export async function moveScoreEvents(db: ClientBase, place: Place, mergedId: string, keptId: string): Promise<void> {
  await db.query(
    'UPDATE contact_score_events SET contact_id = $4, merged_from = merged_from || contact_id WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3',
    [place.subAccountId, place.accountId, mergedId, keptId],
  );
}

export async function moveScoreEventsBack(db: ClientBase, place: Place, keptId: string, mergedId: string): Promise<void> {
  await db.query(
    `UPDATE contact_score_events SET contact_id = $4, merged_from = merged_from[1:cardinality(merged_from) - 1]
      WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND cardinality(merged_from) > 0 AND merged_from[cardinality(merged_from)] = $4`,
    [place.subAccountId, place.accountId, keptId, mergedId],
  );
}
