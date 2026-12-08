// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { recordTool } from '@mados/record-core';
import { AI_FEATURES, AI_REPLY_ESTIMATE } from '@mados/shared';
import { internalField, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import * as z from 'zod';
import { MODEL_KINDS } from '../ports.ts';

export const MODULE = 'ai';

export const AI_PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow-ai-step', 'workflow', 'app'];

export const SETTINGS_PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'];

export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().length(3) });

export const AiUsage = z.object({
  provider: z.string(),
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cost: Money.nullable(),
  ownKey: z.boolean(),
  cached: z.boolean(),
});

export const UsageFeature = z.enum([...AI_FEATURES, 'media']);

const File = z.object({ name: z.string().optional(), contentType: z.string().min(1), contentBase64: z.string() });
const Usage = z.object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() });

export const ModelReply = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string(), usage: Usage }),
  z.object({ kind: z.literal('tool-calls'), calls: z.array(z.object({ id: z.string(), tool: z.string(), input: z.unknown(), meta: z.record(z.string(), z.unknown()).optional() })), text: z.string().optional(), usage: Usage }),
  z.object({ kind: z.literal('image'), image: File, usage: Usage }),
  z.object({ kind: z.literal('transcript'), text: z.string(), seconds: z.number().nonnegative(), usage: Usage }),
  z.object({ kind: z.literal('speech'), audio: File, seconds: z.number().nonnegative(), usage: Usage }),
  z.object({ kind: z.literal('video'), video: File, seconds: z.number().nonnegative(), usage: Usage }),
  z.object({ kind: z.literal('embedding'), vectors: z.array(z.array(z.number())), usage: Usage }),
]);

export const GatewayInput = z.object({
  feature: UsageFeature,
  kind: z.enum(MODEL_KINDS).optional(),
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string().max(4_000_000) })).min(1).max(5_000),
  tools: z.array(z.object({ name: z.string().min(1).max(200), description: z.string().max(4_000).optional(), inputSchema: z.unknown().optional() })).max(200).optional(),
  files: z.array(File).max(10).optional(),
  agent: z.object({ kind: z.enum(['live-ai-agent', 'routine']), id: z.uuid(), name: z.string().max(200) }).optional(),
  turn: z.object({ id: z.string().min(1).max(200), maxCalls: z.number().int().min(1).max(50) }).optional(),
  tier: internalField(z.enum(['pro']), ['assistant.messages.send']).optional(),
  cacheSource: z.string().min(1).max(500).optional(),
  voice: z.string().min(1).max(200).optional(),
  seconds: z.number().int().min(1).max(60).optional(),
  responseSchema: z.record(z.string(), z.unknown()).optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
});

export const REPLY_ESTIMATE = AI_REPLY_ESTIMATE;
export const IMAGE_ESTIMATE = { amountMicros: 40_000, currency: 'USD', description: 'One AI image' } as const;
export const EMBED_ESTIMATE = { amountMicros: 1_000, currency: 'USD', description: 'Embedding the text through the AI gateway' } as const;
export const VIDEO_ESTIMATE = { amountMicros: 2_000_000, currency: 'USD', description: 'A short AI video, a few seconds long' } as const;

type Defaults = 'principals' | 'copy';

export function aiTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults | 'scope' | 'caps' | 'spends' | 'consent' | 'exposure' | 'sensitive' | 'undo'> &
    Partial<Pick<ToolDefinition<I, O>, Defaults | 'scope' | 'caps' | 'spends' | 'consent' | 'exposure' | 'sensitive' | 'undo'>>,
): ToolDefinition<I, O> {
  return recordTool({
    principals: AI_PRINCIPALS,
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "AI usage and keys are the Sub-account's own, not setup a Snapshot copies." },
    ...definition,
  });
}
