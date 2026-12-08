// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  bumpVersions,
  canSee,
  findRecords,
  hiddenKeys,
  invalid,
  isAdmin,
  json,
  loadFields,
  lockRecords,
  mayDo,
  notFound,
  one,
  placeCurrencySet,
  rows,
  saveStates,
  stateOf,
  tagOut,
  tagsByIds,
  valuesByKey,
  type FieldDef,
  type KindHooks,
  type OwnerChange,
  type OwnerFollowOn,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type SharedState,
  rowSnapshot,
  kindSpec,
} from '@mados/record-core';
import type { RecordVisibility, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { Opportunity as OpportunityShape, Pipeline as PipelineShape } from './schemas.ts';
import { databaseNow } from '@mados/db';

export const KIND = 'opportunity';
export const PIPELINE_KIND = 'pipeline';
export const MODULE = 'opportunities';

export interface StageRow {
  id: string;
  name: string;
  color: string | null;
  probability: number | null;
  inReports: boolean;
}

export interface PipelineState {
  name: string;
  position: number;
  stages: StageRow[];
  visibleTo: string[] | null;
  addPanel: string[] | null;
  ownProbability: boolean;
  deletedAt: string | null;
}

export interface PipelineRow extends PipelineState {
  id: string;
  version: number;
}

interface PipelineDbRow {
  id: string;
  name: string;
  position: number;
  stages: (Omit<StageRow, 'inReports'> & { inReports?: boolean })[];
  visible_to: string[] | null;
  add_panel: string[] | null;
  own_probability: boolean;
  deleted_at: Date | null;
  version: string;
}

const PIPELINE_COLUMNS = 'id, name, position, stages, visible_to, add_panel, own_probability, deleted_at, version';

function toPipeline(row: PipelineDbRow): PipelineRow {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    stages: row.stages.map(stageRow),
    visibleTo: row.visible_to,
    addPanel: row.add_panel,
    ownProbability: row.own_probability,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    version: Number(row.version),
  };
}

export function stageRow(s: Omit<StageRow, 'inReports'> & { inReports?: boolean }): StageRow {
  return { id: s.id, name: s.name, color: s.color ?? null, probability: s.probability ?? null, inReports: s.inReports !== false };
}

export function pipelineState(p: PipelineRow): PipelineState {
  return {
    name: p.name,
    position: p.position,
    stages: p.stages.map((s) => ({ ...s })),
    visibleTo: p.visibleTo ? [...p.visibleTo] : null,
    addPanel: p.addPanel ? [...p.addPanel] : null,
    ownProbability: p.ownProbability,
    deletedAt: p.deletedAt,
  };
}

