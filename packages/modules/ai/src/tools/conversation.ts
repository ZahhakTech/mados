// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError, untrustedIn, type ToolContext } from '@mados/tools';

export const str = (value: unknown): string => (typeof value === 'string' ? value : '');
export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export async function read(context: ToolContext, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await context.tools.call(tool, input);
  if (!result.ok) throw new ToolError(result.error);
  return isObject(result.data) ? result.data : {};
}

export interface Said {
  id: string;
  untrusted: boolean;
  direction: string;
  kind: string;
  status: string;
  body: string;
  at: string;
  attachments: { fileId: string | null; fileName: string; contentType: string; sizeBytes: number; blocked: boolean }[];
}

export async function messagesOf(context: ToolContext, conversationId: string): Promise<Said[]> {
  const out: Said[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data = await read(context, 'conversations.messages.list', { conversationId, limit: 100, ...(cursor === null ? {} : { cursor }) });
    const list = Array.isArray(data['messages']) ? data['messages'] : [];
    for (const m of list) {
      if (!isObject(m)) continue;
      out.push({
        id: str(m['id']),
        untrusted: untrustedIn([m]).length > 0,
        direction: str(m['direction']),
        kind: str(m['kind']),
        status: str(m['status']),
        body: str(m['body']),
        at: str(m['at']),
        attachments: (Array.isArray(m['attachments']) ? m['attachments'] : []).filter(isObject).map((a) => ({
          fileId: typeof a['fileId'] === 'string' ? a['fileId'] : null,
          fileName: str(a['fileName']),
          contentType: str(a['contentType']),
          sizeBytes: typeof a['sizeBytes'] === 'number' ? a['sizeBytes'] : 0,
          blocked: a['blocked'] === true,
        })),
      });
    }
    cursor = typeof data['cursor'] === 'string' ? data['cursor'] : null;
    if (cursor === null) break;
  }
  return out.slice(-200);
}

export async function conversationLines(context: ToolContext, conversationId: string, most: number): Promise<{ text: string; untrusted: string[] }> {
  const said = (await messagesOf(context, conversationId)).filter((m) => m.kind !== 'comment' && !NOT_SAID.has(m.status) && m.body.trim() !== '').slice(-most);
  return { text: said.map((m) => `${m.direction === 'inbound' ? 'Contact' : 'Business'}: ${spokenText(m.body)}`).join('\n'), untrusted: said.filter((m) => m.untrusted).map((m) => m.id) };
}

const NOT_SAID = new Set(['scheduled', 'cancelled', 'blocked', 'failed']);

export const spokenText = (body: string): string =>
  body.trim().replace(/</g, '‹').replace(/>/g, '›').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').join('\n  | ');
