// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../src/index.ts';
import { ok, rest, OWNER } from './attack-records.ts';

export { OWNER };

export interface Assistant {
  token(): Promise<string>;
  grantId: string;
  host: string;
}

export const CODE = '/mcp';
export const LEAN = '/mcp?tools=lean';

export async function connect(h: Harness, who: string, input: Record<string, unknown>, from: string | null = null, brand = 'Harbor Digital'): Promise<Assistant> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  const grant = ok<{ id: string }>(await rest(h, who, from).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const host = h.world.brand(brand).host;
  const subject = h.world.user(who).subject;
  return { token: async () => (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken, grantId: grant.id, host };
}

export function harnessAssistant(h: Harness, who: string, options: Parameters<Harness['assistant']>[1] = {}): Assistant {
  const session = h.assistant(who, options);
  return { token: async () => (await session.token('mcp')) ?? '', grantId: session.grant.id, host: session.host };
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

export async function rpc(h: Harness, who: Assistant, method: string, params: Record<string, unknown> = {}, path: string = CODE): Promise<Answer> {
  const response = await h.fetch(`https://${who.host}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${await who.token()}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: response.status, body: { text: text.slice(0, 500) } };
  }
}

export interface Called {
  ok: boolean;
  text: string;
  data: Record<string, unknown>;
  code: string;
  message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value: unknown, otherwise: string): string => (typeof value === 'string' ? value : otherwise);

export async function call(h: Harness, who: Assistant, name: string, args: Record<string, unknown>, path: string = CODE): Promise<Called> {
  const { status, body } = await rpc(h, who, 'tools/call', { name, arguments: args }, path);
  if (isRecord(body['error'])) return { ok: false, text: JSON.stringify(body['error']), data: {}, code: `rpc ${JSON.stringify(body['error']['code'])}`, message: textOf(body['error']['message'], '') };
  const result = isRecord(body['result']) ? body['result'] : {};
  const data = isRecord(result['structuredContent']) ? result['structuredContent'] : {};
  const text = (Array.isArray(result['content']) ? result['content'] : []).map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : '')).join('\n');
  if (status !== 200) return { ok: false, text, data, code: `http ${status}`, message: text.slice(0, 300) };
  if (result['isError'] === true) {
    const error = isRecord(data['error']) ? data['error'] : {};
    return { ok: false, text, data, code: textOf(error['code'], 'none'), message: textOf(error['message'], text) };
  }
  return { ok: true, text, data, code: 'ok', message: '' };
}

export const execute = (h: Harness, who: Assistant, code: string, more: Record<string, unknown> = {}): Promise<Called> => call(h, who, 'execute', { code, ...more });

export const search = (h: Harness, who: Assistant, code: string, more: Record<string, unknown> = {}): Promise<Called> => call(h, who, 'search', { code, ...more });

export function resultOf<T = unknown>(called: Called, what: string): T {
  if (!called.ok) throw new Error(`${what}: ${called.code}: ${called.text.slice(0, 1500)}`);
  return called.data['result'] as T;
}

export async function listed(h: Harness, who: Assistant, path: string): Promise<string[]> {
  const { status, body } = await rpc(h, who, 'tools/list', {}, path);
  const result = isRecord(body['result']) ? body['result'] : {};
  const tools = Array.isArray(result['tools']) ? result['tools'] : [];
  if (status !== 200) throw new Error(`tools/list at ${path} answered ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  return tools.flatMap((tool) => (isRecord(tool) && typeof tool['name'] === 'string' ? [tool['name']] : []));
}

export const said = (called: Called): string => (called.ok ? `ok ${JSON.stringify(called.data['result'] ?? called.data).slice(0, 300)}` : `${called.code}: ${called.message.slice(0, 300)}`);

export const marker = (label: string): string => `${label}-${randomUUID().slice(0, 8)}`;

export async function contactsWith(h: Harness, fragment: string, subAccount = 'Acme', who = OWNER): Promise<number> {
  const listedContacts = ok<{ contacts: unknown[] }>(await rest(h, who, subAccount).call('contacts.list', { filter: { field: 'email', op: 'contains', value: fragment }, limit: 200 }), `listing ${fragment} in ${subAccount}`);
  return listedContacts.contacts.length;
}

export async function contact(h: Harness, subAccount: string, email: string, firstName = 'Ada', who = OWNER): Promise<string> {
  return ok<{ id: string }>(await rest(h, who, subAccount).call('contacts.create', { firstName, email }), `a Contact in ${subAccount}`).id;
}

export interface Entry {
  action: string;
  principalKind: string;
  principalId: string;
  onBehalfOf: string | null;
  subAccountId: string | null;
}

export async function entriesOf(h: Harness, grantId: string): Promise<Entry[]> {
  const { rows } = await h.pools.admin.query<Entry>(
    `SELECT action, principal_kind AS "principalKind", principal_id AS "principalId", on_behalf_of AS "onBehalfOf", sub_account_id::text AS "subAccountId"
       FROM activity_log WHERE principal_id = $1 ORDER BY at, id`,
    [grantId],
  );
  return rows;
}

export const js = (value: unknown): string => JSON.stringify(value);