export async function loadPipelines(db: ClientBase, place: Place, ids: readonly string[] | null, lock = false): Promise<PipelineRow[]> {
  const found = await rows<PipelineDbRow>(
    db,
    `SELECT ${PIPELINE_COLUMNS} FROM pipelines WHERE sub_account_id = $1 AND account_id = $2 ${ids === null ? '' : 'AND id = ANY ($3::uuid[])'}
     ORDER BY position, created_at, id ${lock ? 'FOR UPDATE' : ''}`,
    ids === null ? [place.subAccountId, place.accountId] : [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  return found.map(toPipeline);
}

export async function holdPipelines(db: ClientBase, place: Place, ids: readonly (string | null | undefined)[]): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
  if (wanted.length === 0) return;
  await db.query('SELECT id FROM pipelines WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id FOR SHARE', [place.subAccountId, place.accountId, wanted]);
}

export async function loadPipeline(db: ClientBase, place: Place, id: string, lock = false): Promise<PipelineRow | null> {
  return (await loadPipelines(db, place, [id], lock))[0] ?? null;
}

export async function insertPipeline(db: ClientBase, place: Place, id: string, state: PipelineState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO pipelines (sub_account_id, account_id, id, name, position, stages, visible_to, add_panel, deleted_at, own_probability)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING version`,
    [place.subAccountId, place.accountId, id, state.name, state.position, JSON.stringify(state.stages), state.visibleTo, state.addPanel, state.deletedAt, state.ownProbability],
  );
  return Number(row?.version ?? 1);
}

export async function writePipeline(db: ClientBase, place: Place, id: string, state: PipelineState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE pipelines SET name = $4, position = $5, stages = $6, visible_to = $7, add_panel = $8, deleted_at = $9, own_probability = $10, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [place.subAccountId, place.accountId, id, state.name, state.position, JSON.stringify(state.stages), state.visibleTo, state.addPanel, state.deletedAt, state.ownProbability],
  );
  if (!row) throw new Error(`the pipeline ${id} is gone`);
  return Number(row.version);
}

export function logPipeline(context: ToolContext, id: string, before: { state: PipelineState; version: number } | null, after: { state: PipelineState; version: number }): void {
  context.activity.change({
    recordKind: PIPELINE_KIND,
    recordId: id,
    before: before === null ? null : json(before.state),
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function pipelineOut(p: PipelineRow): z.input<typeof PipelineShape> {
  return {
    id: p.id,
    version: p.version,
    name: p.name,
    position: p.position,
    stages: p.stages.map((s, i) => ({ id: s.id, name: s.name, color: s.color, probability: s.probability, inReports: s.inReports, position: i })),
    visibleTo: p.visibleTo,
    ownProbability: p.ownProbability,
    deletedAt: p.deletedAt,
  };
}

export function seesPipeline(p: PipelineRow, viewerId: string | null, admin: boolean): boolean {
  return admin || p.visibleTo === null || (viewerId !== null && p.visibleTo.includes(viewerId));
}

export async function adminHere(context: ToolContext, place: Place): Promise<boolean> {
  return isAdmin(context, place, MODULE);
}

export async function visiblePipeline(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<PipelineRow> {
  const p = await loadPipeline(context.db as ClientBase, place, id, options.lock);
  if (!p || (p.deletedAt !== null) !== (options.trash === true) || !seesPipeline(p, context.visibility.viewerId, await adminHere(context, place))) throw notFound();
  return p;
}

export async function pipelinesSeen(context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> {
  if (!(await mayDo(context, place, MODULE, 'view'))) return new Set();
  if (await adminHere(context, place)) return new Set(ids);
  const found = await loadPipelines(context.db as ClientBase, place, ids);
  return new Set(found.filter((p) => seesPipeline(p, context.visibility.viewerId, false)).map((p) => p.id));
}

export async function stageAnywhere(db: ClientBase, place: Place, stageId: string): Promise<StageRow | null> {
  const row = await one<{ stage: StageRow }>(
    db,
    `SELECT s AS stage FROM pipelines p, jsonb_array_elements(p.stages) s WHERE p.sub_account_id = $1 AND p.account_id = $2 AND s->>'id' = $3 LIMIT 1`,
    [place.subAccountId, place.accountId, stageId],
  );
  return row ? stageRow(row.stage) : null;
}

export const pipelineUndoTarget: RecordUndoTarget = {
  right: { module: MODULE, action: 'manage-settings' },
  async afterUndo(context, place, items) {
    const db = context.db as ClientBase;
    for (const p of await loadPipelines(db, place, items.map((i) => i.recordId))) {
      const stranded = await rows<{ stage_id: string; n: string }>(
        db,
        `SELECT o.stage_id, count(*) AS n FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id
         WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.pipeline_id = $3
           AND (CASE WHEN $4 THEN r.deleted_at IS NULL ELSE NOT (o.stage_id = ANY ($5::uuid[])) END)
         GROUP BY o.stage_id`,
        [place.subAccountId, place.accountId, p.id, p.deletedAt !== null, p.stages.map((s) => s.id)],
      );
      const n = stranded.reduce((sum, s) => sum + Number(s.n), 0);
      if (n === 0) continue;
      if (p.deletedAt !== null) throw invalid('entryId', `"${p.name}" holds ${n} Opportunit${n === 1 ? 'y' : 'ies'} added since, so it cannot go back to the trash. Move or delete ${n === 1 ? 'it' : 'them'} first.`);
      const was = items.find((i) => i.recordId === p.id)?.was as Partial<PipelineState> | null;
      const names = stranded.map((s) => `"${was?.stages?.find((x) => x.id === s.stage_id)?.name ?? s.stage_id}"`);
      throw invalid('entryId', `"${p.name}" would lose the stage${names.length === 1 ? '' : 's'} ${names.join(', ')}, which ${n} Opportunit${n === 1 ? 'y is' : 'ies are'} in now. Move ${n === 1 ? 'it' : 'them'} out first.`);
    }
  },
  async lockVersion(db, place, recordId) {
    return (await loadPipeline(db, place, recordId, true))?.version ?? null;
  },
  async restore(db, place, recordId, state) {
    const current = await loadPipeline(db, place, recordId, true);
    if (!current) throw new Error(`the pipeline ${recordId} is gone`);
    if (state === null) return { version: await writePipeline(db, place, recordId, { ...pipelineState(current), deletedAt: current.deletedAt ?? (await databaseNow(db)).toISOString() }) };
    const s = state as PipelineState;
    const ownProbability = typeof s.ownProbability === 'boolean' ? s.ownProbability : current.ownProbability;
    return { version: await writePipeline(db, place, recordId, { name: s.name, position: s.position, stages: s.stages.map(stageRow), visibleTo: s.visibleTo, addPanel: s.addPanel ?? null, ownProbability, deletedAt: s.deletedAt }) };
  },
  async describe(db, place, recordId) {
    const p = await loadPipeline(db, place, recordId);
    return p ? `it is now "${p.name}" with the stages ${p.stages.map((s) => s.name).join(', ')}` : 'it is gone';
  },
};

export interface Typed {
  name: string;
  pipelineId: string;
  stageId: string;
  stageEnteredAt: string;
  stageHistory: { stageId: string; enteredAt: string }[];
  status: 'open' | 'won' | 'lost' | 'abandoned';
  lostReason: string | null;
  amountMicros: number;
  currency: string;
  contactId: string | null;
  companyId: string | null;
  expectedCloseDate: string | null;
  closedOn: string | null;
  source: string | null;
  probability: number | null;
  closeDateSlips: number;
  closeDateSlipDays: number;
  closeDateLast: string | null;
}

export type NewTyped = Omit<Typed, 'closeDateSlips' | 'closeDateSlipDays' | 'closeDateLast'>;

export interface OpportunityRow extends Typed {
  id: string;
  statusChangedAt: string;
  updatedAt: string;
  forecastProbability: number | null;
  daysSinceStageChange: number;
  daysSinceStatusChange: number;
  daysSinceUpdate: number;
}

interface DbRow {
  id: string;
  name: string;
  pipeline_id: string;
  stage_id: string;
  stage_entered_at: Date;
  stage_history: { stageId: string; enteredAt: string }[];
  status: Typed['status'];
  lost_reason: string | null;
  amount_micros: string;
  currency: string;
  contact_id: string | null;
  company_id: string | null;
  expected_close_date: string | null;
  closed_on: string | null;
  source: string | null;
  probability: number | null;
  close_date_slips: number;
  close_date_slip_days: number;
  close_date_last: string | null;
  status_changed_at: Date;
  updated_at: Date;
  forecast_probability: number | null;
  days_since_stage_change: number;
  days_since_status_change: number;
  days_since_update: number;
}

const COMPUTED = [
  ['forecastProbability', 'forecast_probability'],
  ['daysSinceStageChange', 'days_since_stage_change'],
  ['daysSinceStatusChange', 'days_since_status_change'],
  ['daysSinceUpdate', 'days_since_update'],
] as const;

function computedColumns(): string {
  const columns = kindSpec(KIND).columns ?? {};
  return COMPUTED.map(([field, name]) => {
    const expression = columns[field];
    if (expression === undefined) throw new Error(`record-core computes no ${field} for Opportunities`);
    return `, ${expression} AS ${name}`;
  }).join('');
}

const COLUMNS = `id, name, pipeline_id, stage_id, stage_entered_at, stage_history, status, lost_reason, amount_micros, currency, contact_id, company_id,
  to_char(expected_close_date, 'YYYY-MM-DD') AS expected_close_date, to_char(closed_on, 'YYYY-MM-DD') AS closed_on, source, probability,
  close_date_slips, close_date_slip_days, to_char(close_date_last, 'YYYY-MM-DD') AS close_date_last, status_changed_at, updated_at`;

function toRow(row: DbRow): OpportunityRow {
  return {
    id: row.id,
    name: row.name,
    pipelineId: row.pipeline_id,
    stageId: row.stage_id,
    stageEnteredAt: row.stage_entered_at.toISOString(),
    stageHistory: row.stage_history,
    status: row.status,
    lostReason: row.lost_reason,
    amountMicros: Number(row.amount_micros),
    currency: row.currency,
    contactId: row.contact_id,
    companyId: row.company_id,
    expectedCloseDate: row.expected_close_date,
    closedOn: row.closed_on,
    source: row.source,
    probability: row.probability,
    closeDateSlips: row.close_date_slips,
    closeDateSlipDays: row.close_date_slip_days,
    closeDateLast: row.close_date_last,
    statusChangedAt: row.status_changed_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    forecastProbability: row.forecast_probability,
    daysSinceStageChange: row.days_since_stage_change,
    daysSinceStatusChange: row.days_since_status_change,
    daysSinceUpdate: row.days_since_update,
  };
}

function lastOf(row: Typed): string | null {
  const kept: { closeDateLast?: string | null } = row;
  return kept.closeDateLast === undefined ? row.expectedCloseDate : kept.closeDateLast;
}

export function typedOf(row: Typed): Typed {
  return {
    name: row.name,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    stageEnteredAt: row.stageEnteredAt,
    stageHistory: row.stageHistory.map((h) => ({ ...h })),
    status: row.status,
    lostReason: row.lostReason,
    amountMicros: row.amountMicros,
    currency: row.currency,
    contactId: row.contactId,
    companyId: row.companyId,
    expectedCloseDate: row.expectedCloseDate,
    closedOn: row.closedOn,
    source: row.source ?? null,
    probability: row.probability ?? null,
    closeDateSlips: typeof row.closeDateSlips === 'number' ? row.closeDateSlips : 0,
    closeDateSlipDays: typeof row.closeDateSlipDays === 'number' ? row.closeDateSlipDays : 0,
    closeDateLast: lastOf(row),
  };
}

export function withSlips(before: Typed, next: Typed): Typed {
  const kept = { closeDateSlips: before.closeDateSlips, closeDateSlipDays: before.closeDateSlipDays, closeDateLast: before.closeDateLast };
  if (next.expectedCloseDate === before.expectedCloseDate) return { ...next, ...kept };
  const last = before.closeDateLast;
  const date = next.expectedCloseDate;
  const days = date !== null && last !== null && date > last ? daysBetween(last, date) : 0;
  return { ...next, closeDateSlips: before.closeDateSlips + (days > 0 ? 1 : 0), closeDateSlipDays: before.closeDateSlipDays + days, closeDateLast: date ?? last };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export async function loadRows(db: ClientBase, place: Place, ids: readonly string[], lock = false): Promise<Map<string, OpportunityRow>> {
  const out = new Map<string, OpportunityRow>();
  if (ids.length === 0) return out;
  const found = await rows<DbRow>(
    db,
    `SELECT ${COLUMNS}${computedColumns()} FROM opportunities tt WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY id ${lock ? 'FOR UPDATE OF tt' : ''}`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const row of found) out.set(row.id, toRow(row));
  return out;
}

function params(place: Place, id: string, t: Typed): unknown[] {
  return [
    place.subAccountId,
    place.accountId,
    id,
    t.name,
    t.pipelineId,
    t.stageId,
    t.stageEnteredAt,
    JSON.stringify(t.stageHistory),
    t.status,
    t.lostReason,
    t.amountMicros,
    t.currency,
    t.contactId,
    t.companyId,
    t.expectedCloseDate,
    t.closedOn,
    t.source ?? null,
    t.probability ?? null,
    t.closeDateSlips,
    t.closeDateLast,
    t.closeDateSlipDays,
  ];
}

export async function insertOpportunity(db: ClientBase, place: Place, id: string, t: Typed): Promise<void> {
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${KIND}', $3)`, [place.subAccountId, place.accountId, id]);
  await db.query(
    `INSERT INTO opportunities (sub_account_id, account_id, id, name, pipeline_id, stage_id, stage_entered_at, stage_history, status, lost_reason,
       amount_micros, currency, contact_id, company_id, expected_close_date, closed_on, source, probability, close_date_slips, close_date_last, close_date_slip_days, status_changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $7)`,
    params(place, id, t),
  );
  await db.query(`INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, '${KIND}')`, [place.subAccountId, place.accountId, id]);
}

