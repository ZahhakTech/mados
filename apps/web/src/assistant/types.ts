// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolOutput } from '../api/tools.generated.ts';

export interface CostEstimate {
  amountMicros: number;
  currency: string;
  description: string;
}

export interface PreviewCard {
  id: string;
  status: 'open' | 'confirmed' | 'dismissed';
  tool: string;
  input: unknown;
  summary: string;
  recordIds: string[];
  recipients: { name: string; address: string }[];
  cost: CostEstimate | null;
}

export interface AudioFile {
  name: string;
  contentType: string;
  contentBase64: string;
}

export interface ToolCallMade {
  tool: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  entryId: string | null;
  result?: unknown;
}

export type MessageStatus = 'done' | 'working' | 'stopped';

export interface Step {
  tool: string;
  ok: boolean;
  error: string | null;
  entryId: string | null;
  objectId?: string | null;
}

export type GoogleAnswer = NonNullable<ToolOutput<'assistant.chats.get'>['messages'][number]['groundedAnswer']>;

export interface Turn {
  groundedAnswer?: GoogleAnswer | null;
  id: string;
  role: 'user' | 'assistant';
  status: MessageStatus;
  text: string;
  spoken: boolean;
  previews: PreviewCard[];
  steps: Step[];
}

export interface Chat {
  id: string;
  title: string;
  updatedAt: string;
}

export interface SendAnswer {
  chat: Chat;
  asked: { id: string; text: string; spoken: boolean };
  message: { id: string; status: MessageStatus; text: string; toolCalls: ToolCallMade[]; previews: PreviewCard[]; speech: AudioFile | null };
}

export interface ChatWithMessages extends Chat {
  messages: { groundedAnswer?: GoogleAnswer | null; id: string; role: 'user' | 'assistant'; status: MessageStatus; text: string; spoken: boolean; previews: PreviewCard[]; steps: Step[] }[];
}

export interface Money {
  amountMicros: number;
  currency: string;
}
