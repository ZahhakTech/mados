// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { draftsBelongTo } from '../shared/drafts.ts';
import { endSession, renewSession } from './oidc.ts';
import { readSession, SESSION_KEY, writeSession, type Session } from './session.ts';
import type { ToolInput, ToolName, ToolOutput } from './tools.generated.ts';
import { createToolClient, ToolCallError, type CallOptions, type ChangeResult, type ToolClient } from './tools.ts';

interface SessionValue {
  session: Session | null;
  setSession: (session: Session | null) => void;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setState] = useState<Session | null>(() => readSession());
  const setSession = useCallback((next: Session | null) => {
    if (next === null) {
      const ending = readSession();
      if (ending !== null) endSession(ending);
    }
    setState(writeSession(next));
  }, []);
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      if (event.key === SESSION_KEY || event.key === null) setState(readSession());
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);
  const userId = session?.userId ?? null;
  useEffect(() => draftsBelongTo(userId), [userId]);
  const value = useMemo(() => ({ session, setSession }), [session, setSession]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession needs a SessionProvider above it');
  return value;
}

type Listener = () => void;

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && Object.getPrototypeOf(x) === Object.prototype;

function keepEqual(prev: unknown, next: unknown): unknown {
  if (prev === next) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    const out = next.map((item, i) => keepEqual(prev[i], item));
    return out.length === prev.length && out.every((item, i) => item === prev[i]) ? prev : out;
  }
  if (isPlain(prev) && isPlain(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      out[k] = keepEqual(prev[k], next[k]);
      if (!Object.hasOwn(prev, k) || out[k] !== prev[k]) same = false;
    }
    return same ? prev : out;
  }
  return next;
}

const HELD_BY: Readonly<Record<string, readonly string[]>> = {
  'metrics.query': ['metrics.query-many'],
  'clients.list': ['session.boot', 'clients.trash.names'],
  'session.get': ['session.boot'],
  'brands.theme.get': ['session.boot'],
  'brands.menu.get': ['session.boot'],
};

export type LiveChangeScope = 'all' | 'workflow' | 'email-and-message';

export class ReadCache {
  readonly #entries = new Map<string, { data: unknown; at: number }>();
  readonly #listeners = new Map<string, Map<Listener, boolean>>();
  readonly #live = new Set<Listener>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  readonly #stale = new Map<string, number>();

  generation(key: string): number {
    return this.#stale.get(key) ?? 0;
  }