export async function writeTyped(db: ClientBase, place: Place, id: string, t: Typed, at: string | null = null): Promise<void> {
  await db.query(
    `UPDATE opportunities SET name = $4, pipeline_id = $5, stage_id = $6, stage_entered_at = $7, stage_history = $8, status = $9, lost_reason = $10,
       amount_micros = $11, currency = $12, contact_id = $13, company_id = $14, expected_close_date = $15, closed_on = $16, source = $17, probability = $18,
       close_date_slips = $19, close_date_last = $20, close_date_slip_days = $21,
       status_changed_at = CASE WHEN status IS DISTINCT FROM $9 THEN coalesce($22::timestamptz, now()) ELSE status_changed_at END
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [...params(place, id, t), at],
  );
}

export interface OpportunityState {
  typed: Typed;
  shared: SharedState;
  version: number;
}

export function opportunitySnapshot(state: Omit<OpportunityState, 'version'>): JsonObject {
  return rowSnapshot('public.opportunities', json({ ...state.typed, ...stateOf(state.shared) }));
}

export function logOpportunity(context: ToolContext, id: string, before: OpportunityState | null, after: OpportunityState): void {
  context.activity.change({
    recordKind: KIND,
    recordId: id,
    before: before === null ? null : opportunitySnapshot(before),
    after: opportunitySnapshot(after),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function emptyState(): SharedState {
  return { ownerId: null, followerIds: [], tagIds: [], fields: {}, deletedAt: null };
}

export type OpportunityOut = z.input<typeof OpportunityShape>;

const HIDEABLE = ['value', 'source', 'expectedCloseDate', 'closedOn', 'statusChangedAt', 'lostReason', 'closeDateSlips', 'closeDateSlipDays', 'daysSinceStatusChange'] as const;

export function opportunityOut(record: RecordInfo, row: OpportunityRow, defs: readonly FieldDef[], hidden: ReadonlySet<string>, tags: Map<string, ReturnType<typeof tagOut>>, columns: readonly string[] = []): OpportunityOut {
  const fields = valuesByKey(defs, record.fields, hidden);
  const standard: Record<string, unknown> = {
    ...typedOf(row),
    statusChangedAt: row.statusChangedAt,
    updatedAt: row.updatedAt,
    forecastProbability: row.forecastProbability,
    daysSinceStageChange: row.daysSinceStageChange,
    daysSinceStatusChange: row.daysSinceStatusChange,
    daysSinceUpdate: row.daysSinceUpdate,
    value: row.amountMicros,
    ownerId: record.ownerId,
    followerIds: record.followerIds,
    createdAt: record.createdAt,
  };
  for (const column of columns) if (column in standard && !(column in fields)) fields[column] = standard[column] ?? null;
  const out: OpportunityOut = {
    id: record.id,
    version: record.version,
    name: row.name,
    pipelineId: row.pipelineId,
    stageId: row.stageId,
    stageEnteredAt: row.stageEnteredAt,
    stageHistory: row.stageHistory,
    status: row.status,
    statusChangedAt: row.statusChangedAt,
    lostReason: row.lostReason,
    value: { amountMicros: row.amountMicros, currency: row.currency },
    ownerId: record.ownerId,
    followerIds: record.followerIds,
    contactId: row.contactId,
    companyId: row.companyId,
    expectedCloseDate: row.expectedCloseDate,
    closedOn: row.closedOn,
    source: row.source,
    probability: row.probability,
    forecastProbability: row.forecastProbability,
    closeDateSlips: row.closeDateSlips,
    closeDateSlipDays: row.closeDateSlipDays,
    daysSinceStageChange: row.daysSinceStageChange,
    daysSinceStatusChange: row.daysSinceStatusChange,
    daysSinceUpdate: row.daysSinceUpdate,
    tags: record.tagIds.flatMap((id) => {
      const tag = tags.get(id);
      return tag ? [tag] : [];
    }),
    fields,
    createdAt: record.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: record.deletedAt,
  };
  for (const key of HIDEABLE) if (hidden.has(key)) delete out[key];
  return out;
}

export async function readOpportunities(db: ClientBase, place: Place, ids: readonly string[], visibility: RecordVisibility, columns: readonly string[] = []): Promise<OpportunityOut[]> {
  if (ids.length === 0) return [];
  const records = await findRecords(db, place, ids);
  const typed = await loadRows(db, place, ids);
  const defs = await loadFields(db, place, KIND);
  const hidden = hiddenKeys(defs, visibility);
  const tagIds = [...new Set([...records.values()].flatMap((r) => r.tagIds))];
  const tags = new Map((await tagsByIds(db, place, tagIds)).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
  return ids.flatMap((id) => {
    const record = records.get(id);
    const row = typed.get(id);
    return record && row && record.kind === KIND ? [opportunityOut(record, row, defs, hidden, tags, columns)] : [];
  });
}

export async function readOpportunity(db: ClientBase, place: Place, id: string, visibility: RecordVisibility): Promise<OpportunityOut> {
  const [out] = await readOpportunities(db, place, [id], visibility);
  if (!out) throw new Error(`the Opportunity ${id} has no row`);
  return out;
}

export function moneyText(amountMicros: number, currency: string): string {
  return `${(amountMicros / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} ${currency}`;
}

export function describeTyped(t: Typed): string {
  return [`"${t.name}"`, `worth ${moneyText(t.amountMicros, t.currency)}`, `status ${t.status}`, t.expectedCloseDate ? `expected to close ${t.expectedCloseDate}` : null]
    .filter((p) => p !== null)
    .join(', ');
}

export async function visibleOpportunity(context: ToolContext, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<{ record: RecordInfo; row: OpportunityRow }> {
  const db = context.db as ClientBase;
  const record = (await findRecords(db, place, [id], options.lock ? { lock: true } : {})).get(id);
  if (!record || record.kind !== KIND || !canSee(context, record) || (record.deletedAt !== null && !options.trash)) throw notFound();
  const row = (await loadRows(db, place, [id], options.lock)).get(id);
  if (!row) throw notFound();
  const viewer = context.visibility.viewerId;
  if (record.ownerId === null || record.ownerId !== viewer) {
    const p = await loadPipeline(db, place, row.pipelineId);
    if (!p || !seesPipeline(p, viewer, await adminHere(context, place))) throw notFound();
  }
  return { record, row };
}

export function pipelineLimit(viewerId: string | null, place: Place): (param: (value: unknown) => string) => string {
  return (param) => {
    const viewer = param(viewerId);
    return `(r.id NOT IN (SELECT o.id FROM opportunities o JOIN pipelines p ON p.sub_account_id = o.sub_account_id AND p.account_id = o.account_id AND p.id = o.pipeline_id
                WHERE o.sub_account_id = ${param(place.subAccountId)}::uuid AND o.account_id = ${param(place.accountId)}::uuid
                  AND p.visible_to IS NOT NULL AND NOT coalesce(${viewer}::uuid = ANY (p.visible_to), false))
            OR EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id
                  AND s.owner_id = ${viewer}::uuid))`;
  };
}

export async function openFor(db: ClientBase, place: Place, contactId: string | readonly string[], pipelineId: string, except: string | null = null): Promise<{ id: string; name: string }[]> {
  return rows<{ id: string; name: string }>(
    db,
    `SELECT o.id, o.name FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id
     WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.contact_id = ANY ($3::uuid[]) AND o.pipeline_id = $4 AND o.status = 'open' AND r.deleted_at IS NULL
       AND ($5::uuid IS NULL OR o.id <> $5) ORDER BY r.created_at, o.id`,
    [place.subAccountId, place.accountId, typeof contactId === 'string' ? [contactId] : contactId, pipelineId, except],
  );
}

export async function namedFor(db: ClientBase, place: Place, contactId: string, pipelineId: string, name: string, status: string): Promise<{ id: string; status: string }[]> {
  return rows<{ id: string; status: string }>(
    db,
    `SELECT o.id, o.status FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id
     WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.contact_id = $3 AND o.pipeline_id = $4 AND lower(o.name) = lower($5) AND r.deleted_at IS NULL
     ORDER BY (o.status = $6) DESC, (o.status = 'open') DESC, r.created_at DESC, o.id`,
    [place.subAccountId, place.accountId, contactId, pipelineId, name, status],
  );
}

export async function lockContactsOpen(db: ClientBase, place: Place, contactIds: readonly (string | null)[]): Promise<void> {
  for (const id of [...new Set(contactIds.filter((c): c is string => c !== null))].sort()) {
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('opportunities.open:' || $1 || ':' || $2, 0))`, [place.subAccountId, id]);
  }
}

