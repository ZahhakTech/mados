// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Refused, reachOut, type Network } from '@mados/code-runtime';

export type TroubleKind = 'revoked' | 'throttled' | 'unavailable' | 'gone' | 'refused';

export class Trouble extends Error {
  override readonly name = 'Trouble';
  readonly kind: TroubleKind;
  readonly code: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  constructor(kind: TroubleKind, reason: string, extra: { code?: string | undefined; retryAfterSeconds?: number | undefined } = {}) {
    super(reason);
    this.kind = kind;
    this.code = extra.code;
    this.retryAfterSeconds = extra.retryAfterSeconds;
  }
}

export class Unreached extends Error {
  override readonly name = 'Unreached';
  readonly before: boolean;
  constructor(message: string, before: boolean) {
    super(message);
    this.before = before;
  }
}

export interface Call {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'PROPFIND' | 'REPORT';
  url: string;
  headers?: Readonly<Record<string, string>>;
  json?: unknown;
  form?: Readonly<Record<string, string>>;
  bytes?: Uint8Array;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface Answer {
  status: number;
  headers: ReadonlyMap<string, string>;
  bytes: Uint8Array;
  text(): string;
  json(): unknown;
}

export type Caller = (call: Call) => Promise<Answer>;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

export function callerFor(network: Network, hosts: readonly string[]): Caller {
  const allowHosts = new Set(hosts.map((h) => h.toLowerCase()));
  return (call) => send(network, allowHosts, call);
}

export function fetchOnce(network: Network, call: Call): Promise<Answer> {
  let host: string;
  try {
    host = new URL(call.url).hostname;
  } catch {
    return Promise.reject(new Trouble('refused', 'A media file of the post has an address that is not a web address.'));
  }
  return send(network, new Set([host]), call);
}

async function send(network: Network, allowHosts: ReadonlySet<string>, call: Call): Promise<Answer> {
  const headers: [string, string][] = Object.entries(call.headers ?? {});
  let body: Uint8Array | null = null;
  if (call.json !== undefined) {
    body = Buffer.from(JSON.stringify(call.json), 'utf8');
    headers.push(['content-type', 'application/json; charset=UTF-8']);
  } else if (call.form !== undefined) {
    body = Buffer.from(new URLSearchParams(Object.entries(call.form)).toString(), 'utf8');
    headers.push(['content-type', 'application/x-www-form-urlencoded']);
  } else if (call.bytes !== undefined) body = call.bytes;
  if (!headers.some(([name]) => name.toLowerCase() === 'accept')) headers.push(['accept', 'application/json']);
  const signal = AbortSignal.timeout(call.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const answer = await reachOut(
      { network, allowHosts, blocked: [], maxResponseBytes: call.maxBytes ?? DEFAULT_MAX_BYTES, signal },
      { url: call.url, method: call.method, headers, body },
    );
    const map = new Map(answer.headers.map(([name, value]) => [name.toLowerCase(), value]));
    const bytes = answer.body;
    return {
      status: answer.status,
      headers: map,
      bytes,
      text: () => Buffer.from(bytes).toString('utf8'),
      json: () => {
        try {
          return JSON.parse(Buffer.from(bytes).toString('utf8'), exactIds) as unknown;
        } catch {
          return null;
        }
      },
    };
  } catch (error) {
    if (error instanceof Refused) {
      const after = /redirect|answer from/.test(error.message);
      throw new Unreached(after ? `The network answered in a way we do not follow: ${error.message.replace(/\b(?:a )?code steps?\b/g, 'we')}` : error.message.replace(/\b(?:a )?code steps?\b/g, 'we'), !after);
    }
    throw new Unreached(error instanceof Error && error.name === 'TimeoutError' ? 'The network did not answer in time.' : `The network could not be reached: ${error instanceof Error ? error.message : String(error)}`, false);
  }
}

function exactIds(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number' || Number.isSafeInteger(value) || !Number.isInteger(value)) return value;
  const source = context?.source;
  return source !== undefined && /^-?\d+$/.test(source) ? source : value;
}

export function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

export function retryAfter(answer: Answer): number | undefined {
  const value = answer.headers.get('retry-after');
  if (value === undefined) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

export function kindOfStatus(status: number): TroubleKind {
  if (status === 401) return 'revoked';
  if (status === 429) return 'throttled';
  if (status === 404 || status === 410) return 'gone';
  if (status >= 500) return 'unavailable';
  return 'refused';
}

export function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}
