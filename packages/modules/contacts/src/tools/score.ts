// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, RecordId, dbOf, findRecords, forbidden, holdRecords, invalid, kept, lockRecords, placeOf, recordTool, type Place, type RecordUndoTarget } from '@mados/record-core';
import { DueEvent, LISTENER_EVENT, takeDue } from '@mados/engine';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import type { ClientBase } from 'pg';
import { fieldsFor, visibleContact } from '../contact.ts';
import {
  APPLY_TOOL,
  RULES_SET_TOOL,
  SCORE_LIMIT,
  SCORE_TRIGGERS,
  ScoreRule,
  ScoreRuleInput,
  boundedScore,
  countEvent,
  foreignOption,
  loadScoreRules,
  lockScore,
  logScore,
  logScoreRules,
  ruleOptions,
  scoreRulesOut,
  scoreSnapshot,
  takeBack,
  writeScore,
  writeScoreRules,
} from '../score.ts';
import { KIND, hiddenOwn, loadRows } from '../store.ts';

const MAX_RULES = 50;

const Rules = z.object({ rules: z.array(ScoreRule) });

async function refuseHiddenScore(context: ToolContext, db: ClientBase, place: Place, doing: string): Promise<void> {
  if (hiddenOwn((await fieldsFor(context, db, place)).hidden).has('engagementScore')) throw forbidden(`Your Role hides Contacts' engagement score, so it cannot ${doing}.`);
}

export const scoreUndoTarget: RecordUndoTarget = {
  judgesItself: true,
  async lockVersion(db, place, contactId) {
    await lockRecords(db, place, [contactId]);
    const record = (await findRecords(db, place, [contactId])).get(contactId);
    if (record?.kind !== KIND || record.deletedAt !== null) return null;
    if ((await loadRows(db, place, [contactId])).get(contactId)?.erasedAt !== null) return null;
    return (await lockScore(db, place, contactId)).version;
  },
  async restore(db, place, contactId, state, was) {
    const back = await takeBack(db, place, contactId, state, was);
    if (back !== null) return { version: back.to.version, put: { before: scoreSnapshot(back.from.score), after: scoreSnapshot(back.to.score) } };
    const now = await lockScore(db, place, contactId);
    return { version: now.version, put: { before: scoreSnapshot(now.score), after: scoreSnapshot(now.score) } };
  },
  async mayUndo(context, place) {
    await refuseHiddenScore(context, dbOf(context), place, 'take a change of it back');
  },
};

const EXAMPLE_RULES = [
  { event: 'email-opened', points: 1, cap: { points: 10, days: 30 } },
  { event: 'form-submitted', points: 10 },
  { event: 'appointment-booked', points: 20 },
  { event: 'page-visited', points: 2, path: '/pricing', cap: { points: 20, days: 7 } },
] as const;