export async function openInTurn(db: ClientBase, place: Place, contactId: string, pipelineId: string): Promise<{ id: string; name: string }[]> {
  const likely = await openFor(db, place, contactId, pipelineId);
  await lockRecords(db, place, likely.map((o) => o.id));
  await lockContactsOpen(db, place, [contactId]);
  return openFor(db, place, contactId, pipelineId);
}

export const opportunityHooks: KindHooks = {
  async sees(context, place, records) {
    const shown = records.filter((r) => canSee(context, r));
    const viewer = context.visibility.viewerId;
    const out = new Set(shown.map((r) => r.id));
    const unowned = shown.filter((r) => r.ownerId === null || r.ownerId !== viewer);
    if (unowned.length === 0) return out;
    const db = context.db as ClientBase;
    const typed = await loadRows(db, place, unowned.map((r) => r.id));
    const pipelines = new Map((await loadPipelines(db, place, [...new Set([...typed.values()].map((t) => t.pipelineId))])).map((p) => [p.id, p]));
    if ([...pipelines.values()].every((p) => p.visibleTo === null)) return out;
    const admin = await adminHere(context, place);
    for (const r of unowned) {
      const p = pipelines.get(typed.get(r.id)?.pipelineId ?? '');
      if (!p || !seesPipeline(p, viewer, admin)) out.delete(r.id);
    }
    return out;
  },
  async query(context, place) {
    return (await adminHere(context, place)) ? {} : { where: pipelineLimit(context.visibility.viewerId, place) };
  },
  async followers(db, place, moved) {
    const holders = moved.filter((m) => m.kind === 'contact' || m.kind === 'company');
    const out: { id: string; deletedAt: string | null }[] = [];
    const trashed = holders.filter((m) => m.was === null && m.deletedAt !== null);
    if (trashed.length) {
      const at = new Map(trashed.map((m) => [m.id, m.deletedAt]));
      const theirs = await rows<{ id: string }>(
        db,
        'SELECT id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND (contact_id = ANY ($3::uuid[]) OR company_id = ANY ($3::uuid[])) ORDER BY id',
        [place.subAccountId, place.accountId, [...at.keys()]],
      );
      await lockRecords(db, place, theirs.map((o) => o.id));
      const taken = await rows<{ id: string; trashed_with: string }>(
        db,
        `UPDATE opportunities o SET trashed_with = CASE WHEN o.contact_id = ANY ($3::uuid[]) THEN o.contact_id ELSE o.company_id END
         FROM records r
         WHERE o.sub_account_id = $1 AND o.account_id = $2 AND (o.contact_id = ANY ($3::uuid[]) OR o.company_id = ANY ($3::uuid[]))
           AND r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id AND r.deleted_at IS NULL
         RETURNING o.id, o.trashed_with`,
        [place.subAccountId, place.accountId, [...at.keys()]],
      );
      for (const t of taken) out.push({ id: t.id, deletedAt: at.get(t.trashed_with) ?? null });
    }
    const back = holders.filter((m) => m.was !== null && m.deletedAt === null);
    if (back.length) {
      const waiting = await rows<{ id: string; pipeline_id: string }>(
        db,
        'SELECT id, pipeline_id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND trashed_with = ANY ($3::uuid[]) ORDER BY id',
        [place.subAccountId, place.accountId, back.map((m) => m.id)],
      );
      await holdPipelines(db, place, waiting.map((o) => o.pipeline_id));
      await lockRecords(db, place, waiting.map((o) => o.id));
      const restored = await rows<{ id: string; contact_id: string | null; pipeline_id: string; stage_id: string; status: string }>(
        db,
        `UPDATE opportunities SET trashed_with = NULL WHERE sub_account_id = $1 AND account_id = $2 AND trashed_with = ANY ($3::uuid[])
         RETURNING id, contact_id, pipeline_id, stage_id, status`,
        [place.subAccountId, place.accountId, back.map((m) => m.id)],
      );
      const pipelines = new Map((await loadPipelines(db, place, [...new Set(restored.map((r) => r.pipeline_id))])).map((p) => [p.id, p]));
      const { severalOpen } = await settingsOf(db, place);
      const opening = restored.filter((r) => r.status === 'open' && r.contact_id !== null);
      if (!severalOpen && opening.length) await lockContactsOpen(db, place, opening.map((r) => r.contact_id));
      const taken = new Set<string>();
      for (const r of restored) {
        const p = pipelines.get(r.pipeline_id);
        if (!p || p.deletedAt !== null || !p.stages.some((st) => st.id === r.stage_id)) continue;
        if (!severalOpen && r.status === 'open' && r.contact_id !== null) {
          const key = `${r.contact_id}:${r.pipeline_id}`;
          if (taken.has(key) || (await openFor(db, place, r.contact_id, r.pipeline_id, r.id)).length > 0) continue;
          taken.add(key);
        }
        out.push({ id: r.id, deletedAt: null });
      }
    }
    return out;
  },
  ownerChanged: ownerFollowOns,
  async ownerPartners(db, place, ids) {
    const s = ownersOf(await loadSettings(db, place));
    const inStep = !s.allowDifferentOwners;
    const out: string[] = [];
    if (inStep || s.ownerFollowsContact) {
      const found = await rows<{ contact_id: string }>(
        db,
        'SELECT contact_id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND contact_id IS NOT NULL',
        [place.subAccountId, place.accountId, [...ids]],
      );
      for (const r of found) out.push(r.contact_id);
    }
    if (inStep || s.contactOwnerFollows) {
      const found = await rows<{ id: string }>(db, 'SELECT id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = ANY ($3::uuid[])', [
        place.subAccountId,
        place.accountId,
        [...ids],
      ]);
      for (const r of found) out.push(r.id);
    }
    return out;
  },
  async followOnsOf(db, place, ids) {
    const found = await rows<{ contact_id: string }>(
      db,
      'SELECT DISTINCT contact_id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND contact_id IS NOT NULL',
      [place.subAccountId, place.accountId, [...ids]],
    );
    return new Set(found.map((r) => r.contact_id));
  },
};

