// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { GroundedAnswer } from '../grounded-search.ts';
import * as z from 'zod';
import { Money } from '../tools/shapes.ts';

export const Id = z.uuid();
const Instant = z.string();

export const ASSISTANT_FILE_LIMIT_BYTES = 25 * 1024 * 1024;
export const ASSISTANT_MAX_MODEL_CALLS = 25;
export const DISPATCH_CODE_TRIES = 3;

export const AttachedFile = z.object({ name: z.string().min(1).max(255), contentType: z.string().min(1).max(255), contentBase64: z.string() });
export type AttachedFile = z.output<typeof AttachedFile>;

export const CostEstimate = z.object({ amountMicros: z.number().int().nonnegative(), currency: z.string().length(3), description: z.string() });

export const PreviewCard = z.object({
  id: Id,
  status: z.enum(['open', 'confirmed', 'dismissed']),
  tool: z.string(),
  input: z.unknown(),
  summary: z.string(),
  recordIds: z.array(Id),
  recipients: z.array(z.object({ name: z.string(), address: z.string() })),
  cost: CostEstimate.nullable(),
});
export type PreviewCard = z.output<typeof PreviewCard>;

export const ToolCallMade = z.object({
  tool: z.string(),
  ok: z.boolean(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  entryId: Id.nullable(),
  result: z.unknown(),
});
export type ToolCallMade = z.output<typeof ToolCallMade>;

export const MessageStatus = z.enum(['done', 'working', 'stopped']);

export const Step = z.object({
  tool: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
  entryId: Id.nullable(),
  objectId: Id.nullable().optional(),
});

export function objectIdOf(result: unknown): string | null {
  const id = result !== null && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>)['id'] : undefined;
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
}

export const AssistantMessage = z.object({
  id: Id,
  status: MessageStatus,
  text: z.string(),
  toolCalls: z.array(ToolCallMade),
  previews: z.array(PreviewCard),
  files: z.array(z.object({ id: Id, name: z.string() })),
  sources: z.array(z.object({ url: z.string(), title: z.string() })),
  skills: z.array(z.string()),
  speech: AttachedFile.nullable(),
  cost: Money.nullable(),
});
export type AssistantMessage = z.output<typeof AssistantMessage>;

export const ChatVia = z.enum(['panel', 'sms', 'whatsapp']);
export type ChatVia = z.output<typeof ChatVia>;

export const Chat = z.object({
  id: Id,
  title: z.string(),
  projectId: Id.nullable(),
  subAccountId: Id.nullable(),
  via: ChatVia,
  updatedAt: Instant,
});

export const ChatMessage = z.object({ groundedAnswer: GroundedAnswer.nullable().optional(), id: Id, role: z.enum(['user', 'assistant']), status: MessageStatus, text: z.string(), spoken: z.boolean(), at: Instant, previews: z.array(PreviewCard), steps: z.array(Step) });

export const AssistantSettings = z.object({ previewOnly: z.boolean(), previewOnlyUsers: z.array(Id), previewOnlyNote: z.string() });

export const Project = z.object({
  id: Id,
  name: z.string(),
  instructions: z.string(),
  fileIds: z.array(Id),
  ownerId: Id,
  sharedWith: z.array(Id),
  subAccountId: Id,
});

export const Skill = z.object({
  id: Id,
  name: z.string(),
  instructions: z.string(),
  fileIds: z.array(Id),
  scope: z.enum(['mine', 'sub-account', 'account']),
  ownerId: Id.nullable(),
});

export const MemoryItem = z.object({ id: Id, text: z.string(), recordIds: z.array(Id), routineId: Id.nullable(), createdAt: Instant });

export const DispatchLink = z.object({
  phone: z.string(),
  status: z.enum(['code-sent', 'linked', 'failed']),
  triesLeft: z.number().int().nonnegative(),
  assistantAddresses: z.array(z.object({ channel: z.enum(['sms', 'whatsapp']), address: z.string() })),
});

export const ConnectorTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('in-app-assistant') }),
  z.object({ kind: z.literal('live-ai-agent'), agentId: Id }),
  z.object({ kind: z.literal('routine'), routineId: Id }),
]);
export type ConnectorTarget = z.output<typeof ConnectorTarget>;

export const CatalogServer = z.object({
  key: z.string(),
  name: z.string(),
  tools: z.array(z.object({ name: z.string(), description: z.string() })),
  needsKey: z.boolean(),
  terms: z.object({ version: z.string(), url: z.string(), summary: z.string() }),
});

export const Connector = z.object({
  id: Id,
  server: z.string(),
  target: ConnectorTarget,
  tools: z.array(z.string()),
  hasKey: z.boolean(),
  termsAccepted: z.object({ version: z.string(), by: z.string(), at: Instant }),
});
