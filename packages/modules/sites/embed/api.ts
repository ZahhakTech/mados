// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type Answer<T> = { ok: true; data: T } | { ok: false; code: string; message: string; field: string | null; retryAfterSeconds: number | null };

export function ownScript(attribute: string): { key: string; base: string } | null {
  const me = document.currentScript;
  if (!(me instanceof HTMLScriptElement)) return null;
  const key = me.getAttribute(attribute);
  if (key === null || key === '') return null;
  try {
    return { key, base: new URL(me.src).origin };
  } catch {
    return null;
  }
}

export function stored(name: string): string | null {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
}

export function store(name: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(name);
    else localStorage.setItem(name, value);
  } catch {
  }
}

export async function keyInfo(base: string, key: string): Promise<{ api: string; design: unknown; chat: unknown } | null> {
  try {
    const response = await fetch(`${base}/_ps/api?key=${encodeURIComponent(key)}`);
    if (!response.ok) return null;
    const body = (await response.json()) as { api?: unknown; design?: unknown; chat?: unknown };
    return typeof body.api === 'string' ? { api: body.api, design: body.design, chat: body.chat } : null;
  } catch {
    return null;
  }
}

export async function apiOf(base: string, key: string): Promise<string | null> {
  return (await keyInfo(base, key))?.api ?? null;
}

export function visitorCaller(api: string, sessionName: string, options: { keep?: () => boolean } = {}) {
  const keep = options.keep ?? (() => true);
  let session = keep() ? stored(sessionName) : null;
  return async function call<T>(tool: string, input: Record<string, string | number | boolean | object | undefined>, options: { read?: boolean; keepalive?: boolean } = {}): Promise<Answer<T>> {
    const path = `${api}/${tool.split('.').join('/')}`;
    const headers: Record<string, string> = {};
    if (session !== null) headers['Visitor-Session'] = session;
    let response: Response;
    try {
      if (options.read === true) {
        const query = new URLSearchParams();
        for (const [name, value] of Object.entries(input)) if (value !== undefined) query.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
        response = await fetch(`${path}?${query.toString()}`, { headers });
      } else {
        headers['content-type'] = 'application/json';
        response = await fetch(path, { method: 'POST', headers, body: JSON.stringify(input), keepalive: options.keepalive === true });
      }
    } catch {
      return { ok: false, code: 'offline', message: 'Could not reach us. Check your connection.', field: null, retryAfterSeconds: null };
    }
    const given = response.headers.get('Visitor-Session');
    if (given !== null) session = given;
    if (!keep()) store(sessionName, null);
    else if (session !== null && stored(sessionName) !== session) store(sessionName, session);
    let body: { data?: T; error?: { code?: string; message?: string; fields?: { path?: unknown; message?: string }[]; retryAfterSeconds?: number } };
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = {};
    }
    if (response.ok && body.data !== undefined) return { ok: true, data: body.data };
    const error = body.error ?? {};
    const first = error.fields?.[0];
    return {
      ok: false,
      code: error.code ?? 'internal',
      message: first?.message ?? error.message ?? 'Something went wrong. Try again in a moment.',
      field: first === undefined ? null : String(first.path),
      retryAfterSeconds: typeof error.retryAfterSeconds === 'number' ? error.retryAfterSeconds : null,
    };
  };
}