async function ownerFollowOns(db: ClientBase, place: Place, changes: readonly OwnerChange[]): Promise<OwnerFollowOn[]> {
  const opportunities = changes.filter((c) => c.kind === KIND).sort((a, b) => (a.id < b.id ? -1 : 1));
  const contacts = changes.filter((c) => c.kind === 'contact');
  if (opportunities.length === 0 && contacts.length === 0) return [];
  const s = ownersOf(await loadSettings(db, place));
  const inStep = !s.allowDifferentOwners;
  if (!inStep && !s.ownerFollowsContact && !s.contactOwnerFollows) return [];
  const asked = new Set(changes.map((c) => c.id));
  const out: OwnerFollowOn[] = [];
  if (opportunities.length && (inStep || s.ownerFollowsContact)) {
    const found = await rows<{ id: string; contact_id: string }>(
      db,
      `SELECT o.id, o.contact_id FROM opportunities o
       JOIN records c ON c.sub_account_id = o.sub_account_id AND c.account_id = o.account_id AND c.id = o.contact_id AND c.deleted_at IS NULL
       WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.id = ANY ($3::uuid[])`,
      [place.subAccountId, place.accountId, opportunities.map((c) => c.id)],
    );
    const contactOf = new Map(found.map((r) => [r.id, r.contact_id]));
    for (const change of opportunities) {
      const contactId = contactOf.get(change.id);
      if (contactId === undefined || asked.has(contactId)) continue;
      out.push({ id: contactId, ...(inStep ? { ownerId: change.ownerId } : {}), ...(s.ownerFollowsContact && change.ownerId !== null ? { addFollowers: [change.ownerId] } : {}) });
    }
  }
  if (contacts.length && (inStep || s.contactOwnerFollows)) {
    const ownerOf = new Map(contacts.map((c) => [c.id, c.ownerId]));
    const found = await rows<{ id: string; contact_id: string; status: string }>(
      db,
      `SELECT o.id, o.contact_id, o.status FROM opportunities o
       JOIN records r ON r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id AND r.deleted_at IS NULL
       WHERE o.sub_account_id = $1 AND o.account_id = $2 AND o.contact_id = ANY ($3::uuid[])
       ORDER BY o.id`,
      [place.subAccountId, place.accountId, [...ownerOf.keys()]],
    );
    for (const o of found) {
      const ownerId = ownerOf.get(o.contact_id);
      if (ownerId === undefined || asked.has(o.id)) continue;
      out.push({ id: o.id, ...(inStep && o.status === 'open' ? { ownerId } : {}), ...(s.contactOwnerFollows && ownerId !== null ? { addFollowers: [ownerId] } : {}) });
    }
  }
  return out;
}

