// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { llm } from '@livekit/agents';

const LONGEST = 200;

export function openingLine(text: string): string | null {
  const line = text
    .trim()
    .replace(/^["“”']+|["“”']+$/g, '')
    .trim();
  return line === '' || line.length > LONGEST || /[\n\r*#`[\]{}]/.test(line) ? null : line;
}

export function openingRequest(language: string, fallback: string): string {
  return `(The person you are calling has just picked up and has said nothing yet. Say the first line of the call now: one short spoken sentence, and nothing else. If your instructions say how the call starts, say that first line, in their words where they give them, in ${language}. If they do not say how the call starts, say exactly: "${fallback}" Never make up a name for yourself, a business or a reason for the call.)`;
}

export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export async function openingFromPrompt(brain: llm.LLM, brief: string, language: string, fallback: string, signal: AbortSignal): Promise<string | null> {
  const chatCtx = llm.ChatContext.empty();
  chatCtx.addMessage({ role: 'system', content: brief });
  chatCtx.addMessage({
    role: 'user',
    content: openingRequest(language, fallback),
  });
  const stream = brain.chat({ chatCtx });
  const stop = (): void => stream.close();
  signal.addEventListener('abort', stop, { once: true });
  let text = '';
  try {
    for await (const chunk of stream) text += chunk.delta?.content ?? '';
  } finally {
    signal.removeEventListener('abort', stop);
  }
  return signal.aborted ? null : openingLine(text);
}
