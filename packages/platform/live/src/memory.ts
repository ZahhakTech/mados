// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LiveNotice, LivePublisher, Publication } from './notices.ts';
import { verifyLiveTokens } from './tokens.ts';

export interface MemoryLive {
  readonly tokenSecret: string;
  readonly publisher: LivePublisher;
  readonly published: readonly Publication[];
  subscribe(tokens: { connectionToken: string; feedToken: string; feed: string }, listener: (notice: LiveNotice) => void): Promise<() => void>;
  failNext(times?: number): void;
  bindClock(now: () => number): void;
  reset(): void;
}

export function createMemoryLive(tokenSecret: string): MemoryLive {
  const published: Publication[] = [];
  const keys = new Set<string>();
  const listeners = new Map<string, Set<(notice: LiveNotice) => void>>();
  let failures = 0;
  let clock = () => performance.timeOrigin + performance.now();
  return {
    tokenSecret,
    published,
    publisher: {
      publish(publications) {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error('the live updates service cannot be reached'));
        }
        for (const publication of publications) {
          const key = `${publication.feed}/${publication.key}`;
          if (keys.has(key)) continue;
          keys.add(key);
          published.push(publication);
          for (const listener of listeners.get(publication.feed) ?? []) listener(publication.notice);
        }
        return Promise.resolve();
      },
    },
    async subscribe(tokens, listener) {
      await verifyLiveTokens(tokenSecret, tokens, clock());
      const set = listeners.get(tokens.feed) ?? new Set();
      listeners.set(tokens.feed, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    failNext(times = 1) {
      failures = times;
    },
    bindClock(now) {
      clock = now;
    },
    reset() {
      published.splice(0);
      keys.clear();
      listeners.clear();
      failures = 0;
    },
  };
}