  #bump(key: string): void {
    this.#stale.set(key, this.generation(key) + 1);
  }

  static key(name: string, input: object): string {
    return `${name} ${JSON.stringify(input)}`;
  }

  get<T>(key: string): { data: T; at: number } | undefined {
    return this.#entries.get(key) as { data: T; at: number } | undefined;
  }

  set(key: string, data: unknown): void {
    this.#entries.set(key, { data: keepEqual(this.#entries.get(key)?.data, data), at: Date.now() });
    this.#listeners.get(key)?.forEach((_, listener) => listener());
  }

  update<T>(name: string, change: (data: T, input: Readonly<Record<string, unknown>>) => T): void {
    for (const [key, entry] of this.#entries) {
      if (!key.startsWith(`${name} `)) continue;
      const input: unknown = JSON.parse(key.slice(name.length + 1));
      this.set(key, change(entry.data as T, typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}));
    }
  }

  share<T>(key: string, start: () => Promise<T>): Promise<T> {
    const running = this.#inflight.get(key);
    if (running) return running as Promise<T>;
    const read = start().finally(() => {
      if (this.#inflight.get(key) === read) this.#inflight.delete(key);
    });
    this.#inflight.set(key, read);
    return read;
  }

  invalidate(...asked: string[]): void {
    const names = [...new Set(asked.flatMap((name) => [name, ...(HELD_BY[name] ?? [])]))];
    for (const key of this.#inflight.keys()) {
      if (names.some((name) => key.startsWith(`${name} `))) {
        this.#bump(key);
        this.#inflight.delete(key);
      }
    }
    for (const [key, entry] of this.#entries) {
      if (names.some((name) => key.startsWith(`${name} `))) {
        this.#bump(key);
        entry.at = 0;
        this.#listeners.get(key)?.forEach((_, listener) => listener());
      }
    }
  }

  changedLive(scope: LiveChangeScope = 'all'): void {
    const unaffected = (key: string): boolean => {
      if (scope === 'workflow' && key.startsWith('calendars.list ')) return true;
      const readers = this.#listeners.get(key);
      return Boolean(scope === 'email-and-message' && readers?.size && [...readers.values()].every(Boolean));
    };
    for (const key of this.#inflight.keys()) {
      if (unaffected(key)) continue;
      this.#bump(key);
      this.#inflight.delete(key);
    }
    for (const [key, entry] of this.#entries) {
      if (unaffected(key)) continue;
      this.#bump(key);
      entry.at = 0;
      this.#listeners.get(key)?.forEach((_, listener) => listener());
    }
    this.#live.forEach((listener) => listener());
  }

  onLive(listener: Listener): () => void {
    this.#live.add(listener);
    return () => this.#live.delete(listener);
  }


  observed(key: string): boolean {
    return (this.#listeners.get(key)?.size ?? 0) > 0;
  }

  subscribe(key: string, listener: Listener, options?: { independentOfEmailDelivery: true }): () => void {
    let readers = this.#listeners.get(key);
    if (!readers) this.#listeners.set(key, (readers = new Map<Listener, boolean>()));
    readers.set(listener, options?.independentOfEmailDelivery === true);
    return () => readers.delete(listener);
  }
}

export interface Api {
  session: Session;
  subAccountId: string;
  accountScope: boolean;
  tools: ToolClient;
  cache: ReadCache;
  call: <N extends ToolName>(name: N, input: ToolInput<N>, options?: CallOptions) => Promise<ToolOutput<N>>;
  change: <N extends ToolName>(name: N, input: ToolInput<N>, options?: CallOptions) => Promise<ChangeResult<ToolOutput<N>>>;
  callNamed: <T>(name: string, input: object, options?: CallOptions) => Promise<T>;
  changeNamed: <T>(name: string, input: object, options?: CallOptions) => Promise<ChangeResult<T>>;
}

const ApiContext = createContext<Api | null>(null);

const caches = new Map<string, ReadCache>();

export function useScopedApi(session: Session, subAccountId: string | null, onExpired?: () => void): Api {
  const { setSession } = useSession();
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const current = useRef(session);
  current.current = session;
  return useMemo<Api>(() => {
    const cacheKey = `${session.userId} ${subAccountId ?? 'account'}`;
    let cache = caches.get(cacheKey);
    if (!cache) caches.set(cacheKey, (cache = new ReadCache()));
    const tools = createToolClient({
      baseUrl: `${window.location.origin}/api`,
      session: () => current.current,
      subAccountId,
      renew: async () => {
        if (expired.current) {
          expired.current();
          return null;
        }
        const previous = current.current;
        const renewed = await renewSession(previous);
        if (renewed) current.current = renewed;
        else if (readSession()?.token === previous.token) setSession(null);
        return renewed;
      },
      ended: () => {
        endSession(current.current);
        writeSession(null);
        setSession(null);
      },
    });
    return {
      session,
      subAccountId: subAccountId ?? '',
      accountScope: subAccountId === null,
      tools,
      cache,
      call: (name, input, options) => tools.call(name, input, options),
      change: (name, input, options) => tools.change(name, input, options),
      callNamed: (name, input, options) => tools.callNamed(name, input, options),
      changeNamed: (name, input, options) => tools.changeNamed(name, input, options),
    };
  }, [session.userId, subAccountId, setSession]);
}

export function ApiProvider({ session, subAccountId, children, onExpired }: { session: Session; subAccountId: string | null; children: ReactNode; onExpired?: () => void }) {
  const value = useScopedApi(session, subAccountId, onExpired);
  return <ApiContext.Provider value={value}>{children}</ApiContext.Provider>;
}

export function useOptionalApi(): Api | null {
  return useContext(ApiContext);
}

export function useApi(): Api {
  const value = useContext(ApiContext);
  if (!value) throw new Error('useApi needs an ApiProvider above it');
  return value;
}

export interface Query<T> {
  data: T | undefined;
  error: ToolCallError | null;
  loading: boolean;
  refreshing: boolean;
  refresh: () => Promise<void>;
}

const FRESH_MS = 2_000;

const LINK_READS: ReadonlySet<string> = new Set(['memberships.lessons.get', 'memberships.pages.open', 'memberships.portal.home']);

export function useToolQuery<N extends ToolName>(name: N, input: ToolInput<N> | null, refreshOnJoin = true): Query<ToolOutput<N>> {
  return useNamedToolQuery<ToolOutput<N>>(name, input, refreshOnJoin);
}

export function useNamedToolQuery<T>(name: string, input: object | null, refreshOnJoin = true): Query<T> {
  const { callNamed } = useApi();
  const read = useCallback((asked: object) => callNamed<T>(name, asked), [callNamed, name]);
  return useCachedToolRead(name, input, read, refreshOnJoin);
}

export function useCachedToolRead<I extends object, T>(name: string, input: I | null, read: (asked: I) => Promise<T>, refreshOnJoin = true): Query<T> {
  const { cache } = useApi();
  const key = input === null ? null : ReadCache.key(name, input);
  const [, rerender] = useState(0);
  const [error, setError] = useState<ToolCallError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const keyRef = useRef(key);
  keyRef.current = key;
  const openedAt = useRef(Date.now());
  const answered = useRef(false);

  const refresh = useCallback(async () => {
    if (key === null || inputRef.current === null) return;
    setRefreshing(true);
    try {
      const asked = inputRef.current;
      const before = cache.generation(key);
      const data = await cache.share(key, () => read(asked));
      if (cache.generation(key) !== before) {
        void refresh();
        return;
      }
      answered.current = true;
      cache.set(key, data);
      if (keyRef.current === key) setError(null);
    } catch (caught) {
      if (keyRef.current === key) setError(caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: String(caught) }));
    } finally {
      setRefreshing(false);
    }
  }, [cache, key, read]);

  useEffect(() => {
    if (key === null) return;
    setError(null);
    const recheck = refreshOnJoin || !cache.observed(key);
    const unsubscribe = cache.subscribe(key, () => {
      rerender((n) => n + 1);
      const entry = cache.get(key);
      if (entry && entry.at === 0) void refresh();
    });
    const entry = cache.get(key);
    if (!entry || entry.at === 0 || (recheck && Date.now() - entry.at > FRESH_MS)) void refresh();
    return unsubscribe;
  }, [cache, key, refresh, refreshOnJoin]);

  const kept = key === null ? undefined : cache.get<T>(key);
  const entry = kept !== undefined && LINK_READS.has(name) && !answered.current && kept.at < openedAt.current ? undefined : kept;
  return { data: entry?.data, error, loading: entry === undefined && error === null, refreshing, refresh };
}

export function useLiveChange(refresh: () => void): void {
  const api = useOptionalApi();
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => api?.cache.onLive(() => latest.current()), [api]);
}
