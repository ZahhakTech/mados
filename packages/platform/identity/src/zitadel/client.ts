// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createPrivateKey, type KeyObject } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { SignJWT } from 'jose';

export const INSTANCE_HOST_HEADER = 'x-mados-instance-host';
export const PUBLIC_HOST_HEADER = 'x-mados-public-host';

export const STARTING_WAIT_MS = 4_000;

export function zitadelRead(method: string, pathname: string): boolean {
  if (method === 'GET' || method === 'HEAD') return true;
  if (method !== 'POST') return false;
  return /\/_?search$/.test(pathname) || pathname === '/v2/users' || /^\/zitadel\.[a-z0-9.]+\.[A-Za-z]+Service\/(?:Get|List|Search)[A-Z]/.test(pathname);
}

function neverReached(failure: { status: number; text: string } | { error: unknown }): boolean {
  if ('error' in failure) {
    const cause = (failure.error as { cause?: { code?: unknown } } | null)?.cause;
    return cause?.code === 'ECONNREFUSED';
  }
  return failure.status === 503 && /dial tcp (?:127\.0\.0\.1|\[::1\]|localhost):\d+:(?: connect:)? connection refused/i.test(failure.text);
}

function abandoned(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function startingRetry(send: typeof fetch, options: { read?: (method: string, pathname: string) => boolean; withinMs?: number } = {}): typeof fetch {
  const withinMs = options.withinMs ?? STARTING_WAIT_MS;
  return async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = new URL(input instanceof Request ? input.url : input);
    const read = options.read?.(method, url.pathname) ?? false;
    const once = init?.body instanceof ReadableStream || (input instanceof Request && input.body !== null);
    const signal = init?.signal ?? undefined;
    const started = performance.now();
    for (let attempt = 0; ; attempt++) {
      const pause = Math.min(100 * 2 ** attempt, 1_000);
      const mayWait = !once && performance.now() - started + pause <= withinMs;
      let answer: Response;
      try {
        answer = await send(input, init);
      } catch (error) {
        if (!mayWait || abandoned(error) || !(read || neverReached({ error }))) throw error;
        await wait(pause, undefined, signal ? { signal } : {});
        continue;
      }
      if (answer.status !== 502 && answer.status !== 503) return answer;
      const text = await answer.text();
      if (mayWait && (read || neverReached({ status: answer.status, text }))) {
        await wait(pause, undefined, signal ? { signal } : {});
        continue;
      }
      return new Response(text, { status: answer.status, statusText: answer.statusText, headers: answer.headers });
    }
  };
}

export function instanceDomain(host: string): string {
  return host.replace(/:\d+$/, '');
}

export function instanceHost(accountId: string): string {
  return `${accountId.toLowerCase()}.account.invalid`;
}

export interface ZitadelOptions {
  url: string;
  audience?: string;
  systemUser?: string;
  systemKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  startingWaitMs?: number;
}

export class ZitadelError extends Error {
  override readonly name = 'ZitadelError';
  readonly status: number;
  readonly code: number | string | null;
  readonly id: string | null;
  constructor(status: number, code: number | string | null, id: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.id = id;
  }
  get refused(): boolean {
    return this.status >= 400 && this.status < 500;
  }
  get notFound(): boolean {
    return this.status === 404 || this.code === 5 || this.code === 'not_found' || /NotFound|not be found|not found/i.test(this.message);
  }
  get alreadyExists(): boolean {
    return this.status === 409 || this.code === 6 || this.code === 'already_exists' || /AlreadyExist|already exists/i.test(this.message);
  }
  get unchanged(): boolean {
    return (this.code === 9 || this.code === 'failed_precondition') && /not been changed|no changes|NotChanged/i.test(this.message);
  }
}

export interface ZitadelClient {
  call<T = Record<string, unknown>>(host: string | null, method: string, path: string, body?: unknown, extra?: { org?: string; publicHost?: string }): Promise<T>;
  rpc<T = Record<string, unknown>>(host: string, method: string, body: unknown): Promise<T>;
  readonly url: string;
}

export function zitadelClient(options: ZitadelOptions): ZitadelClient {
  const base = new URL(options.url);
  const audience = options.audience ?? base.origin;
  const systemHost = new URL(audience).host;
  const user = options.systemUser ?? 'mados';
  const send = startingRetry(options.fetch ?? fetch, { read: zitadelRead, ...(options.startingWaitMs === undefined ? {} : { withinMs: options.startingWaitMs }) });
  const timeoutMs = options.timeoutMs ?? 10_000;
  let key: KeyObject | null = null;
  let token: { value: string; until: number } | null = null;

  async function systemToken(): Promise<string> {
    const now = performance.now();
    if (token && token.until > now) return token.value;
    key ??= createPrivateKey(options.systemKey);
    const value = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' }).setIssuer(user).setSubject(user).setAudience(audience).setIssuedAt().setExpirationTime('1h').sign(key);
    token = { value, until: now + 50 * 60_000 };
    return value;
  }

  async function request<T>(host: string | null, method: string, path: string, body: unknown, headers: Record<string, string>): Promise<T> {
    const response = await send(new URL(path, base), {
      method,
      headers: {
        authorization: `Bearer ${await systemToken()}`,
        accept: 'application/json',
        [INSTANCE_HOST_HEADER]: instanceDomain(host ?? systemHost),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const parsed = ((): unknown => {
      try {
        return text === '' ? {} : (JSON.parse(text) as unknown);
      } catch {
        return null;
      }
    })();
    if (!response.ok) {
      const error = (parsed ?? {}) as { code?: number | string; message?: string; details?: { id?: string }[] };
      const id = error.details?.find((d) => typeof d.id === 'string')?.id ?? /\(([A-Z0-9]+-[A-Za-z0-9]+)\)$/.exec(error.message ?? '')?.[1] ?? null;
      throw new ZitadelError(response.status, error.code ?? null, id, `Zitadel answered ${response.status} to ${method} ${path}: ${error.message ?? text.slice(0, 200)}`);
    }
    if (parsed === null) throw new ZitadelError(response.status, null, null, `Zitadel answered ${method} ${path} with something other than JSON`);
    return parsed as T;
  }

  return {
    url: base.origin,
    call: (host, method, path, body, extra) =>
      request(host, method, path, body, { ...(extra?.org ? { 'x-zitadel-orgid': extra.org } : {}), ...(extra?.publicHost ? { [PUBLIC_HOST_HEADER]: extra.publicHost } : {}) }),
    rpc: (host, method, body) => request(host, 'POST', `/${method}`, body, { 'connect-protocol-version': '1' }),
  };
}
