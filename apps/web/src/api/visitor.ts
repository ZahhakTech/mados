// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { LINK_GONE, SIGNED_OUT } from '@mados/shared';
import { READ_TOOLS } from './reads.generated.ts';
import type { ToolInput, ToolName, ToolOutput } from './tools.generated.ts';
import { newOperationId, queryString, ToolCallError, type ErrorBody } from './tools.ts';

const VISITOR_SESSION = 'visitor-session';

export interface VisitorClient {
  call<N extends ToolName>(name: N, input: ToolInput<N>, operationId?: string, turnstileResponse?: string): Promise<ToolOutput<N>>;
  callNamed<T>(name: string, input: object, operationId?: string): Promise<T>;
}

export function visitorClient(host: string | null): VisitorClient {
  let session: string | null = null;
  const named = async <T>(name: string, input: object, operationId?: string, turnstileResponse?: string): Promise<T> => {
    const read = READ_TOOLS.has(name);
    const path = `/api/${name.split('.').join('/')}`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (host) headers['x-forwarded-host'] = host;
    if (session) headers[VISITOR_SESSION] = session;
    if (!read) {
      if (turnstileResponse) headers['Turnstile-Response'] = turnstileResponse;
      headers['content-type'] = 'application/json';
      headers['operation-id'] = operationId ?? newOperationId();
    }
    const query = read ? queryString(input) : '';
    let response: Response;
    try {
      response = await fetch(query ? `${path}?${query}` : path, read ? { headers } : { method: 'POST', headers, body: JSON.stringify(input) });
    } catch (error) {
      throw new ToolCallError({ code: 'network', message: (error as Error).message });
    }
    session ??= response.headers.get(VISITOR_SESSION);
    let body: { data?: T; error?: ErrorBody };
    try {
      body = (await response.json()) as { data?: T; error?: ErrorBody };
    } catch {
      throw new ToolCallError({ code: 'internal', message: `The API answered ${response.status} without a body.` });
    }
    if (body.error) throw new ToolCallError(body.error.code === 'unauthenticated' && body.error.message === SIGNED_OUT ? { ...body.error, message: LINK_GONE } : body.error);
    return body.data as T;
  };
  return {
    call<N extends ToolName>(name: N, input: ToolInput<N>, operationId?: string, turnstileResponse?: string) {
      return named<ToolOutput<N>>(name, input, operationId, turnstileResponse);
    },
    callNamed: named,
  };
}

export type LinkLookup<T> = { client: VisitorClient; data: T; error: null } | { client: VisitorClient; data: null; error: ToolCallError };

export async function visitorForLink<T>(first: (client: VisitorClient) => Promise<T>): Promise<LinkLookup<T>> {
  const hosts = import.meta.env.DEV ? await seededBrandHosts() : [];
  let missing: LinkLookup<T> | null = null;
  for (const host of hosts.length ? hosts : [null]) {
    const client = visitorClient(host);
    try {
      return { client, data: await first(client), error: null };
    } catch (caught) {
      const error = caught instanceof ToolCallError ? caught : new ToolCallError({ code: 'internal', message: String(caught) });
      if (error.code !== 'not_found') return { client, data: null, error };
      missing ??= { client, data: null, error };
    }
  }
  return missing ?? { client: visitorClient(null), data: null, error: new ToolCallError({ code: 'not_found', message: 'Not found.' }) };
}

async function seededBrandHosts(): Promise<string[]> {
  try {
    const world = (await (await fetch('/__dev/sign-in/world')).json()) as { brands?: { host: string }[] };
    return (world.brands ?? []).map((b) => b.host);
  } catch {
    return [];
  }
}