async function putShared(db: ClientBase, place: Place, record: RecordInfo, next: SharedState): Promise<number> {
  const defs = await loadFields(db, place, KIND);
  const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs), { follow: false });
  return lines[0]?.versionAfter ?? (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
}

type Snapshot = Typed & Partial<SharedState>;

function isSnapshot(value: unknown): value is Snapshot {
  return typeof value === 'object' && value !== null && typeof (value as { pipelineId?: unknown }).pipelineId === 'string' && typeof (value as { stageId?: unknown }).stageId === 'string';
}

export const opportunityUndoTarget: RecordUndoTarget = {
  right: { module: MODULE, action: 'edit' },
  async lockVersion(db, place, recordId) {
    return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
  },
  async restore(db, place, recordId, state) {
    const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
    if (!record) throw new Error(`the Opportunity ${recordId} is gone`);
    if (state === null) return { version: await putShared(db, place, record, { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }) };
    if (!isSnapshot(state)) throw new Error(`an opportunity line of ${recordId} holds no Opportunity`);
    const { ownerId, followerIds, tagIds, fields, deletedAt, ...typed } = state;
    const kept: { closeDateSlipDays?: number } = typed;
    const days = typeof kept.closeDateSlipDays === 'number' ? kept.closeDateSlipDays : ((await loadRows(db, place, [recordId])).get(recordId)?.closeDateSlipDays ?? 0);
    await writeTyped(db, place, recordId, { ...typedOf(typed), closeDateSlipDays: days });
    const shared: SharedState = {
      ownerId: ownerId === undefined ? record.ownerId : ownerId,
      followerIds: followerIds ?? record.followerIds,
      tagIds: tagIds ?? record.tagIds,
      fields: fields ?? record.fields,
      deletedAt: deletedAt === undefined ? null : deletedAt,
    };
    return { version: await putShared(db, place, record, shared) };
  },
  async describe(db, place, recordId) {
    const row = (await loadRows(db, place, [recordId])).get(recordId);
    return row ? `it is now ${describeTyped(row)}` : 'it is gone';
  },
};

