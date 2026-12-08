// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, mayDo, rows, type LinkTarget, type Place, type TimelineEntry, type TimelineSubject } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { MODULE, conversationSightSql, messageSightSql, visibleSql } from './store.ts';

const TIMELINE_LIMIT = 500;

export async function conversationTimeline(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  const kinds = [...(subject.types.includes('message') ? ['message', 'comment', 'feedback'] : []), ...(subject.types.includes('call') ? ['call', 'voicemail'] : [])];
  if (kinds.length === 0 || !(await mayDo(context, place, MODULE, 'view'))) return [];
  const params: unknown[] = [place.subAccountId, place.accountId, kinds];
  const param = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const sources: string[] = [];
  if (subject.record.kind === 'contact') sources.push(`m.contact_id = ${param(subject.record.id)}::uuid`);
  const whole = subject.conversations.filter((c) => c.messageIds === null).map((c) => c.conversationId);
  if (whole.length) sources.push(`m.conversation_id = ANY (${param(whole)}::uuid[])`);
  const some = subject.conversations.flatMap((c) => (c.messageIds === null ? [] : [{ c: c.conversationId, ms: c.messageIds }]));
  if (some.length) sources.push(`EXISTS (SELECT 1 FROM jsonb_to_recordset(${param(JSON.stringify(some))}::jsonb) AS x(c uuid, ms uuid[]) WHERE m.conversation_id = x.c AND m.id = ANY (x.ms))`);
  if (sources.length === 0) return [];
  const contactSeen = visibleSql('m.contact_id', context.visibility, params);
  const sight = await messageSightSql(context, place, params);
  const found = await rows<{ id: string; kind: string; direction: string; subject: string | null; body: string; at: Date }>(
    dbOf(context),
    `SELECT m.id, m.kind, m.direction, m.subject, m.body, m.at FROM messages m
     JOIN conversations c ON c.sub_account_id = m.sub_account_id AND c.account_id = m.account_id AND c.id = m.conversation_id
     WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.kind = ANY ($3::text[]) AND m.deleted_at IS NULL AND c.deleted_at IS NULL
       AND (${sources.join(' OR ')}) AND ${contactSeen} AND ${sight}
     ORDER BY m.at DESC, m.id DESC LIMIT ${TIMELINE_LIMIT}`,
    params,
  );
  return found.map((m) => {
    const call = m.kind === 'call' || m.kind === 'voicemail';
    const text = (m.subject ?? '').trim() || m.body.trim() || (call ? `${m.direction === 'inbound' ? 'Incoming' : 'Outgoing'} ${m.kind}` : '');
    return { id: `message:${m.id}`, type: call ? 'call' : 'message', at: m.at.toISOString(), refId: m.id, field: null, summary: text.slice(0, 140) };
  });
}

export async function linkableConversations(context: ToolContext, place: Place, targets: readonly LinkTarget[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (targets.length === 0) return out;
  const db = dbOf(context);
  const params: unknown[] = [place.subAccountId, place.accountId, targets.map((t) => t.id)];
  const contactSeen = visibleSql('c.contact_id', context.visibility, params);
  const sight = await conversationSightSql(context, place, params);
  const live = await rows<{ id: string }>(
    db,
    `SELECT c.id FROM conversations c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.id = ANY ($3::uuid[]) AND c.deleted_at IS NULL AND ${contactSeen} AND ${sight}`,
    params,
  );
  for (const c of live) out.set(c.id, new Set());
  const asked = targets.filter((t) => out.has(t.id)).flatMap((t) => t.parts.map((m) => ({ c: t.id, m })));
  if (asked.length) {
    const partParams: unknown[] = [place.subAccountId, place.accountId, JSON.stringify(asked)];
    const messageSight = await messageSightSql(context, place, partParams);
    const parts = await rows<{ conversation_id: string; id: string }>(
      db,
      `SELECT m.conversation_id, m.id FROM messages m JOIN jsonb_to_recordset($3::jsonb) AS x(c uuid, m uuid) ON m.conversation_id = x.c AND m.id = x.m
       WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.deleted_at IS NULL AND ${messageSight}`,
      partParams,
    );
    for (const p of parts) out.get(p.conversation_id)?.add(p.id);
  }
  return out;
}
