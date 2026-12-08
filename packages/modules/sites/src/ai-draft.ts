// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, recordUsage, type ToolCaller, type ToolContext, type ToolErrorBody } from '@mados/tools';
import type { SiteNode } from './format.ts';

export const DRAFT = 'ai.text.draft';
export const TURN_DRAFT = 'ai.turns.draft';
export const REPLY_MICROS = 30_000;
const AI_ITEM = 'ai';

export const costOf = (answers: number) => ({ amountMicros: answers * REPLY_MICROS, currency: 'USD' });

const FUND = 'Fund the Wallet (Settings, Wallet, top up), then try again.';

export async function holdRun(context: ToolContext, answers: number): Promise<string | null> {
  const held = await context.reserve({ item: AI_ITEM, units: answers });
  if (held?.status === 'refused') throw new ToolError({ code: 'quota_exceeded', message: `The Wallet is too low to cover this AI run (${held.message}). ${FUND}` });
  return held?.id ?? null;
}

export function releaseRun(context: ToolContext, key: string, holdId: string | null): void {
  if (holdId !== null) recordUsage(context.activity, { key: `sites:${key}`, item: AI_ITEM, quantity: 0, reservationId: holdId });
}

export function pageSchema(least: number, most: number): Record<string, unknown> {
  const section = { type: 'object', properties: { heading: { type: 'string' }, text: { type: 'string' } }, required: ['heading', 'text'], additionalProperties: false };
  return { type: 'object', properties: { title: { type: 'string' }, sections: { type: 'array', items: section, minItems: least, maxItems: most } }, required: ['title', 'sections'], additionalProperties: false };
}

export interface ModelAsk {
  brief: string;
  schema?: Record<string, unknown>;
  turn?: { id: string; maxCalls: number; hold?: boolean };
  platform?: boolean;
  fileIds?: readonly string[];
  images?: readonly { contentType: string; contentBase64: string }[];
  timeoutMs?: number;
  thinking?: 'low';
  key?: string;
}

export interface ModelAnswer {
  suggestion: string;
  usage: { cost: { amountMicros: number; currency: string } | null };
  callId?: string;
}

export async function askModel(tools: ToolCaller, ask: ModelAsk): Promise<ModelAnswer> {
  const input = {
    brief: ask.brief,
    ...(ask.schema === undefined ? {} : { responseSchema: ask.schema }),
    ...(ask.fileIds?.length ? { fileIds: ask.fileIds } : {}),
    ...(ask.timeoutMs === undefined ? {} : { timeoutMs: ask.timeoutMs }),
    ...(ask.thinking === undefined ? {} : { thinking: ask.thinking }),
  };
  if (ask.platform === true && ask.turn === undefined) throw new Error('a background step asks the model only on its held turn');
  const drafted = await tools.call(
    ask.platform === true ? TURN_DRAFT : DRAFT,
    ask.platform === true && ask.turn !== undefined
      ? { ...input, turn: { id: ask.turn.id, maxCalls: ask.turn.maxCalls } }
      : { action: 'draft', ...input, ...(ask.images?.length ? { images: ask.images } : {}), ...(ask.turn === undefined ? {} : { turn: ask.turn }) },
    ask.key === undefined ? {} : { key: ask.key },
  );
  if (!drafted.ok) throw new ToolError(drafted.error);
  return drafted.data as ModelAnswer;
}

export async function askDraft(tools: ToolCaller, ask: ModelAsk): Promise<unknown> {
  return answerJson((await askModel(tools, ask)).suggestion);
}

export async function draftJson(context: ToolContext, brief: string, schema: Record<string, unknown>, turn?: { id: string; maxCalls: number; hold: boolean }): Promise<unknown> {
  let answer: ModelAnswer;
  try {
    answer = await askModel(context.tools, { brief, schema, ...(turn === undefined ? {} : { turn }) });
  } catch (error) {
    throw error instanceof ToolError ? draftRefusal(error.body) : error;
  }
  return answerJson(answer.suggestion);
}

export function draftRefusal(error: ToolErrorBody): ToolError {
  if (error.code === 'quota_exceeded') return new ToolError({ code: 'quota_exceeded', message: `${error.message} ${FUND}` });
  if (error.code === 'forbidden' || error.code === 'approval_required') return new ToolError(error);
  return new ToolError({ code: 'internal', message: 'The generation failed: the AI could not answer. Nothing was kept and nothing was charged; try again in a moment.' });
}

export function answerJson(suggestion: string): unknown {
  const text = suggestion.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ToolError({ code: 'internal', message: 'The generation failed: the AI did not answer in the form asked. Nothing was kept and nothing was charged; try again.' });
  }
}

export interface DraftedPage {
  title: string;
  sections: { heading: string; text: string }[];
}

export function draftedPage(value: unknown): DraftedPage {
  const page = value as { title?: unknown; sections?: unknown };
  const sections = Array.isArray(page.sections) ? page.sections : [];
  const read = sections
    .map((s: { heading?: unknown; text?: unknown }) => ({ heading: typeof s.heading === 'string' ? s.heading.trim().slice(0, 300) : '', text: typeof s.text === 'string' ? s.text.trim().slice(0, 5000) : '' }))
    .filter((s) => s.heading !== '' || s.text !== '');
  const title = typeof page.title === 'string' ? page.title.trim().slice(0, 300) : '';
  if (title === '' || read.length === 0) throw new ToolError({ code: 'internal', message: 'The generation failed: the AI answered a page with no title or sections. Nothing was kept and nothing was charged; try again.' });
  return { title, sections: read.slice(0, 20) };
}

export function bodyOf(page: DraftedPage, firstHeading: 1 | 2 = 1): SiteNode[] {
  return page.sections.map((s, i) => ({
    type: 'section',
    children: [
      ...(s.heading === '' ? [] : [{ type: 'heading', props: { text: s.heading, level: i === 0 ? firstHeading : 2 } }]),
      ...(s.text === '' ? [] : [{ type: 'text', props: { text: s.text } }]),
    ],
  }));
}
