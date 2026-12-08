// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { SendProvider, SendRequest } from '@mados/engine';

const TEMPORARY = new Set(['temporarily_unavailable', 'service_unavailable', '503']);

export type SendBehaviour = 'timeout-after-accept' | 'crash-after-accept' | 'drop-before-accept';

export interface SendContract {
  behaveNext: (behaviour: SendBehaviour) => void;
  lookup: (ref: string) => Promise<boolean | null>;
  provider(capture: (request: SendRequest) => Promise<{ id: string; recipient?: string }>): SendProvider;
}

export function createSendContract(): SendContract {
  const refs = new Map<string, string>();
  let next: SendBehaviour | null = null;
  return {
    behaveNext(behaviour) {
      next = behaviour;
    },
    lookup: (ref) => Promise.resolve(refs.has(ref)),
    provider(capture) {
      return {
        retryWithoutReceipt: true,
        async send(request, options) {
          if (!options.mayWrite()) return { status: 'not_written' };
          if (next === 'drop-before-accept') {
            next = null;
            return { status: 'uncertain' };
          }
          let id: string;
          let recipient: string | undefined;
          try {
            ({ id, recipient } = await capture(request));
          } catch (error) {
            const retryAfter = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
            if (typeof retryAfter === 'number') return { status: 'throttled', retryAfterSeconds: retryAfter };
            const code = (error as { code?: unknown }).code;
            if (typeof code === 'string' && TEMPORARY.has(code)) return { status: 'unavailable' };
            return { status: 'refused', reason: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {}) };
          }
          refs.set(request.ref, id);
          if (next === 'timeout-after-accept') {
            next = null;
            return { status: 'uncertain' };
          }
          if (next === 'crash-after-accept') {
            next = null;
            throw new Error('the worker died right after the provider took the request');
          }
          return { status: 'sent', providerId: id, ...(recipient === undefined ? {} : { recipient }) };
        },
        lookup: (ref) => {
          const providerId = refs.get(ref);
          return Promise.resolve(providerId === undefined ? false : { providerId });
        },
      };
    },
  };
}
