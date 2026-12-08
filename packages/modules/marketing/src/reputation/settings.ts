// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, one, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { ObjectKind, Row } from '../objects.ts';

export const SETTINGS: ObjectKind = {
  kind: 'reputation-settings',
  table: 'reputation_settings',
  jsonArrays: ['ai_agents'],
  columns: [
    'notify_user_ids',
    'request_channel',
    'request_message',
    'request_subject',
    'cooldown_days',
    'ai_mode',
    'ai_wait',
    'ai_wait_unit',
    'ai_instructions',
    'ai_agents',
    'spam_check',
    'balancing',
    'primary_source_id',
    'custom_link',
    'request_channels',
    'platforms',
    'reviews_summary_on',
    'reviews_summary',
    'reviews_summary_at',
    'reviews_summary_count',
  ],
  remove: {
    notify_user_ids: [],
    request_channel: 'sms',
    request_message: null,
    request_subject: null,
    cooldown_days: 30,
    ai_mode: 'off',
    ai_wait: 0,
    ai_wait_unit: 'minutes',
    ai_instructions: null,
    ai_agents: [],
    spam_check: false,
    balancing: true,
    primary_source_id: null,
    custom_link: null,
    request_channels: {},
    platforms: [],
    reviews_summary_on: false,
  },
};

export const RequestChannel = z.enum(['sms', 'email', 'whatsapp']);
export type RequestChannel = z.output<typeof RequestChannel>;
export const AiMode = z.enum(['auto', 'suggest', 'off']);
export type AiMode = z.output<typeof AiMode>;

export const AiTone = z.enum(['friendly', 'professional', 'warm', 'enthusiastic', 'apologetic', 'concise']);
const TONE_WORDS: Readonly<Record<z.output<typeof AiTone>, string>> = {
  friendly: 'friendly and relaxed',
  professional: 'professional and courteous',
  warm: 'warm and personal',
  enthusiastic: 'upbeat and enthusiastic',
  apologetic: 'sincerely apologetic, owning the problem and offering to put it right',
  concise: 'brief: two sentences at most',
};

export const AiAgent = z.object({
  name: z.string().trim().min(1).max(60),
  ratings: z.array(z.number().int().min(1).max(5)).min(1).max(5),
  sites: z.array(z.string().trim().min(1).max(63)).max(20),
  tone: AiTone,
  instructions: z.string().trim().max(500).nullable(),
  mode: AiMode,
});
export type AiAgent = z.output<typeof AiAgent>;
export const MAX_AI_AGENTS = 10;

export function keptAgents(agents: readonly AiAgent[]): AiAgent[] {
  return agents.map((a) => ({ ...a, ratings: [...new Set(a.ratings)].sort((x, y) => x - y), sites: [...new Set(a.sites)], instructions: a.instructions === '' ? null : a.instructions }));
}

function agentsOf(stored: unknown): AiAgent[] {
  if (!Array.isArray(stored)) return [];
  const out: AiAgent[] = [];
  for (const item of stored) {
    const parsed = AiAgent.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.slice(0, MAX_AI_AGENTS);
}

export function agentFor(settings: Pick<Settings, 'aiAgents'>, rating: number, site: string): AiAgent | null {
  return settings.aiAgents.find((a) => a.ratings.includes(rating) && (a.sites.length === 0 || a.sites.includes(site))) ?? null;
}

export function aiInstructionsFor(settings: Pick<Settings, 'aiInstructions'>, agent: AiAgent | null): string | null {
  if (agent === null) return settings.aiInstructions;
  return [`Write in a ${TONE_WORDS[agent.tone]} tone.`, agent.instructions ?? ''].join(' ').trim().slice(0, 500);
}
export const WaitUnit = z.enum(['minutes', 'hours', 'days']);
export const RepeatUnit = z.enum(['hours', 'days']);

export const RequestTemplate = z.object({
  id: Id,
  name: z.string().trim().min(1).max(100),
  subject: z.string().trim().max(200).nullable(),
  body: z.string().trim().min(1).max(1_600),
  live: z.boolean(),
});
export type RequestTemplate = z.output<typeof RequestTemplate>;

export const ChannelSettings = z.object({
  enabled: z.boolean(),
  delay: z.object({ value: z.number().int().min(0).max(10_000), unit: WaitUnit }),
  repeat: z.object({ every: z.number().int().min(0).max(1_000), unit: RepeatUnit }),
  maxRetries: z.number().int().min(0).max(10),
  sender: z.string().trim().min(1).max(320).nullable(),
  senderName: z.string().trim().min(1).max(100).nullable(),
  templates: z.array(RequestTemplate).max(20),
});
export type ChannelSettings = z.output<typeof ChannelSettings>;

const CHANNEL_DEFAULT: ChannelSettings = {
  enabled: true,
  delay: { value: 0, unit: 'minutes' },
  repeat: { every: 0, unit: 'days' },
  maxRetries: 3,
  sender: null,
  senderName: null,
  templates: [],
};

function channelOf(stored: unknown): ChannelSettings {
  const raw = stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...CHANNEL_DEFAULT };
  for (const key of Object.keys(CHANNEL_DEFAULT) as (keyof ChannelSettings)[]) {
    const field = ChannelSettings.shape[key].safeParse(raw[key]);
    if (field.success) out[key] = field.data;
  }
  return out as ChannelSettings;
}

