// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, rows, type Place } from '@mados/record-core';
import { ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Gateway } from '../gateway.ts';
import { Id, Instant } from '../agents/definition.ts';

export const SOURCE_KIND = 'ai-knowledge-source';
export const BASE_KIND = 'ai-knowledge-base';
export const PAGE_KIND = 'ai-knowledge-page';
export const TABLE_KIND = 'ai-knowledge-table';

export const SiteRefresh = z.enum(['daily', 'weekly', 'monthly', 'never']);
export type SiteRefresh = z.output<typeof SiteRefresh>;

export const KnowledgeSource = z.object({
  id: Id,
  kind: z.enum(['document', 'text', 'qa', 'site', 'table']),
  name: z.string(),
  question: z.string().nullable(),
  answer: z.string().nullable(),
  fileName: z.string().nullable(),
  contentType: z.string().nullable(),
  site: z.object({ url: z.string(), pageLimit: z.number().int(), refresh: SiteRefresh, lastCrawledAt: Instant.nullable(), lastError: z.string().nullable(), pages: z.number().int() }).nullable(),
  status: z.enum(['processing', 'ready', 'failed']),
  statusDetail: z.string().nullable(),
  tableId: Id.nullable(),
  updatedAt: Instant,
});

export const KnowledgeBase = z.object({
  id: Id,
  name: z.string(),
  sources: z.array(KnowledgeSource),
  usedBy: z.array(z.object({ id: Id, name: z.string(), status: z.string() })),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const Passage = z.object({ knowledgeBaseId: Id, sourceId: Id, pageId: Id.nullable(), title: z.string(), text: z.string(), score: z.number() });

export const PageOut = z.object({ id: Id, sourceId: Id, url: z.string(), title: z.string(), text: z.string(), excluded: z.boolean(), edited: z.boolean(), fetchedAt: Instant });

export interface SiteState {
  url: string;
  pageLimit: number;
  refresh: SiteRefresh;
  lastCrawledAt: string | null;
  lastError: string | null;
}

export interface BaseRow {
  id: string;
  name: string;
  version: string;
  created_at: Date;
  deleted_at: Date | null;
}

export interface SourceRow {
  id: string;
  knowledge_base_id: string;
  kind: 'document' | 'text' | 'qa' | 'site' | 'table';
  name: string;
  question: string | null;
  answer: string | null;
  file_name: string | null;
  content_type: string | null;
  body: string;
  site: SiteState | null;
  status: 'processing' | 'ready' | 'failed';
  status_detail: string | null;
  version: string;
  updated_at: Date;
  removed_at: Date | null;
}

export interface PageRow {
  id: string;
  source_id: string;
  url: string;
  title: string;
  text: string;
  hash: string;
  excluded: boolean;
  edited: boolean;
  fetched_at: Date;
  removed_at: Date | null;
  version: string;
}

export async function loadBase(db: ClientBase, place: Place, id: string, lock = false): Promise<BaseRow> {
  const row = await one<BaseRow>(db, `SELECT id, name, version::text, created_at, deleted_at FROM ai_knowledge_bases WHERE sub_account_id = $1 AND account_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  if (!row || row.deleted_at !== null) throw notFound();
  return row;
}

export async function sourcesOf(db: ClientBase, place: Place, baseId: string): Promise<SourceRow[]> {
  return rows<SourceRow>(db, 'SELECT *, version::text FROM ai_knowledge_sources WHERE sub_account_id = $1 AND account_id = $2 AND knowledge_base_id = $3 AND removed_at IS NULL ORDER BY updated_at, id', [
    place.subAccountId,
    place.accountId,
    baseId,
  ]);
}

export async function loadSource(db: ClientBase, place: Place, id: string, lock = false): Promise<SourceRow> {
  const row = await one<SourceRow>(
    db,
    `SELECT s.*, s.version::text FROM ai_knowledge_sources s JOIN ai_knowledge_bases b ON b.sub_account_id = s.sub_account_id AND b.account_id = s.account_id AND b.id = s.knowledge_base_id
      WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.id = $3 AND s.removed_at IS NULL AND b.deleted_at IS NULL${lock ? ' FOR UPDATE OF s' : ''}`,
    [place.subAccountId, place.accountId, id],
  );
  if (!row) throw notFound();
  return row;
}

export function sourceOut(row: SourceRow, pages = 0, tableId: string | null = null): z.input<typeof KnowledgeSource> {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    question: row.question,
    answer: row.answer,
    fileName: row.file_name,
    contentType: row.content_type,
    site: row.site === null ? null : { url: row.site.url, pageLimit: row.site.pageLimit, refresh: row.site.refresh, lastCrawledAt: row.site.lastCrawledAt, lastError: row.site.lastError, pages },
    status: row.status,
    statusDetail: row.status_detail,
    tableId,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function baseOut(db: ClientBase, place: Place, base: BaseRow): Promise<z.input<typeof KnowledgeBase>> {
  const sources = await sourcesOf(db, place, base.id);
  const pageCounts = await rows<{ source_id: string; n: number }>(
    db,
    'SELECT source_id, count(*)::int AS n FROM ai_knowledge_pages WHERE sub_account_id = $1 AND account_id = $2 AND source_id = ANY ($3::uuid[]) AND removed_at IS NULL GROUP BY source_id',
    [place.subAccountId, place.accountId, sources.map((s) => s.id)],
  );
  const tables = await rows<{ source_id: string; id: string }>(db, 'SELECT source_id, id FROM ai_knowledge_tables WHERE sub_account_id = $1 AND account_id = $2 AND source_id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    sources.filter((s) => s.kind === 'table').map((s) => s.id),
  ]);
  const usedBy = await usersOf(db, place, base.id);
  return {
    id: base.id,
    name: base.name,
    sources: sources.map((s) => sourceOut(s, pageCounts.find((p) => p.source_id === s.id)?.n ?? 0, tables.find((t) => t.source_id === s.id)?.id ?? null)),
    usedBy,
    createdAt: base.created_at.toISOString(),
    deletedAt: base.deleted_at?.toISOString() ?? null,
  };
}

export async function usersOf(db: ClientBase, place: Place, baseId: string, liveOnly = false): Promise<{ id: string; name: string; status: string }[]> {
  return rows(
    db,
    `SELECT a.id, a.name, a.status FROM ai_agents a
       LEFT JOIN ai_agent_versions v ON v.sub_account_id = a.sub_account_id AND v.account_id = a.account_id AND v.agent_id = a.id AND v.version = a.live_version
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.deleted_at IS NULL
        AND (coalesce(v.definition->'knowledgeBaseIds', '[]'::jsonb) ? $3::text OR (NOT $4 AND a.draft->'knowledgeBaseIds' ? $3::text))
        AND (NOT $4 OR a.live_version IS NOT NULL)
      ORDER BY a.created_at`,
    [place.subAccountId, place.accountId, baseId, liveOnly],
  );
}

export function cut(text: string, size = 900): string[] {
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (clean === '') return [];
  const out: string[] = [];
  let current = '';
  for (const piece of clean.split(/(?<=[.!?])\s+|\n{2,}/)) {
    if (current.length + piece.length + 1 > size && current !== '') {
      out.push(current.trim());
      current = '';
    }
    if (piece.length > size) {
      for (let i = 0; i < piece.length; i += size) out.push(piece.slice(i, i + size));
      continue;
    }
    current = current === '' ? piece : `${current} ${piece}`;
  }
  if (current.trim() !== '') out.push(current.trim());
  return out;
}

export async function embed(context: ToolContext, gateway: Gateway, texts: readonly string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += 100) {
    const batch = texts.slice(i, i + 100);
    const { reply } = await gateway.call(context, { feature: 'live-agents', kind: 'embed', messages: batch.map((content) => ({ role: 'user' as const, content: content.slice(0, 8_000) })) }, { inPlace: true });
    if (reply.kind !== 'embedding' || reply.vectors.length !== batch.length) throw new ToolError({ code: 'internal', message: 'The model gave no embedding for some passages; try again.' });
    for (const item of reply.vectors) out.push(item);
  }
  return out;
}

export async function keepPassages(
  context: ToolContext,
  gateway: Gateway,
  db: ClientBase,
  place: Place,
  source: { id: string; baseId: string },
  passages: readonly { title: string; text: string }[],
  pageId: string | null = null,
): Promise<void> {
  await db.query(`DELETE FROM ai_knowledge_passages WHERE sub_account_id = $1 AND account_id = $2 AND source_id = $3 AND ${pageId === null ? 'page_id IS NULL' : 'page_id = $4'}`, [
    place.subAccountId,
    place.accountId,
    source.id,
    ...(pageId === null ? [] : [pageId]),
  ]);
  if (passages.length === 0) return;
  const vectors = await embed(context, gateway, passages.map((p) => `${p.title}\n${p.text}`));
  for (const [i, p] of passages.entries()) {
    await db.query(
      `INSERT INTO ai_knowledge_passages (sub_account_id, account_id, id, knowledge_base_id, source_id, page_id, title, text, embedding) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::real[])`,
      [place.subAccountId, place.accountId, uuidv7(), source.baseId, source.id, pageId, p.title, p.text, vectors[i] ?? []],
    );
  }
}

export async function nearest(context: ToolContext, gateway: Gateway, db: ClientBase, place: Place, ids: readonly string[], query: string, limit: number): Promise<z.input<typeof Passage>[]> {
  const [vector] = await embed(context, gateway, [query]);
  if (!vector) return [];
  const found = await rows<{ knowledge_base_id: string; source_id: string; page_id: string | null; title: string; text: string; embedding: number[] }>(
    db,
    `SELECT p.knowledge_base_id, p.source_id, p.page_id, p.title, p.text, p.embedding FROM ai_knowledge_passages p
       JOIN ai_knowledge_sources s ON s.sub_account_id = p.sub_account_id AND s.account_id = p.account_id AND s.id = p.source_id AND s.removed_at IS NULL
       LEFT JOIN ai_knowledge_pages g ON g.sub_account_id = p.sub_account_id AND g.account_id = p.account_id AND g.id = p.page_id
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.knowledge_base_id = ANY ($3::uuid[])
        AND (p.page_id IS NULL OR (g.excluded = false AND g.removed_at IS NULL))`,
    [place.subAccountId, place.accountId, ids],
  );
  const norm = Math.hypot(...vector) || 1;
  return found
    .map((p) => {
      const v = p.embedding.map(Number);
      const length = v.length === vector.length ? Math.hypot(...v) || 1 : 1;
      const dot = v.length === vector.length ? v.reduce((n, x, i) => n + x * (vector[i] ?? 0), 0) : 0;
      return { knowledgeBaseId: p.knowledge_base_id, sourceId: p.source_id, pageId: p.page_id, title: p.title, text: p.text, score: dot / (length * norm) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function sourceLine(context: ToolContext, before: SourceRow | null, after: SourceRow): void {
  const snap = (r: SourceRow) =>
    json({ knowledgeBaseId: r.knowledge_base_id, kind: r.kind, name: r.name, question: r.question, answer: r.answer, fileName: r.file_name, removed: r.removed_at !== null, ...(r.site === null ? {} : { refresh: r.site.refresh }) });
  context.activity.change({ recordKind: SOURCE_KIND, recordId: after.id, before: before === null ? null : snap(before), after: snap(after), versionBefore: before === null ? null : Number(before.version), versionAfter: Number(after.version) });
}
