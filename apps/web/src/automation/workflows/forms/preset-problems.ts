// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MessageKey, Translate } from '../../../i18n/translator.ts';
import { choiceIdOf, nameOf } from '../steps.ts';
import type { Definition, Step } from '../types.ts';
import type { ToolPreset } from './about.ts';

type Said = { label: MessageKey } | { says: MessageKey };

const label = (key: MessageKey): Said => ({ label: key });
const opportunity = label('automation.panel.presets.whichOpportunity');
const mergeWith: Said = { says: 'automation.panel.presetProblem.mergeWith' };

const PRESET_FIELDS = {
  dnd: { on: label('automation.panel.dnd.state'), channels: label('automation.panel.dnd.channels') },
  'engagement-score': { action: label('automation.panel.engagementScore.action'), points: label('automation.panel.engagementScore.points') },
  'verify-email': {},
  'link-records': { labelId: label('automation.panel.presets.linkLabel'), toId: label('automation.panel.presets.linkTo') },
  'unlink-records': { labelId: label('automation.panel.presets.linkLabel'), toId: label('automation.panel.presets.linkedTo') },
  'merge-contacts': { keepId: mergeWith, mergeId: mergeWith },
  'internal-comment': { body: label('automation.panel.comment.body'), mentionIds: label('automation.panel.comment.mentions') },
  'custom-value': { id: label('automation.panel.presets.customValue'), value: label('automation.panel.presets.newValue') },
  'ai-replies': { on: label('automation.panel.aiReplies.state') },
  'booking-link': { calendarId: label('automation.panel.calendar') },
  'appointment-note': { body: label('automation.panel.noteBody') },
  'opportunity-owner': { recordId: opportunity, ownerId: label('automation.panel.presets.owner') },
  'remove-opportunity-owner': { recordId: opportunity },
  'opportunity-add-followers': { recordId: opportunity, userIds: label('automation.panel.presets.followers') },
  'opportunity-remove-followers': { recordId: opportunity, userIds: label('automation.panel.presets.followers') },
  'update-opportunity': { id: opportunity, name: label('automation.panel.presets.opportunityName'), value: label('automation.panel.dealValue'), source: label('automation.panel.presets.opportunitySource') },
  'move-opportunity': { id: opportunity, pipelineId: label('automation.panel.pipeline'), stageId: label('automation.panel.stage') },
  'opportunity-status': { id: opportunity, status: label('automation.panel.opportunityStatus'), lostReason: label('automation.panel.presets.lostReason') },
  'remove-found-opportunity': { id: opportunity },
  'send-document': { templateId: label('automation.panel.document.template') },
  'send-document-send': { channels: label('automation.panel.document.sendBy'), message: label('automation.panel.document.message') },
  'leaderboard-points': { points: label('automation.panel.presets.points'), note: label('automation.panel.presets.pointsNote') },
  'issue-certificate': { templateId: label('automation.panel.presets.certificate') },
  'ad-conversion': {
    adAccountId: label('automation.panel.presets.adAccount'),
    name: label('automation.panel.presets.conversionName'),
    valueMicros: label('automation.panel.presets.conversionValue'),
  },
  'slack-post': { connectionId: label('automation.panel.presets.slackWorkspace'), channel: label('automation.panel.presets.slackChannel'), text: label('automation.panel.presets.slackText') },
} as const satisfies Record<ToolPreset, Readonly<Record<string, Said>>>;

const empty = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.every((v) => typeof v === 'string' && v.trim() === ''));

function presetField(definition: Definition, path: string): { step: Step; preset: ToolPreset; field: string } | null {
  const at = path.startsWith('definition.') ? path.slice('definition.'.length) : path;
  for (const step of definition.steps) {
    const prefix = `steps.${step.id}.input`;
    if (step.kind !== 'tool' || (at !== prefix && !at.startsWith(`${prefix}.`))) continue;
    const preset = choiceIdOf(step);
    if (preset === undefined || !Object.hasOwn(PRESET_FIELDS, preset)) return null;
    return { step, preset: preset as ToolPreset, field: at.slice(prefix.length + 1).split('.')[0] ?? '' };
  }
  return null;
}

const NAMED_STEP = /\b([Ss])teps? ([A-Za-z0-9_-]+)\b/g;
const LEADS_NOWHERE = /^The (?:step leads to|trigger starts at) step [A-Za-z0-9_-]+, which is not in the workflow\.$/;

export function withStepNames(definition: Definition, message: string, t: Translate): string {
  if (LEADS_NOWHERE.test(message)) return t('automation.problem.leadsNowhere');
  return message.replace(NAMED_STEP, (whole, s: string, id: string) => {
    const name = nameOf(definition, id, t);
    return name === null ? whole : `${s === 'S' ? 'The step' : 'the step'} “${name}”`;
  });
}

export function problemWords(definition: Definition, problem: { path: string; message: string }, t: Translate): string {
  const found = presetField(definition, problem.path);
  if (!found) return withStepNames(definition, problem.message, t);
  const fields: Readonly<Record<string, Said>> = PRESET_FIELDS[found.preset];
  if (found.field === '' && Object.values(fields).includes(opportunity) && /Find opportunity/.test(problem.message)) return t('automation.panel.presetProblem.needsFind');
  const said = Object.hasOwn(fields, found.field) ? fields[found.field] : undefined;
  if (said === undefined) return t('automation.panel.presetProblem.other');
  if ('says' in said) return t(said.says);
  const input = found.step['input'];
  const value = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>)[found.field] : undefined;
  return t(empty(value) ? 'automation.panel.presetProblem.empty' : 'automation.panel.presetProblem.invalid', { field: t(said.label) });
}
