// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { APIConnectionError } from '@livekit/agents';

const CAPTURE_AFTER_MS = 4_000;
const PART_CHARS = 90_000;

type Part = { text?: string; thought?: boolean; functionCall?: { name?: string; args?: unknown } };
type Event = {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number };
};

let made = 0;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const bodyOf = (body: unknown): unknown => {
  if (typeof body !== 'string') return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
};

export function brainFetch(o: { headersMs: number | null; capture: boolean; late?: () => void; sent?: () => void; resting?: () => boolean }): typeof fetch {
  const send = o.capture ? capturingFetch() : fetch;
  const within = o.headersMs === null ? send : headersWithin(o.headersMs, send, o.late);
  const told: typeof fetch = o.sent ? (input, init) => (o.sent?.(), within(input, init)) : within;
  const resting = o.resting;
  return resting ? (input, init) => (resting() ? Promise.reject(new APIConnectionError({ message: "Google's endpoint failed a reply a moment ago, so it is not asked yet", options: { retryable: true } })) : told(input, init)) : told;
}

function headersWithin(ms: number, send: typeof fetch, late: () => void = () => undefined): typeof fetch {
  return async (input, init) => {
    const own = new AbortController();
    const given = init?.signal ?? null;
    const timer = setTimeout(() => own.abort(), ms);
    try {
      return await send(input, { ...init, signal: given ? AbortSignal.any([given, own.signal]) : own.signal });
    } catch (error) {
      if (!own.signal.aborted || given?.aborted) throw error;
      late();
      throw new APIConnectionError({ message: `Google's endpoint sent no answer within ${ms} ms, so it was given up`, options: { retryable: true } });
    } finally {
      clearTimeout(timer);
    }
  };
}

export function capturingFetch(log: (line: string) => void = (line) => console.log(line)): typeof fetch {
  return async (input, init) => {
    const started = Date.now();
    const id = `llm-${started}-${++made}`;
    const since = () => Date.now() - started;
    const seen = {
      headersMs: null as number | null,
      firstEventMs: null as number | null,
      firstAnswerMs: null as number | null,
      events: 0,
      bytes: 0,
      thoughtParts: 0,
      textChars: 0,
      calls: [] as { name: string; argsChars: number }[],
      finishReason: null as string | null,
      usage: null as { prompt: number; output: number; thinking: number; total: number } | null,
    };
    let captured = false;
    const timer = setTimeout(() => {
      if (seen.firstAnswerMs !== null) return;
      captured = true;
      const url = new URL(input instanceof Request ? input.url : String(input));
      const capture = JSON.stringify({ id, at: new Date(started).toISOString(), path: url.pathname, body: bodyOf(init?.body) });
      const parts = Math.max(1, Math.ceil(capture.length / PART_CHARS));
      for (let i = 0; i < parts; i++) log(JSON.stringify({ llmCapture: id, part: i + 1, of: parts, data: capture.slice(i * PART_CHARS, (i + 1) * PART_CHARS) }));
    }, CAPTURE_AFTER_MS);
    timer.unref();
    let over = false;
    const ended = (how: string) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (captured) log(JSON.stringify({ llmCaptureEnd: id, how, totalMs: since(), ...seen }));
    };
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      ended(`no answer: ${message(error)}`);
      throw error;
    }
    seen.headersMs = since();
    const source = response.body;
    if (!source) {
      ended(`status ${response.status} with no body`);
      return response;
    }
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let pending = '';
    const read = (bytes: Uint8Array) => {
      seen.bytes += bytes.byteLength;
      pending += decoder.decode(bytes, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        seen.events++;
        seen.firstEventMs ??= since();
        let event: Event;
        try {
          event = JSON.parse(line.slice(5)) as Event;
        } catch {
          continue;
        }
        const candidate = event.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          if (part.functionCall) seen.calls.push({ name: part.functionCall.name ?? '', argsChars: JSON.stringify(part.functionCall.args ?? {}).length });
          else if (part.thought) seen.thoughtParts++;
          else if (part.text) seen.textChars += part.text.length;
          else continue;
          if (!part.thought) seen.firstAnswerMs ??= since();
        }
        if (candidate?.finishReason) seen.finishReason = candidate.finishReason;
        const u = event.usageMetadata;
        if (u) seen.usage = { prompt: u.promptTokenCount ?? 0, output: u.candidatesTokenCount ?? 0, thinking: u.thoughtsTokenCount ?? 0, total: u.totalTokenCount ?? 0 };
      }
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            ended(response.ok ? 'ended' : `status ${response.status}`);
            controller.close();
            return;
          }
          read(value);
          controller.enqueue(value);
        } catch (error) {
          ended(`stopped: ${message(error)}`);
          controller.error(error);
        }
      },
      cancel(reason) {
        ended('cancelled by its reader');
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
