// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { MessageKey } from '../../../i18n/translator.ts';
import { choiceIdOf, kindWords, type STEP_CHOICES } from '../steps.ts';
import type { Step } from '../types.ts';

export const PANEL_KINDS = [
  'send', 'channel-window', 'interactive', 'comment-reply', 'call', 'ai-call', 'voicemail-drop', 'phone-menu', 'notify', 'task', 'manual-action', 'tags',
  'copy-contact', 'update', 'find-create', 'assign', 'note', 'delete', 'opportunity', 'book-appointment', 'appointment-status', 'review-request', 'invoice', 'charge', 'offer-access',
  'badge', 'channel-access', 'affiliate', 'webhook', 'workflow', 'approval', 'tool', 'app-action', 'wait', 'if-else', 'goto', 'split', 'ab-test',
  'router', 'loop', 'goal', 'formatter', 'code', 'ai', 'find-opportunity', 'conversation', 'log-call', 'drip',
] as const;

export type ToolPreset = Exclude<Extract<(typeof STEP_CHOICES)[number], { kind: 'tool' }>['id'], 'tool'>;

const TOOL_PRESET_ABOUT = {
  dnd: 'automation.panel.about.dnd',
  'engagement-score': 'automation.panel.about.engagement-score',
  'verify-email': 'automation.panel.about.verify-email',
  'link-records': 'automation.panel.about.link-records',
  'unlink-records': 'automation.panel.about.unlink-records',
  'merge-contacts': 'automation.panel.about.merge-contacts',
  'internal-comment': 'automation.panel.about.internal-comment',
  'custom-value': 'automation.panel.about.custom-value',
  'ai-replies': 'automation.panel.about.ai-replies',
  'booking-link': 'automation.panel.about.booking-link',
  'appointment-note': 'automation.panel.about.appointment-note',
  'opportunity-owner': 'automation.panel.about.opportunity-owner',
  'remove-opportunity-owner': 'automation.panel.about.remove-opportunity-owner',
  'opportunity-add-followers': 'automation.panel.about.opportunity-add-followers',
  'opportunity-remove-followers': 'automation.panel.about.opportunity-remove-followers',
  'update-opportunity': 'automation.panel.about.update-opportunity',
  'move-opportunity': 'automation.panel.about.move-opportunity',
  'opportunity-status': 'automation.panel.about.opportunity-status',
  'remove-found-opportunity': 'automation.panel.about.remove-found-opportunity',
  'send-document': 'automation.panel.about.send-document',
  'send-document-send': 'automation.panel.about.send-document-send',
  'leaderboard-points': 'automation.panel.about.leaderboard-points',
  'issue-certificate': 'automation.panel.about.issue-certificate',
  'ad-conversion': 'automation.panel.about.ad-conversion',
  'slack-post': 'automation.panel.about.slack-post',
} as const satisfies Record<ToolPreset, MessageKey>;

const toolPresetAbout = (step: Step): MessageKey | undefined => {
  const preset = choiceIdOf(step);
  return preset !== undefined && Object.hasOwn(TOOL_PRESET_ABOUT, preset) ? TOOL_PRESET_ABOUT[preset as ToolPreset] : undefined;
};

export function panelKindName(step: Step): MessageKey {
  return kindWords(step);
}

export function panelKindAbout(step: Step): MessageKey | null {
  if (step.kind === 'tags') return step['action'] === 'remove' ? 'automation.panel.about.remove-tag' : 'automation.panel.about.add-tag';
  if (step.kind === 'workflow') return step['action'] === 'add' ? 'automation.panel.about.add-to-workflow' : 'automation.panel.about.remove-from-workflow';
  if (step.kind === 'send') return step['channel'] === 'email' ? 'automation.panel.about.email' : step['channel'] === 'sms' ? 'automation.panel.about.sms' : 'automation.panel.about.send';
  if (step.kind === 'opportunity' && step['action'] === 'remove') return 'automation.panel.about.remove-opportunity';
  if (step.kind === 'tool') {
    const preset = toolPresetAbout(step);
    if (preset) return preset;
  }
  return (PANEL_KINDS as readonly string[]).includes(step.kind) ? (`automation.panel.about.${step.kind}` as MessageKey) : null;
}
