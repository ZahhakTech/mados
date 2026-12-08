// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ToolContext } from '@mados/tools';
import * as z from 'zod';
import { REMOVABLE_MS, ROW_KINDS, type ImportData, type KindCount, type RowKind } from '../imports.ts';
import { SOURCE_KINDS, SOURCES, SOURCE_TITLES, type SourceKind } from '../sources/port.ts';
import type { PlatformObject } from '../store.ts';
import { Id, Instant, dbOf, rows } from '../util.ts';

const PROBLEMS = 50;

const Count = z.object({ made: z.number().int(), updated: z.number().int(), skipped: z.number().int() });

export const Import = z.object({
  id: Id,
  status: z.enum(['running', 'finished', 'removed', 'stopped']),
  source: z.string().nullable(),
  fileName: z.string(),
  format: z.enum(['json', 'csv', 'api']),
  total: z.number().int(),
  written: z.number().int(),
  skipped: z.number().int(),
  byKind: z.object({ message: z.number().int(), call: z.number().int(), booking: z.number().int(), payment: z.number().int(), order: z.number().int(), optOut: z.number().int() }),
  problems: z.array(z.object({ row: z.number().int(), kind: z.enum([...ROW_KINDS, ...SOURCE_KINDS]), reason: z.string(), sourceId: z.string().nullable().optional(), name: z.string().nullable().optional() })),
  startedBy: Id.nullable(),
  startedAt: Instant,
  finishedAt: Instant.nullable(),
  removableUntil: Instant.nullable(),
  removedAt: Instant.nullable(),
  origin: z.enum(['file', 'api']).optional(),
  connectionId: Id.nullable().optional(),
  sourceName: z.enum(SOURCES).nullable().optional(),
  business: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  phase: z.enum(SOURCE_KINDS).nullable().optional(),
  records: z.object({ company: Count, contact: Count, opportunity: Count, appointment: Count, note: Count, task: Count }).nullable().optional(),
  notes: z.array(z.string()).optional(),
  waiting: z.object({ reason: z.string(), until: Instant }).nullable().optional(),
});
export type ImportOut = z.output<typeof Import>;

const NONE: KindCount = { made: 0, updated: 0, skipped: 0 };

export async function importOut(context: ToolContext, imp: PlatformObject<ImportData>): Promise<ImportOut> {
  const d = imp.data;
  const by = (kind: RowKind) => d.byKind[kind] ?? 0;
  const base = {
    id: imp.id,
    status: d.status,
    source: d.source,
    fileName: d.fileName,
    format: d.format,
    total: d.total,
    written: d.written,
    skipped: d.skipped,
    byKind: { message: by('message'), call: by('call'), booking: by('booking'), payment: by('payment'), order: by('order'), optOut: by('opt-out') },
    startedBy: d.startedBy,
    startedAt: d.startedAt,
    finishedAt: d.finishedAt,
    removableUntil: d.status === 'finished' && d.finishedAt !== null ? new Date(Date.parse(d.finishedAt) + REMOVABLE_MS).toISOString() : null,
    removedAt: d.removedAt,
  };
  const api = d.api;
  if (api === undefined) {
    const problems = await rows<{ line: number; kind: RowKind; reason: string }>(
      dbOf(context),
      `SELECT line, kind, reason FROM platform_import_rows
        WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND import_id = $2 AND outcome = 'skipped' ORDER BY line LIMIT $3`,
      [imp.subAccountId, imp.id, PROBLEMS],
    );
    return { ...base, problems: problems.map((p) => ({ row: p.line, kind: p.kind, reason: p.reason })), origin: 'file' as const };
  }
  const count = (kind: SourceKind): KindCount => ({ ...NONE, ...api.counts[kind] });
  return {
    ...base,
    source: d.source ?? SOURCE_TITLES[api.sourceName],
    problems: api.problems.slice(0, PROBLEMS).map((p, i) => ({ row: i + 1, kind: p.kind, reason: p.reason, sourceId: p.sourceId, name: p.name })),
    origin: 'api' as const,
    connectionId: api.connectionId,
    sourceName: api.sourceName,
    business: api.business,
    phase: d.status === 'running' ? (api.kinds[api.phase] ?? null) : null,
    records: { company: count('company'), contact: count('contact'), opportunity: count('opportunity'), appointment: count('appointment'), note: count('note'), task: count('task') },
    notes: api.notes,
    waiting: api.waiting,
  };
}
