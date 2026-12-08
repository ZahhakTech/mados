// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, timingSafeEqual } from 'node:crypto';

export const HOOKS_HOST = 'hooks.example';

export interface Received {
  at: string;
  headers: Record<string, string>;
  body: string;
}

export type HookAnswer = number | 'timeout-after-receive' | { status: number; afterMs: number };

export interface FakeHooks {
  url(name: string): string;
  received(name: string): Received[];
  respond(name: string, answer: HookAnswer): void;
  verify(received: Received, signingSecret: string): boolean;
  sign(signingSecret: string, delivery: { id: string; timestamp: number; body: string }): Record<string, string>;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  reset(): void;
}

function digest(secret: string, id: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64');
}

export function createFakeHooks(): FakeHooks {
  const received = new Map<string, Received[]>();
  const answers = new Map<string, HookAnswer>();

  const nameOf = (address: URL): string | null => {
    if (address.protocol !== 'https:' || address.host !== HOOKS_HOST) return null;
    try {
      return decodeURIComponent(address.pathname.slice(1));
    } catch {
      return null;
    }
  };

  return {
    url: (name) => `https://${HOOKS_HOST}/${encodeURIComponent(name)}`,
    received: (name) => [...(received.get(name) ?? [])],
    respond(name, answer) {
      answers.set(name, answer);
    },
    verify(delivery, signingSecret) {
      const id = delivery.headers['webhook-id'];
      const timestamp = delivery.headers['webhook-timestamp'];
      const signatures = delivery.headers['webhook-signature'];
      if (!id || !timestamp || !signatures) return false;
      const expected = Buffer.from(digest(signingSecret, id, timestamp, delivery.body));
      return signatures.split(' ').some((part) => {
        const [version, value] = part.split(',', 2);
        if (version !== 'v1' || value === undefined) return false;
        const given = Buffer.from(value);
        return given.length === expected.length && timingSafeEqual(given, expected);
      });
    },
    sign(signingSecret, { id, timestamp, body }) {
      const at = String(timestamp);
      return { 'webhook-id': id, 'webhook-timestamp': at, 'webhook-signature': `v1,${digest(signingSecret, id, at, body)}` };
    },
    async fetch(input, init) {
      const request = new Request(input, init);
      const name = nameOf(new URL(request.url));
      if (name === null) throw new TypeError(`fetch failed: ${new URL(request.url).host} is not an address the harness's fake outside world answers`);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const list = received.get(name) ?? [];
      list.push({ at: new Date().toISOString(), headers, body: await request.text() });
      received.set(name, list);
      const answer = answers.get(name) ?? 200;
      if (answer === 'timeout-after-receive') {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? request.signal;
          const abort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      if (typeof answer === 'object') {
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal ?? request.signal;
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
          }, answer.afterMs);
          const abort = () => {
            clearTimeout(timer);
            reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
          };
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
        return new Response(answer.status === 204 || answer.status === 304 ? null : '', { status: answer.status });
      }
      return new Response(answer === 204 || answer === 304 ? null : '', { status: answer });
    },
    reset() {
      received.clear();
      answers.clear();
    },
  };
}
