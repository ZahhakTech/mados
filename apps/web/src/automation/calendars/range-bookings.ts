// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback, useEffect, useRef, useState } from 'react';
import { ReadCache, useApi, type Query } from '../../api/api-context.tsx';
import { ToolCallError } from '../../api/tools.ts';
import type { ToolInput, ToolOutput } from '../../api/tools.generated.ts';
import { appointmentKey } from './occurrence.ts';

type ListInput = ToolInput<'calendars.bookings.list'>;
type ListOutput = ToolOutput<'calendars.bookings.list'>;

const PAGE = 200;
const MOST_PAGES = 50;

export function useRangeBookings(input: ListInput | null): Query<ListOutput> {
  const api = useApi();
  const { cache } = api;
  const key = input === null ? null : ReadCache.key('calendars.bookings.list', { ...input, pages: 'all' });
  const [, rerender] = useState(0);
  const [error, setError] = useState<ToolCallError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const keyRef = useRef(key);
  keyRef.current = key;

  const refresh = useCallback(async () => {
    const asked = inputRef.current;
    if (key === null || asked === null) return;
    setRefreshing(true);
    try {
      const before = cache.generation(key);
      const data = await cache.share(key, async (): Promise<ListOutput> => {
        const bookings = new Map<string, ListOutput['bookings'][number]>();
        const busy = new Map<string, ListOutput['busy'][number]>();
        let cursor: string | null = null;
        let pages = 0;
        do {
          const page: ListOutput = await api.call('calendars.bookings.list', { ...asked, limit: PAGE, ...(cursor ? { cursor } : {}) });
          for (const b of page.bookings) bookings.set(appointmentKey(b), b);
          for (const b of page.busy) busy.set(`${b.userId} ${b.start} ${b.end}`, b);
          cursor = page.cursor;
          pages += 1;
        } while (cursor !== null && pages < MOST_PAGES);
        return { bookings: [...bookings.values()], cursor, busy: [...busy.values()] };
      });
      if (cache.generation(key) !== before) {
        void refresh();
        return;
      }
      cache.set(key, data);
      if (keyRef.current === key) setError(null);
    } catch (caught) {
      if (keyRef.current === key) setError(caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: String(caught) }));
    } finally {
      setRefreshing(false);
    }
  }, [api, cache, key]);

  useEffect(() => {
    if (key === null) return;
    setError(null);
    const unsubscribe = cache.subscribe(key, () => {
      rerender((n) => n + 1);
      const entry = cache.get(key);
      if (entry && entry.at === 0) void refresh();
    }, { independentOfEmailDelivery: true });
    const entry = cache.get(key);
    if (!entry || Date.now() - entry.at > 2_000) void refresh();
    return unsubscribe;
  }, [cache, key, refresh]);

  const entry = key === null ? undefined : cache.get<ListOutput>(key);
  return { data: entry?.data, error, loading: entry === undefined && error === null, refreshing, refresh };
}
