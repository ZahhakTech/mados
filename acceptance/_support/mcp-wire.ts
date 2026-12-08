// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { In, Out } from '../contracts/shared.ts';
import { P, as, sub } from './platform.ts';
import { done } from './steps.ts';

export const MODERN = '2026-07-28';
export const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_SERVER = 'io.modelcontextprotocol/serverInfo';
export const META_TOOLS = ['actions_search', 'actions_run_read', 'actions_run_write'] as const;

export interface Answer {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

export interface ListedTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown };
}

export interface Called {
  status: number;
  ok: boolean;
  text: string;
  structured: Record<string, unknown>;
  error: { code: string; message: string } | null;
  next: string | null;
  rpc: { code: number; message: string } | null;
}

export interface Wire {
  host: string;
  send(method: string, params?: Record<string, unknown>, headers?: Record<string, string>): Promise<Answer>;
  tool(name: string, args?: Record<string, unknown>): Promise<Called>;
  list(): Promise<ListedTool[]>;
}

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

export type Surface = 'lean' | 'code';

export const mcpPath = (surface: Surface): string => (surface === 'lean' ? '/mcp?tools=lean' : '/mcp');

export function wire(h: Harness, host: string, token: () => Promise<string | null>, surface: Surface = 'lean'): Wire {
  let id = 0;
  const send: Wire['send'] = async (method, params = {}, headers = {}) => {
    const bearer = await token();
    const response = await h.fetch(`https://${host}${mcpPath(surface)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = recordOf(JSON.parse(text));
    } catch {
      body = { text: text.slice(0, 300) };
    }
    return { status: response.status, headers: response.headers, body };
  };
  return {
    host,
    send,
    async tool(name, args = {}) {
      const { status, body } = await send('tools/call', { name, arguments: args });
      const rpcError = isRecord(body['error']) ? { code: Number(body['error']['code']), message: String(body['error']['message'] ?? '') } : null;
      const result = recordOf(body['result']);
      const content = Array.isArray(result['content']) ? result['content'] : [];
      const text = content.map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : '')).join('\n');
      const structured = recordOf(result['structuredContent']);
      const failed = result['isError'] === true;
      const error = failed && isRecord(structured['error']) ? { code: String(structured['error']['code'] ?? ''), message: String(structured['error']['message'] ?? '') } : null;
      const next = typeof structured['next_step'] === 'string' ? structured['next_step'] : null;
      return { status, ok: status === 200 && rpcError === null && !failed, text, structured, error, next, rpc: rpcError };
    },
    async list() {
      const { status, body } = await send('tools/list', {});
      const tools = recordOf(body['result'])['tools'];
      if (status !== 200 || !Array.isArray(tools)) throw new Error(`tools/list answered ${status}: ${JSON.stringify(body).slice(0, 300)}`);
      return tools as ListedTool[];
    },
  };
}

export const said = (c: Called): string => (c.ok ? 'ok' : c.rpc ? `rpc ${c.rpc.code}: ${c.rpc.message}` : `${c.error?.code ?? `http ${c.status}`}: ${c.text}`);

export type Granted = { grant: Out<typeof P.GrantCreate>; wire: Wire };

export async function granted(h: Harness, expect: Expect, who: string, input: Partial<In<typeof P.GrantCreate>>, place: string | null = 'Acme', brand = 'Harbor Digital', surface: Surface = 'lean'): Promise<Granted> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  const grant = await done(expect, as(h, who, place), P.GrantCreate, { clientId, ...input }, `${who} connecting an assistant`);
  const host = h.world.brand(brand).host;
  const subject = h.world.user(who).subject;
  let kept: Promise<string> | undefined;
  const token = () => (kept ??= h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] }).then((t) => t.accessToken));
  return { grant, wire: wire(h, host, token, surface) };
}

export const acmeAndBirch = (h: Harness, expect: Expect): Promise<Granted> =>
  granted(h, expect, 'Owner of Harbor', { subAccountIds: [sub(h, 'Acme'), sub(h, 'Birch')], access: 'full' }, null);

export function wireOf(h: Harness, session: { host: string; token(surface: 'mcp'): Promise<string | null> }, surface: Surface = 'lean'): Wire {
  return wire(h, session.host, () => session.token('mcp'), surface);
}

export function modern(method: string, params: Record<string, unknown> = {}, version = MODERN): { params: Record<string, unknown>; headers: Record<string, string> } {
  const name = typeof params['name'] === 'string' ? params['name'] : null;
  return {
    params: { ...params, _meta: { ...recordOf(params['_meta']), [META_VERSION]: version } },
    headers: { 'mcp-protocol-version': version, 'mcp-method': method, ...(name === null ? {} : { 'mcp-name': name }) },
  };
}

export const resultOf = (a: Answer): Record<string, unknown> => recordOf(a.body['result']);
export const rpcErrorOf = (a: Answer): { code: number; message: string; data: Record<string, unknown> } | null =>
  isRecord(a.body['error']) ? { code: Number(a.body['error']['code']), message: String(a.body['error']['message'] ?? ''), data: recordOf(a.body['error']['data']) } : null;

export function serverNameOf(result: Record<string, unknown>): string | null {
  const meta = recordOf(result['_meta']);
  const info = recordOf(meta[META_SERVER]);
  const legacy = recordOf(result['serverInfo']);
  const name = info['name'] ?? legacy['name'];
  return typeof name === 'string' && name.trim() !== '' ? name : null;
}

const REGEX_KEYWORDS = new Set(['pattern', 'patternProperties', 'propertyNames']);
const NAMED_SCHEMAS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas']);

export function patternsIn(schema: unknown, at = '#'): string[] {
  if (Array.isArray(schema)) return schema.flatMap((item, i) => patternsIn(item, `${at}/${i}`));
  if (!isRecord(schema)) return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (REGEX_KEYWORDS.has(key)) found.push(`${at}/${key}`);
    if (NAMED_SCHEMAS.has(key) && isRecord(value)) for (const [name, inner] of Object.entries(value)) found.push(...patternsIn(inner, `${at}/${key}/${name}`));
    else if (key !== 'enum' && key !== 'const' && key !== 'default' && key !== 'examples') found.push(...patternsIn(value, `${at}/${key}`));
  }
  return found;
}

export function descriptionsIn(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(descriptionsIn);
  if (!isRecord(schema)) return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description' && typeof value === 'string') found.push(value);
    else if (NAMED_SCHEMAS.has(key) && isRecord(value)) for (const inner of Object.values(value)) found.push(...descriptionsIn(inner));
    else if (key !== 'enum' && key !== 'const' && key !== 'default' && key !== 'examples') found.push(...descriptionsIn(value));
  }
  return found;
}

const DOTTED = /(?<![\w.-])[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+/g;
export const dottedWords = (text: string): string[] => [...text.matchAll(DOTTED)].map((m) => m[0]);

export const dottedTools = (h: Harness, text: string): string[] => dottedWords(text).filter((word) => h.registry.get(word) !== undefined);

export const mcpNameOf = (name: string): string => name.replace(/[.-]/g, '_');