export const SETTINGS_KIND = 'opportunity-settings';

export interface RiskThresholds {
  slipsHigh: number;
  daysHigh: number;
  slipsMedium: number;
  daysMedium: number;
}

export const DEFAULT_RISK: RiskThresholds = { slipsHigh: 2, daysHigh: 14, slipsMedium: 1, daysMedium: 7 };

export function riskOf(value: unknown): RiskThresholds {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const pick = (key: keyof RiskThresholds) => {
    const n = v[key];
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_RISK[key];
  };
  return { slipsHigh: pick('slipsHigh'), daysHigh: pick('daysHigh'), slipsMedium: pick('slipsMedium'), daysMedium: pick('daysMedium') };
}

export interface OwnerSettings {
  allowDifferentOwners: boolean;
  ownerFollowsContact: boolean;
  contactOwnerFollows: boolean;
}

export const DEFAULT_OWNERS: OwnerSettings = { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false };

export function ownersOf(value: unknown): OwnerSettings {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const pick = (key: keyof OwnerSettings) => (typeof v[key] === 'boolean' ? v[key] : DEFAULT_OWNERS[key]);
  return { allowDifferentOwners: pick('allowDifferentOwners'), ownerFollowsContact: pick('ownerFollowsContact'), contactOwnerFollows: pick('contactOwnerFollows') };
}

