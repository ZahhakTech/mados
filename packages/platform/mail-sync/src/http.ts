// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type Fetch = (request: Request) => Promise<Response>;

export type FailureKind = 'rate-limited' | 'unauthorized' | 'revoked' | 'gone' | 'refused' | 'unavailable';

export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly kind: FailureKind;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  constructor(kind: FailureKind, message: string, status: number | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export type Json = Record<string, unknown>;

export const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
export const obj = (value: unknown): Json => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function retryAfterOf(headers: Headers, body: string, now: number): number | null {
  const header = headers.get('retry-after');
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  const said = /retry after (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(body)?.[1];
  if (said !== undefined) {
    const at = Date.parse(said);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  return null;
}

function parse(text: string): Json {
  if (text.trim() === '') return {};
  try {
    return obj(JSON.parse(text));
  } catch {
    return {};
  }
}

export function failure(status: number, headers: Headers, text: string, now: number, what: string): ProviderError {
  const body = parse(text);
  const error = obj(body['error']);
  const reasons = list(error['errors']).map((e) => str(obj(e)['reason']) ?? '');
  const message = `${what}: ${status} ${str(error['message']) ?? str(body['error_description']) ?? str(body['error']) ?? text.slice(0, 200)}`;
  if (status === 429 || (status === 403 && reasons.some((r) => /ratelimit/i.test(r)))) return new ProviderError('rate-limited', message, status, retryAfterOf(headers, text, now));
  if (status === 401) return new ProviderError('unauthorized', message, status);
  if (status === 404 || status === 410) return new ProviderError('gone', message, status);
  if (status >= 500) return new ProviderError('unavailable', message, status, retryAfterOf(headers, text, now));
  return new ProviderError('refused', message, status);
}

export function clientRefused(status: number, text: string, what: string): ProviderError | null {
  if ((status !== 400 && status !== 401) || parse(text)['error'] !== 'invalid_client') return null;
  return new ProviderError('refused', `${what}: ${status} this server's app was refused (invalid_client); fix its client id and secret`, status);
}

export interface Call {
  method?: string;
  token?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
}

export async function send(fetch: Fetch, url: string, call: Call): Promise<{ status: number; headers: Headers; text: string }> {
  const headers: Record<string, string> = { accept: 'application/json', ...(call.headers ?? {}) };
  if (call.token !== undefined) headers['authorization'] = `Bearer ${call.token}`;
  let body: string | undefined;
  if (call.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(call.json);
  } else if (call.form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(call.form).toString();
  }
  let response: Response;
  try {
    response = await fetch(new Request(url, { method: call.method ?? (body === undefined ? 'GET' : 'POST'), headers, ...(body === undefined ? {} : { body }) }));
  } catch (error) {
    throw new ProviderError('unavailable', `${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { status: response.status, headers: response.headers, text: await response.text() };
}

export async function json(fetch: Fetch, url: string, call: Call, now: number, what: string): Promise<Json> {
  const answer = await send(fetch, url, call);
  if (answer.status >= 200 && answer.status < 300) return parse(answer.text);
  throw failure(answer.status, answer.headers, answer.text, now, what);
}

export const q = (value: string) => encodeURIComponent(value);
