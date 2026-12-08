// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { databaseNow } from '@mados/db';
import { definedMatches, json, one, rows, type DefinedField, type Filter, type FilterEnv, type Place, type RecordUndoTarget } from '@mados/record-core';
import type { RecordVisibility, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { MODULE } from './store.ts';

export const SMART_TAG_KIND = 'opportunity-smart-tag';
export const SMART_TAG_FIELD = 'smartTag';
export const SMART_TAG_COLUMN = 'smartTags';
export const SMART_TAG_COLOURS = ['blue', 'green', 'orange', 'teal', 'pink', 'sand'] as const;

export interface SmartTagState {
  name: string;
  description: string;
  color: string;
  pipelineId: string | null;
  filter: Filter;
  deletedAt: string | null;
}

export interface SmartTagRow extends SmartTagState {
  id: string;
  version: number;
}

interface DbRow {
  id: string;
  name: string;
  description: string;
  color: string;
  pipeline_id: string | null;
  filter: Filter;
  deleted_at: Date | null;
  version: string;
}

const COLUMNS = 'id, name, description, color, pipeline_id, filter, deleted_at, version';

function toRow(row: DbRow): SmartTagRow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    color: row.color,
    pipelineId: row.pipeline_id,
    filter: row.filter,
    deletedAt: row.deleted_at?.toISOString() ?? null,
    version: Number(row.version),
  };
}

export function smartTagState(tag: SmartTagRow): SmartTagState {
  return { name: tag.name, description: tag.description, color: tag.color, pipelineId: tag.pipelineId, filter: tag.filter, deletedAt: tag.deletedAt };
}

export async function loadSmartTags(db: ClientBase, place: Place): Promise<SmartTagRow[]> {
  const found = await rows<DbRow>(db, `SELECT ${COLUMNS} FROM opportunity_smart_tags WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id`, [
    place.subAccountId,
    place.accountId,
  ]);
  return found.map(toRow);
}

export async function loadSmartTag(db: ClientBase, place: Place, id: string, lock = false): Promise<SmartTagRow | null> {
  const row = await one<DbRow>(db, `SELECT ${COLUMNS} FROM opportunity_smart_tags WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toRow(row) : null;
}

export async function insertSmartTag(db: ClientBase, place: Place, id: string, state: SmartTagState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO opportunity_smart_tags (sub_account_id, account_id, id, name, description, color, pipeline_id, filter, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING version`,
    [place.subAccountId, place.accountId, id, state.name, state.description, state.color, state.pipelineId, JSON.stringify(state.filter), state.deletedAt],
  );
  return Number(row?.version ?? 1);
}

export async function writeSmartTag(db: ClientBase, place: Place, id: string, state: SmartTagState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE opportunity_smart_tags SET name = $4, description = $5, color = $6, pipeline_id = $7, filter = $8, deleted_at = $9, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [place.subAccountId, place.accountId, id, state.name, state.description, state.color, state.pipelineId, JSON.stringify(state.filter), state.deletedAt],
  );
  if (!row) throw new Error(`the smart tag ${id} is gone`);
  return Number(row.version);
}

export function logSmartTag(context: ToolContext, id: string, before: { state: SmartTagState; version: number } | null, after: { state: SmartTagState; version: number }): void {
  context.activity.change({
    recordKind: SMART_TAG_KIND,
    recordId: id,
    before: before === null ? null : json(before.state),
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function ruleOf(tag: Pick<SmartTagState, 'pipelineId' | 'filter'>): Filter {
  return tag.pipelineId === null ? tag.filter : { all: [{ field: 'pipelineId', op: 'is', value: tag.pipelineId }, tag.filter] };
}

export async function definedSmartTags(db: ClientBase, place: Place): Promise<DefinedField[]> {
  const tags = await loadSmartTags(db, place);
  const gone = await rows<{ id: string }>(db, `SELECT id FROM opportunity_smart_tags WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NOT NULL`, [place.subAccountId, place.accountId]);
  return [
    {
      field: SMART_TAG_FIELD,
      column: SMART_TAG_COLUMN,
      noun: 'smart tag',
      next: 'List the smart tags and their ids with opportunities_smart-tags_list.',
      rules: new Map(tags.map((tag) => [tag.id, ruleOf(tag)])),
      gone: new Set(gone.map((tag) => tag.id)),
    },
  ];
}

export interface SmartTagChip {
  id: string;
  name: string;
  color: string;
}

export async function smartTagsOf(
  db: ClientBase,
  place: Place,
  env: FilterEnv,
  visibility: RecordVisibility,
  opportunities: readonly { id: string }[],
  trash: boolean,
): Promise<Map<string, SmartTagChip[]>> {
  const out = new Map<string, SmartTagChip[]>(opportunities.map((o) => [o.id, []]));
  const readable = env.defined?.find((d) => d.field === SMART_TAG_FIELD)?.usable;
  if (opportunities.length === 0 || readable === undefined || readable.size === 0) return out;
  const matched = await definedMatches(db, env, visibility, SMART_TAG_FIELD, opportunities.map((o) => o.id), { trash });
  for (const tag of await loadSmartTags(db, place)) {
    for (const o of opportunities) if (matched.get(o.id)?.includes(tag.id)) out.get(o.id)?.push({ id: tag.id, name: tag.name, color: tag.color });
  }
  return out;
}

function isState(value: unknown): value is SmartTagState {
  const v = value as Partial<SmartTagState> | null;
  return typeof v === 'object' && v !== null && typeof v.name === 'string' && typeof v.color === 'string' && typeof v.filter === 'object' && v.filter !== null;
}

export const smartTagUndoTarget: RecordUndoTarget = {
  right: { module: MODULE, action: 'manage-settings' },
  async lockVersion(db, place, recordId) {
    return (await loadSmartTag(db, place, recordId, true))?.version ?? null;
  },
  async restore(db, place, recordId, state) {
    const current = await loadSmartTag(db, place, recordId, true);
    if (!current) throw new Error(`the smart tag ${recordId} is gone`);
    if (state === null) return { version: await writeSmartTag(db, place, recordId, { ...smartTagState(current), deletedAt: current.deletedAt ?? (await databaseNow(db)).toISOString() }) };
    if (!isState(state)) throw new Error(`a smart tag line of ${recordId} holds no smart tag`);
    return {
      version: await writeSmartTag(db, place, recordId, {
        name: state.name,
        description: typeof state.description === 'string' ? state.description : '',
        color: state.color,
        pipelineId: state.pipelineId ?? null,
        filter: state.filter,
        deletedAt: state.deletedAt ?? null,
      }),
    };
  },
  async describe(db, place, recordId) {
    const tag = await loadSmartTag(db, place, recordId);
    return tag ? `it is now "${tag.name}"${tag.deletedAt === null ? '' : ', deleted'}` : 'it is gone';
  },
};