export function scoreTools(): AnyTool[] {
  const rulesGet = recordTool({
    name: 'contacts.engagement-score.rules.get',
    title: 'Read the engagement score rules',
    description:
      "The Sub-account's engagement score rules, in order: what a Contact does (opens or clicks an email, sends a form, books an appointment, views a page, pays, sends a message), the points each time, any narrower choice (a form, a Calendar, an email template, a page's path, a Channel) and any cap per Contact.",
    input: z.object({}),
    output: Rules,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => scoreRulesOut(await loadScoreRules(dbOf(context), placeOf(context.tenant))),
  });

  const rulesSet = recordTool({
    name: RULES_SET_TOOL,
    title: 'Set the engagement score rules',
    description:
      "Replaces the Sub-account's engagement score rules with these, in order. Each rule gives (or, with negative points, takes away) points every time a Contact does its event, narrowed by formId, calendarId, templateId, path or channel where its event takes one, and capped per Contact when it has a cap. Keep a rule's id to keep what it counted (its cap goes on); a rule given without an id that is the same as a kept one is that rule, so the same rules sent again change nothing; a rule left out stops counting. Rules count events from now on; scores already given stay. Each event counts once per rule, however often it is handed on.",
    input: z.object({ rules: z.array(ScoreRuleInput).max(MAX_RULES) }),
    output: Rules,
    tables: ['contact_score_rules'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ rules: [...EXAMPLE_RULES] }, { rules: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadScoreRules(db, place, true);
      const known = new Set(before.rules.map((r) => r.id));
      const seen = new Set<string>();
      const given = input.rules.map((rule, i) => {
        if (rule.id !== undefined) {
          if (!known.has(rule.id)) throw invalid(`rules.${i}.id`, `There is no rule ${rule.id}; leave the id out for a new rule.`);
          if (seen.has(rule.id)) throw invalid(`rules.${i}.id`, `The rule ${rule.id} is named twice.`);
          seen.add(rule.id);
        }
        const foreign = foreignOption(rule);
        if (foreign !== null) throw invalid(`rules.${i}.${foreign}`, `A rule on ${rule.event} takes no ${foreign}.`);
        const { id, cap, ...rest } = rule;
        return { id, rule: { ...rest, cap: cap ?? null } };
      });
      const free = before.rules.filter((r) => !seen.has(r.id));
      const next: ScoreRule[] = given.map(({ id, rule }) => {
        if (id !== undefined) return { ...rule, id };
        const same = free.findIndex((kept) => sameValue(Object.fromEntries(Object.entries(kept).filter(([k]) => k !== 'id')), rule));
        const [match] = same === -1 ? [] : free.splice(same, 1);
        return { ...rule, id: match?.id ?? uuidv7() };
      });
      if (sameValue(next, before.rules)) return kept(context, scoreRulesOut(before));
      const version = await writeScoreRules(db, place, next);
      logScoreRules(context, before, { ...before, rules: next, version });
      return { rules: next };
    },
  });

  const modify = recordTool({
    name: 'contacts.engagement-score.modify',
    title: "Change a Contact's engagement score",
    description: `Adds points to a Contact's engagement score, subtracts them, or sets it to a number (from -${SCORE_LIMIT} to ${SCORE_LIMIT}). A change shows in the Activity log and can be undone; workflows triggered by a change of the score start on it.`,
    input: z.object({
      id: RecordId,
      action: z.enum(['add', 'subtract', 'set']),
      points: z.number().int().min(-SCORE_LIMIT).max(SCORE_LIMIT).describe('The points to add or subtract (0 or more), or the score to set.'),
    }),
    output: z.object({ id: RecordId, engagementScore: z.number().int(), previousScore: z.number().int() }),
    tables: ['contact_scores'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [
      { id: EXAMPLE_ID, action: 'add', points: 10 },
      { id: EXAMPLE_ID, action: 'subtract', points: 5 },
      { id: EXAMPLE_ID, action: 'set', points: 0 },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.action !== 'set' && input.points < 0) throw invalid('points', `Give the points to ${input.action} as 0 or more.`);
      await refuseHiddenScore(context, db, place, 'change it');
      await holdRecords(db, place, [input.id]);
      const { record } = await visibleContact(context, place, input.id);
      const before = await lockScore(db, place, record.id);
      const target = input.action === 'set' ? input.points : before.score + (input.action === 'add' ? input.points : -input.points);
      const score = boundedScore(target);
      const out = { id: record.id, engagementScore: score, previousScore: before.score };
      if (score === before.score) return kept(context, out);
      logScore(context, record.id, before, { score, version: await writeScore(db, place, record.id, score) });
      return out;
    },
  });

  const none = (contactId: string | null) => ({ contactId, counted: false, points: 0, engagementScore: null });
  const apply = recordTool({
    name: APPLY_TOOL,
    title: 'Count an event toward an engagement score',
    description:
      "For the platform's trigger path only: a scoring rule took an event of a Contact's (handed on by Workflows' trigger tool, which reads the event once for workflows and rules alike), so its points go to the Contact's score within the rule's cap, once per event and rule however often the event is handed on. A rule removed since, or a Contact gone, in the trash or erased, counts nothing.",
    input: DueEvent,
    output: z.object({ contactId: RecordId.nullable(), counted: z.boolean(), points: z.number().int(), engagementScore: z.number().int().nullable() }),
    tables: ['contact_scores', 'contact_score_events'],
    actionClass: 'reversible',
    principals: ['system'],
    permission: { module: 'contacts', action: 'edit' },
    examples: [
      {
        eventId: EXAMPLE_ID,
        type: LISTENER_EVENT,
        recordKind: KIND,
        recordId: EXAMPLE_ID,
        data: { ruleId: EXAMPLE_ID, trigger: 'email.opened', options: {}, facts: { eventId: EXAMPLE_ID } },
        activityId: null,
        occurredAt: '2026-11-23T10:00:00.000Z',
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = input.recordKind === KIND ? input.recordId : null;
      if (contactId !== null) await holdRecords(db, place, [contactId]);
      const record = contactId === null ? undefined : (await findRecords(db, place, [contactId])).get(contactId);
      const row = contactId !== null && record?.kind === KIND ? (await loadRows(db, place, [contactId])).get(contactId) : undefined;
      if (!(await takeDue(db, input.eventId)) || input.type !== LISTENER_EVENT) return kept(context, none(contactId));
      if (contactId === null || !record || !row || record.deletedAt !== null || row.erasedAt !== null) return kept(context, none(contactId));
      const ruleId = typeof input.data['ruleId'] === 'string' ? input.data['ruleId'] : null;
      const facts = input.data['facts'];
      const source = facts !== null && typeof facts === 'object' ? (facts as Record<string, unknown>)['eventId'] : undefined;
      const eventId = z.uuid().safeParse(source);
      const rule = (await loadScoreRules(db, place)).rules.find((r) => r.id === ruleId);
      const options = input.data['options'];
      const same = rule !== undefined && input.data['trigger'] === SCORE_TRIGGERS[rule.event].trigger && sameValue(options !== null && typeof options === 'object' ? options : {}, ruleOptions(rule));
      if (!rule || !same || !eventId.success) return kept(context, none(contactId));
      const before = await lockScore(db, place, contactId);
      const points = await countEvent(db, place, rule, eventId.data, contactId, new Date(context.now()));
      if (points === null || points === 0) return kept(context, { ...none(contactId), counted: points === 0, engagementScore: before.score });
      const score = boundedScore(before.score + points);
      if (score === before.score) return kept(context, { contactId, counted: true, points: 0, engagementScore: before.score });
      logScore(context, contactId, before, { score, version: await writeScore(db, place, contactId, score) });
      return { contactId, counted: true, points: score - before.score, engagementScore: score };
    },
  });

  return [rulesGet, rulesSet, modify, apply];
}
