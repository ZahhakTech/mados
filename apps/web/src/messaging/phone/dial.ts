// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback } from 'react';
import { useApi, type ReadCache } from '../../api/api-context.tsx';

export interface DialAsk {
  contactId?: string;
  number?: string;
  at: number;
}

type DialListener = (ask: DialAsk) => void;

const listeners = new WeakMap<ReadCache, Set<DialListener>>();

export function onDial(cache: ReadCache, listener: DialListener): () => void {
  let heard = listeners.get(cache);
  if (!heard) listeners.set(cache, (heard = new Set()));
  heard.add(listener);
  return () => {
    heard.delete(listener);
  };
}

export function useDial(): (ask: { contactId?: string; number?: string }) => void {
  const api = useApi();
  return useCallback(
    (ask) => {
      const made: DialAsk = { ...ask, at: Date.now() };
      listeners.get(api.cache)?.forEach((listener) => listener(made));
    },
    [api.cache],
  );
}
