// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

// Generated from the tool registry by @mados/tools. Do not edit; run the generator.

export interface Tools {
  "notes.add": {
    input: {
      body: string;
      tags?: Array<string>;
    };
    output: {
      id: string;
      body: string;
      tags: Array<string>;
      createdAt: string;
      removedAt: string | null;
      createdBy: {
        kind: string;
        id: string;
      };
    };
  };
  "notes.get": {
    input: {
      id: string;
    };
    output: {
      id: string;
      body: string;
      tags: Array<string>;
      createdAt: string;
      removedAt: string | null;
      createdBy: {
        kind: string;
        id: string;
      };
    };
  };
  "notes.remove": {
    input: {
      id: string;
    };
    output: {
      id: string;
      body: string;
      tags: Array<string>;
      createdAt: string;
      removedAt: string | null;
      createdBy: {
        kind: string;
        id: string;
      };
    };
  };
  "notes.restore": {
    input: {
      id: string;
    };
    output: {
      id: string;
      body: string;
      tags: Array<string>;
      createdAt: string;
      removedAt: string | null;
      createdBy: {
        kind: string;
        id: string;
      };
    };
  };
}

export type ToolName = keyof Tools;

export const ROUTES: Record<ToolName, Route> = {
  "notes.add": { method: 'POST', path: '/notes/add', changes: true },
  "notes.get": { method: 'GET', path: '/notes/get', changes: false },
  "notes.remove": { method: 'POST', path: '/notes/remove', changes: true },
  "notes.restore": { method: 'POST', path: '/notes/restore', changes: true },
};

export interface Route {
  method: 'GET' | 'POST';
  path: string;
  changes: boolean;
}

export interface ToolErrorBody {
  code: string;
  message: string;
  fields?: Array<{ path: string; message: string }>;
  suggestions?: Array<string>;
  approval?: { id: string; url?: string };
  retryAfterSeconds?: number;
}

export interface OperationInfo {
  id: string;
  replayed: boolean;
  derived: boolean;
  note?: string;
  /** The Activity log entry the change is in, for "Undo" (activity-log.undo). */
  entryId?: string;
}

export interface ToolResult<T> {
  data: T;
  operation: OperationInfo | null;
}

export class ToolCallError extends Error {
  readonly status: number;
  readonly error: ToolErrorBody;

  constructor(status: number, error: ToolErrorBody) {
    super(error.message);
    this.name = 'ToolCallError';
    this.status = status;
    this.error = error;
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

export interface ClientOptions {
  baseUrl: string;
  fetch?: Fetch;
  /** Extra headers per request, such as the key or session. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /**
   * The Sub-account calls act in, sent as the Sub-Account-Id header; null or undefined means
   * Account scope. A function is asked on every call, so it can follow the one chosen in the app.
   */
  subAccountId?: string | null | (() => string | null | undefined);
  /** Retries after a lost reply or a busy server. Defaults to 3. */
  retries?: number;
  /** Milliseconds to wait before retry number n (from 1). */
  retryDelay?: (attempt: number) => number;
}

export interface CallOptions {
  /** Defaults to a new id per call; every retry of that call reuses it. */
  operationId?: string;
  approvalId?: string;
  /** The Sub-account for this call only, over the client's; null for Account scope. */
  subAccountId?: string | null;
}

export interface ToolClient {
  call<K extends ToolName>(name: K, input: Tools[K]['input'], options?: CallOptions): Promise<ToolResult<Tools[K]['output']>>;
  /** For callers that only know the name at run time, such as the CLI. */
  callByName(name: string, input: unknown, options?: CallOptions): Promise<ToolResult<unknown>>;
}

const RETRY_STATUSES = new Set([502, 503, 504]);

export function createToolClient(options: ClientOptions): ToolClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const send: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const retries = options.retries ?? 3;
  const retryDelay = options.retryDelay ?? ((attempt: number) => 200 * 2 ** (attempt - 1));

  async function callByName(name: string, input: unknown, callOptions: CallOptions = {}): Promise<ToolResult<unknown>> {
    const route: Route = (ROUTES as Record<string, Route | undefined>)[name] ?? {
      method: 'POST',
      path: '/' + name.split('.').join('/'),
      changes: true,
    };
    const headers: Record<string, string> = { accept: 'application/json', ...(await options.headers?.()) };
    if (route.changes) headers['Operation-Id'] = callOptions.operationId ?? uuidv7();
    if (callOptions.approvalId !== undefined) headers['Approval-Id'] = callOptions.approvalId;
    const chosen = options.subAccountId;
    const subAccountId =
      callOptions.subAccountId !== undefined ? callOptions.subAccountId : typeof chosen === 'function' ? chosen() : chosen;
    if (subAccountId) headers['Sub-Account-Id'] = subAccountId;
    let url = baseUrl + route.path;
    let body: string | undefined;
    if (route.method === 'GET') {
      url += queryString(input);
    } else {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(input ?? {});
    }
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) await sleep(retryDelay(attempt));
      let response: Response;
      try {
        response = await send(url, body === undefined ? { method: route.method, headers } : { method: route.method, headers, body });
      } catch (error) {
        if (attempt < retries) continue;
        throw error;
      }
      const payload = (await response.json().catch(() => ({}))) as { data?: unknown; operation?: OperationInfo | null; error?: ToolErrorBody };
      const busy = response.status === 409 && payload.error?.code === 'operation_in_progress';
      if ((RETRY_STATUSES.has(response.status) || busy) && attempt < retries) continue;
      if (!response.ok || payload.error) {
        throw new ToolCallError(response.status, payload.error ?? { code: 'internal', message: 'HTTP ' + String(response.status) });
      }
      return { data: payload.data, operation: payload.operation ?? null };
    }
  }

  return {
    call: (name, input, callOptions) => callByName(name, input, callOptions) as Promise<ToolResult<never>>,
    callByName,
  };
}

function queryString(input: unknown): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries((input ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(value) && value.length === 0) {
      params.append(key, '');
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== null) params.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item as string | number | boolean));
    }
  }
  const text = params.toString();
  return text ? '?' + text : '';
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** A UUIDv7, so operation ids sort by time. */
function uuidv7(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  // eslint-disable-next-line no-restricted-syntax -- the generated client runs where its caller does
  let time = Date.now();
  for (let index = 5; index >= 0; index--) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}
