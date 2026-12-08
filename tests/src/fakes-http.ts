// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isIP } from 'node:net';

export interface HttpRequestSeen {
  at: string;
  method: string;
  url: string;
  address: string;
  headers: Record<string, string>;
  body: string;
}

export type HttpAnswer =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | { timeout: true }
  | { refuse: true };

export const PUBLIC_ADDRESS = '93.184.216.34';
export const METADATA_NAME = 'metadata.google.internal';
export const METADATA_ADDRESS = '169.254.169.254';

export interface FakeHttp {
  readonly requests: HttpRequestSeen[];
  route(host: string, answers: HttpAnswer[]): void;
  serve(host: string, handler: (request: Request) => HttpAnswer | Promise<HttpAnswer>): void;
  resolve(host: string, address: string): void;
  rebind(host: string, addresses: string[]): void;
  slow(host: string, ms: number, method?: string): void;
  lookup(host: string): Promise<string[]>;
  send(address: string, request: Request): Promise<Response>;
  reset(): void;
}

function bare(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

export function createFakeHttp(): FakeHttp {
  const requests: HttpRequestSeen[] = [];
  const routes = new Map<string, { answers: HttpAnswer[]; next: number }>();
  const served = new Map<string, (request: Request) => HttpAnswer | Promise<HttpAnswer>>();
  const names = new Map<string, { addresses: string[]; next: number }>();
  const late = new Map<string, number>();

  const inTurn = <T>(entry: { next: number }, list: readonly T[]): T | undefined => {
    const value = list[Math.min(entry.next, list.length - 1)];
    entry.next++;
    return value;
  };

  return {
    requests,
    route(host, answers) {
      if (answers.length === 0) throw new Error('a route needs at least one answer');
      routes.set(bare(host), { answers: [...answers], next: 0 });
    },
    serve(host, handler) {
      served.set(bare(host), handler);
    },
    resolve(host, address) {
      names.set(bare(host), { addresses: [bare(address)], next: 0 });
    },
    rebind(host, addresses) {
      if (addresses.length === 0) throw new Error('rebind needs at least one address');
      names.set(bare(host), { addresses: addresses.map(bare), next: 0 });
    },
    slow(host, ms, method = 'POST') {
      const key = `${bare(host)} ${method.toUpperCase()}`;
      if (ms > 0) late.set(key, ms);
      else late.delete(key);
    },
    lookup(host) {
      const name = bare(host);
      if (isIP(name) !== 0) return Promise.resolve([name]);
      const set = names.get(name);
      if (set) return Promise.resolve([inTurn(set, set.addresses) ?? PUBLIC_ADDRESS]);
      if (name === 'localhost' || name.endsWith('.localhost')) return Promise.resolve(['127.0.0.1']);
      if (name === METADATA_NAME) return Promise.resolve([METADATA_ADDRESS]);
      return Promise.resolve([PUBLIC_ADDRESS]);
    },
    async send(address, request) {
      const at = bare(address);
      const host = bare(new URL(request.url).hostname);
      const handler = routes.has(at) ? undefined : (served.get(at) ?? (routes.has(host) ? undefined : served.get(host)));
      const route = routes.get(at) ?? routes.get(host);
      const answer = handler ? await handler(request.clone()) : route ? inTurn(route, route.answers) : undefined;
      if (!answer || 'refuse' in answer) throw new TypeError(`fetch failed: connect ECONNREFUSED ${at} (${host})`);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      requests.push({ at: new Date().toISOString(), method: request.method, url: request.url, address: at, headers, body: await request.text() });
      if ('timeout' in answer) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = request.signal;
          const abort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      const wait = late.get(`${host} ${request.method.toUpperCase()}`) ?? late.get(`${at} ${request.method.toUpperCase()}`);
      if (wait !== undefined) {
        await new Promise<void>((resolve, reject) => {
          const signal = request.signal;
          const abort = () => {
            clearTimeout(timer);
            reject(signal.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
          }, wait);
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      const raw = answer.body instanceof Uint8Array ? new Uint8Array(answer.body) : null;
      const body = answer.body === undefined || answer.status === 204 || answer.status === 304 ? null : raw ?? (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      const type = body !== null && raw === null && typeof answer.body !== 'string' ? { 'content-type': 'application/json' } : {};
      return new Response(body, { status: answer.status, headers: { ...type, ...(answer.headers ?? {}) } });
    },
    reset() {
      requests.length = 0;
      routes.clear();
      served.clear();
      names.clear();
      late.clear();
    },
  };
}