export interface Settings {
  channel: RequestChannel;
  message: string | null;
  subject: string | null;
  cooldownDays: number;
  notifyUserIds: string[];
  aiMode: AiMode;
  aiWait: { value: number; unit: z.output<typeof WaitUnit> };
  aiInstructions: string | null;
  aiAgents: AiAgent[];
  spamCheck: boolean;
  balancing: boolean;
  primarySourceId: string | null;
  customLink: string | null;
  channels: Record<RequestChannel, ChannelSettings>;
  platforms: string[];
  reviewsSummary: { on: boolean; text: string | null; at: string | null; count: number | null };
}

export async function loadSettingsRow(db: ClientBase, place: Place, lock = false): Promise<Row | undefined> {
  return one<Row>(db, `SELECT * FROM reputation_settings WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId]);
}

export function settingsFrom(row: Row | undefined): Settings {
  const channels = row?.['request_channels'] !== null && typeof row?.['request_channels'] === 'object' ? (row['request_channels'] as Record<string, unknown>) : {};
  const at = row?.['reviews_summary_at'];
  return {
    channel: RequestChannel.safeParse(row?.['request_channel']).data ?? 'sms',
    message: (row?.['request_message'] as string | null | undefined) ?? null,
    subject: (row?.['request_subject'] as string | null | undefined) ?? null,
    cooldownDays: row === undefined ? 30 : Number(row['cooldown_days']),
    notifyUserIds: (row?.['notify_user_ids'] as string[] | undefined) ?? [],
    aiMode: AiMode.safeParse(row?.['ai_mode']).data ?? 'off',
    aiWait: { value: row === undefined ? 0 : Number(row['ai_wait']), unit: WaitUnit.safeParse(row?.['ai_wait_unit']).data ?? 'minutes' },
    aiInstructions: (row?.['ai_instructions'] as string | null | undefined) ?? null,
    aiAgents: agentsOf(row?.['ai_agents']),
    spamCheck: row?.['spam_check'] === true,
    balancing: row === undefined ? true : row['balancing'] !== false,
    primarySourceId: (row?.['primary_source_id'] as string | null | undefined) ?? null,
    customLink: (row?.['custom_link'] as string | null | undefined) ?? null,
    channels: { sms: channelOf(channels['sms']), email: channelOf(channels['email']), whatsapp: channelOf(channels['whatsapp']) },
    platforms: (row?.['platforms'] as string[] | undefined) ?? [],
    reviewsSummary: {
      on: row?.['reviews_summary_on'] === true,
      text: (row?.['reviews_summary'] as string | null | undefined) ?? null,
      at: at instanceof Date ? at.toISOString() : typeof at === 'string' ? at : null,
      count: row?.['reviews_summary_count'] === null || row?.['reviews_summary_count'] === undefined ? null : Number(row['reviews_summary_count']),
    },
  };
}

export async function settingsOf(db: ClientBase, place: Place): Promise<Settings> {
  return settingsFrom(await loadSettingsRow(db, place));
}

export async function notifyNewReviews(db: ClientBase, place: Place): Promise<string[]> {
  return (await settingsOf(db, place)).notifyUserIds;
}

export function waitMs(wait: { value: number; unit: 'minutes' | 'hours' | 'days' }): number {
  const unit = wait.unit === 'days' ? 86_400_000 : wait.unit === 'hours' ? 3_600_000 : 60_000;
  return wait.value * unit;
}

export function liveTemplate(channel: ChannelSettings): RequestTemplate | null {
  return channel.templates.find((t) => t.live) ?? null;
}