export interface Settings extends OwnerSettings {
  id: string;
  severalOpen: boolean;
  lostReasons: string[];
  currency: string;
  atRisk: RiskThresholds;
  version: number;
}

export async function loadSettings(db: ClientBase, place: Place, lock = false): Promise<Settings | null> {
  const row = await one<{
    id: string;
    several_open: boolean;
    lost_reasons: string[];
    currency: string;
    at_risk: unknown;
    allow_different_owners: boolean;
    owner_follows_contact: boolean;
    contact_owner_follows: boolean;
    version: string;
  }>(
    db,
    `SELECT id, several_open, lost_reasons, currency, at_risk, allow_different_owners, owner_follows_contact, contact_owner_follows, version
     FROM opportunity_settings WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId],
  );
  return row
    ? {
        id: row.id,
        severalOpen: row.several_open,
        lostReasons: row.lost_reasons,
        currency: row.currency,
        atRisk: riskOf(row.at_risk),
        allowDifferentOwners: row.allow_different_owners,
        ownerFollowsContact: row.owner_follows_contact,
        contactOwnerFollows: row.contact_owner_follows,
        version: Number(row.version),
      }
    : null;
}

export const DEFAULT_SETTINGS = { severalOpen: false, lostReasons: ['Price', 'Timing'], currency: 'USD', atRisk: DEFAULT_RISK, ...DEFAULT_OWNERS } as const;

export async function settingsOf(db: ClientBase, place: Place): Promise<Omit<Settings, 'id' | 'version'>> {
  const s = await loadSettings(db, place);
  const currency = (await placeCurrencySet(db, place)) ?? s?.currency ?? DEFAULT_SETTINGS.currency;
  return s
    ? { severalOpen: s.severalOpen, lostReasons: s.lostReasons, currency, atRisk: s.atRisk, ...ownersOf(s) }
    : { severalOpen: DEFAULT_SETTINGS.severalOpen, lostReasons: [...DEFAULT_SETTINGS.lostReasons], currency, atRisk: { ...DEFAULT_RISK }, ...DEFAULT_OWNERS };
}

export const settingsUndoTarget: RecordUndoTarget = {
  right: { module: MODULE, action: 'manage-settings' },
  async lockVersion(db, place) {
    return (await loadSettings(db, place, true))?.version ?? null;
  },
  async restore(db, place, _recordId, state) {
    const s = (state ?? DEFAULT_SETTINGS) as { severalOpen: boolean; lostReasons: string[]; currency: string; atRisk?: unknown };
    const owners = ownersOf(s);
    const row = await one<{ version: string }>(
      db,
      `UPDATE opportunity_settings SET several_open = $3, lost_reasons = $4, currency = $5, at_risk = $6,
         allow_different_owners = $7, owner_follows_contact = $8, contact_owner_follows = $9, version = version + 1
       WHERE sub_account_id = $1 AND account_id = $2 RETURNING version`,
      [place.subAccountId, place.accountId, s.severalOpen, s.lostReasons, s.currency, JSON.stringify(riskOf(s.atRisk)), owners.allowDifferentOwners, owners.ownerFollowsContact, owners.contactOwnerFollows],
    );
    return { version: Number(row?.version ?? 0) };
  },
};

export const CARDS_KIND = 'opportunity-cards';

export const cardsUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, recordId) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM opportunity_cards WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      recordId,
    ]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, recordId, state) {
    const fields = (state as { fields?: string[] } | null)?.fields ?? [];
    const row = await one<{ version: string }>(
      db,
      'UPDATE opportunity_cards SET fields = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      [place.subAccountId, place.accountId, recordId, fields],
    );
    return { version: Number(row?.version ?? 0) };
  },
};
