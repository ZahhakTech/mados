// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CARD_FIELDS_ERROR, CARD_FIELDS_HEIGHT, CARD_FIELDS_TOKEN, CARD_FIELDS_TOKENIZE } from '@mados/shared';
import { useEffect, type RefObject } from 'react';

export function useFieldsHeight(frame: RefObject<HTMLIFrameElement | null>): void {
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const el = frame.current;
      if (!el || event.source !== el.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (data?.type === CARD_FIELDS_HEIGHT && typeof data.height === 'number' && data.height > 0) el.style.height = `${Math.min(Math.ceil(data.height), 900)}px`;
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [frame]);
}

export function tokenizeCard(frame: HTMLIFrameElement | null, silent: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const target = frame?.contentWindow;
    if (!target) {
      reject(new Error(silent));
      return;
    }
    const done = () => {
      window.removeEventListener('message', listen);
      window.clearTimeout(timer);
    };
    const listen = (event: MessageEvent) => {
      if (event.source !== target) return;
      const data = event.data as { type?: unknown; token?: unknown; message?: unknown } | null;
      if (data?.type === CARD_FIELDS_TOKEN && typeof data.token === 'string') {
        done();
        resolve(data.token);
      } else if (data?.type === CARD_FIELDS_ERROR) {
        done();
        reject(new Error(typeof data.message === 'string' ? data.message : silent));
      }
    };
    const timer = window.setTimeout(() => {
      done();
      reject(new Error(silent));
    }, 15_000);
    window.addEventListener('message', listen);
    target.postMessage({ type: CARD_FIELDS_TOKENIZE }, '*');
  });
}
