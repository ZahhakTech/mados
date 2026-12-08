// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface SearchIndexOptions {
  url: string;
  key?: string;
  prefix: string;
}

export function searchIndexFromEnv(env: NodeJS.ProcessEnv, database: { database?: string | undefined; connectionString?: string | undefined }): SearchIndexOptions {
  const prefix = database.database ?? (database.connectionString ? decodeURIComponent(new URL(database.connectionString).pathname.slice(1)) : '');
  if (!/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error(`the database's name (${prefix}) cannot name a search index`);
  const key = env['MEILI_MASTER_KEY'];
  return { url: env['MEILI_URL'] ?? `http://127.0.0.1:${env['MADOS_MEILI_PORT'] ?? '57700'}`, prefix, ...(key ? { key } : {}) };
}

export class MeiliError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`Meilisearch ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

export const INDEXES = ['records', 'messages', 'state'] as const;
export type IndexName = (typeof INDEXES)[number];

export const indexUid = (options: SearchIndexOptions, name: IndexName) => `${options.prefix}_${name}`;

export async function meili<T>(options: SearchIndexOptions, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${options.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(options.key ? { authorization: `Bearer ${options.key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await response.text();
  const parsed: unknown = text === '' ? null : JSON.parse(text);
  if (!response.ok) {
    const error = (parsed ?? {}) as { code?: string; message?: string };
    throw new MeiliError(response.status, error.code ?? 'unknown', error.message ?? text);
  }
  return parsed as T;
}

export async function waitTask(options: SearchIndexOptions, uid: number, signal?: AbortSignal): Promise<void> {
  for (let pause = 5; ; pause = Math.min(pause * 2, 200)) {
    signal?.throwIfAborted();
    const task = await meili<{ status: string; error: { code: string; message: string } | null }>(options, 'GET', `/tasks/${uid}`, undefined, signal);
    if (task.status === 'succeeded') return;
    if (task.status === 'failed' || task.status === 'canceled') throw new MeiliError(500, task.error?.code ?? task.status, task.error?.message ?? `task ${uid} ${task.status}`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, pause);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

export async function deleteDocuments(options: SearchIndexOptions, name: IndexName, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const task = await meili<{ taskUid: number }>(options, 'POST', `/indexes/${indexUid(options, name)}/documents/delete-batch`, ids);
  try {
    await waitTask(options, task.taskUid);
  } catch (error) {
    if (!(error instanceof MeiliError && error.code === 'index_not_found')) throw error;
  }
}

export const quoted = (value: string) => `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;

export interface IndexQuery {
  q: string;
  filter: string;
  attributesToSearchOn: string[];
}

export async function searchIndex<T extends { id: string }>(options: SearchIndexOptions, name: IndexName, queries: readonly IndexQuery[], limit: number, retrieve: readonly string[]): Promise<T[]> {
  if (queries.length === 0) return [];
  try {
    const found = await meili<{ hits: T[] }>(options, 'POST', '/multi-search', {
      federation: { limit },
      queries: queries.map((query) => ({ indexUid: indexUid(options, name), matchingStrategy: 'all', attributesToRetrieve: retrieve, ...query })),
    });
    return found.hits;
  } catch (error) {
    if (error instanceof MeiliError && (error.code === 'index_not_found' || error.code === 'invalid_search_filter')) return [];
    throw error;
  }
}
