// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { convert } from 'html-to-text';
import { SourceRefusal, SourceUnavailable } from './port.ts';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 30_000;

export interface Ask {
  method?: 'GET' | 'POST';
  query?: Readonly<Record<string, string | number | null | undefined>>;
  json?: unknown;
  form?: Readonly<Record<string, string>>;
  headers?: Readonly<Record<string, string>>;
}

function retryAfter(response: Response): number {
  const seconds = Number(response.headers.get('retry-after') ?? '');
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.max(seconds * 1000, 1000), 3_600_000) : 60_000;
}

export async function askJson(fetch: Fetch, base: string, path: string, token: string, ask: Ask = {}): Promise<unknown> {
  const url = new URL(path, base);
  for (const [name, value] of Object.entries(ask.query ?? {})) if (value !== null && value !== undefined) url.searchParams.set(name, String(value));
  const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${token}`, ...ask.headers };
  let body: string | undefined;
  if (ask.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(ask.json);
  } else if (ask.form !== undefined) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(ask.form as Record<string, string>).toString();
  }
  let response: Response;
  try {
    response = await fetch(url.toString(), { method: ask.method ?? 'GET', headers, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch (error) {
    throw new SourceUnavailable(`The source could not be reached: ${error instanceof Error ? error.message : String(error)}.`);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new SourceRefusal(response.status === 401 ? 'The source no longer accepts this key.' : 'This key is not allowed to read that; give it read access to it at the source.');
  }
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel();
    throw new SourceUnavailable(`The source answered ${response.status}; it is asked again later.`, retryAfter(response));
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300);
    throw new Error(`The source answered ${response.status} for ${url.pathname}: ${text}`);
  }
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    throw new SourceUnavailable('The source answered something that is not JSON; it is asked again later.');
  }
}

export function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function str(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t === '' ? null : t;
}

export function num(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function instant(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  const t = str(value);
  if (t === null) return null;
  const at = /^\d{12,}$/.test(t) ? Number(t) : Date.parse(t);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

export function day(value: unknown): string | null {
  const t = str(value);
  if (t !== null && /^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return instant(value)?.slice(0, 10) ?? null;
}

export function country(value: unknown): string | null {
  const t = str(value);
  return t !== null && /^[A-Za-z]{2}$/.test(t) ? t.toUpperCase() : null;
}

export function plainText(html: string): string {
  return convert(html, { wordwrap: false, selectors: [{ selector: 'a', options: { ignoreHref: true } }, { selector: 'img', format: 'skip' }] }).trim();
}
