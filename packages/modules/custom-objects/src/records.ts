// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import {
  canSee,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  lockRecords,
  notFound,
  requireKindRight,
  rows,
  saveStates,
  stateOf,
  tagOut,
  tagsByIds,
  valuesByKey,
  visibleRecord,
  type FieldDef,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type SharedState,
} from '@mados/record-core';
import type { RecordVisibility, ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type * as z from 'zod';
import { kindOf, liveObject, loadObject, objectIdOf, type ObjectRow } from './objects.ts';
import type { ObjectRecord } from './schemas.ts';
import { databaseNow } from '@mados/db';

export const RECORD_LINE = 'object-record';

export type RecordOut = z.input<typeof ObjectRecord>;

export async function visibleObjectRecord(
  context: ToolContext,
  place: Place,
  id: string,
  options: { lock?: boolean; trash?: boolean } = {},
): Promise<{ record: RecordInfo; object: ObjectRow }> {
  const record = await visibleRecord(context, place, id, options);
  const objectId = objectIdOf(record.kind);
  if (objectId === null) throw notFound();
  const object = await loadObject(context.db as ClientBase, place, objectId);
  if (!object) throw notFound();
  return { record, object };
}

export async function replayedRecord(context: ToolContext, place: Place, saved: z.output<typeof ObjectRecord>): Promise<RecordOut> {
  const { record, object } = await visibleObjectRecord(context, place, saved.id, { trash: true });
  const defs = await loadFields(context.db as ClientBase, place, record.kind);
  const hidden = hiddenKeys(defs, context.visibility);
  const { name, ...rest } = saved;
  const shown = shownName(object, record, defs, hidden);
  return { ...rest, ...(shown === undefined || name === undefined ? {} : { name }), fields: Object.fromEntries(Object.entries(saved.fields).filter(([key]) => !hidden.has(key))) };
}

export async function objectFor(context: ToolContext, place: Place, id: string, lock = false): Promise<ObjectRow> {
  const found = await liveObject(context.db as ClientBase, place, id, lock);
  if (!found) throw notFound();
  return found;
}

export function shownName(object: ObjectRow, record: Pick<RecordInfo, 'fields'>, defs: readonly FieldDef[], hidden: ReadonlySet<string>): string | undefined {
  const key = defs.find((d) => d.id === object.nameFieldId)?.key;
  if (key === undefined || hidden.has(key)) return undefined;
  const name = record.fields[object.nameFieldId];
  return typeof name === 'string' ? name : '';
}

export function recordOut(object: ObjectRow, record: RecordInfo, defs: readonly FieldDef[], hidden: ReadonlySet<string>, tags: Map<string, ReturnType<typeof tagOut>>, extra: Record<string, unknown> = {}): RecordOut {
  const fields = { ...valuesByKey(defs, record.fields, hidden), ...extra };
  const name = shownName(object, record, defs, hidden);
  return {
    id: record.id,
    objectId: object.id,
    kind: record.kind,
    version: record.version,
    ...(name === undefined ? {} : { name }),
    ownerId: record.ownerId,
    followerIds: record.followerIds,
    tags: record.tagIds.flatMap((t) => {
      const tag = tags.get(t);
      return tag ? [tag] : [];
    }),
    fields,
    createdAt: record.createdAt,
    deletedAt: record.deletedAt,
  };
}

export async function readRecords(db: ClientBase, place: Place, object: ObjectRow, ids: readonly string[], visibility: RecordVisibility, extra?: Map<string, Record<string, unknown>>): Promise<RecordOut[]> {
  const found = await findRecords(db, place, ids);
  const records = ids.flatMap(id => {
    const record = found.get(id);
    return record ? [record] : [];
  });
  return describeRecords(db, place, object, records, visibility, extra);
}

export async function describeRecords(db: ClientBase, place: Place, object: ObjectRow, records: readonly RecordInfo[], visibility: RecordVisibility, extra?: Map<string, Record<string, unknown>>): Promise<RecordOut[]> {
  if (records.length === 0) return [];
  const kind = kindOf(object.id);
  const defs = await loadFields(db, place, kind);
  const hidden = hiddenKeys(defs, visibility);
  const tags = new Map((await tagsByIds(db, place, [...new Set(records.flatMap((r) => r.tagIds))])).filter((t) => t.deletedAt === null).map((t) => [t.id, tagOut(t)]));
  return records.filter(r => r.kind === kind).map(r => recordOut(object, r, defs, hidden, tags, extra?.get(r.id) ?? {}));
}

export function describeValues(defs: readonly FieldDef[], stored: Readonly<Record<string, unknown>>, hidden: ReadonlySet<string>): string {
  const values = valuesByKey(defs, stored, hidden);
  return Object.entries(values)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('; ');
}

const comparable = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : JSON.stringify(value));

export async function refuseTaken(
  context: ToolContext,
  place: Place,
  object: ObjectRow,
  defs: readonly FieldDef[],
  values: Readonly<Record<string, unknown>>,
  self: readonly string[],
  path = 'fields',
): Promise<void> {
  const db = context.db as ClientBase;
  for (const fieldId of object.unique) {
    const def = defs.find((d) => d.id === fieldId);
    const value = values[fieldId];
    if (!def || value === undefined || value === null || value === '') continue;
    const holder = await valueHolder(db, place, object, fieldId, value, self);
    if (holder === null) continue;
    const record = (await findRecords(db, place, [holder])).get(holder);
    const shown = typeof value === 'string' ? value : JSON.stringify(value);
    const name = record ? shownName(object, record, defs, hiddenKeys(defs, context.visibility)) : undefined;
    const message =
      record && canSee(context, record)
        ? `The ${def.name} "${shown}" is taken: ${name || 'another Record'} (${holder}) has it, and ${def.name} is unique.`
        : `The ${def.name} "${shown}" is taken by another ${object.singular}, and ${def.name} is unique.`;
    throw invalid(`${path}.${def.key}`, message);
  }
}

export async function sharesValues(db: ClientBase, place: Place, object: ObjectRow, fieldId: string): Promise<boolean> {
  const shared = await rows<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM (SELECT lower(btrim(s.fields ->> $4)) AS v FROM record_state s
       JOIN records r ON r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id AND r.deleted_at IS NULL
       WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.kind = $3 AND s.fields ? $4 GROUP BY 1 HAVING count(*) > 1) d`,
    [place.subAccountId, place.accountId, kindOf(object.id), fieldId],
  );
  return Number(shared[0]?.n ?? 0) > 0;
}

export async function checkObjectsAfterUndo(context: ToolContext, place: Place, items: readonly { recordId: string }[]): Promise<void> {
  const db = context.db as ClientBase;
  for (const id of [...new Set(items.map((i) => i.recordId))].sort()) {
    const object = await loadObject(db, place, id);
    if (!object) continue;
    if (object.deletedAt !== null) {
      const live = await rows(db, 'SELECT 1 FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL LIMIT 1', [place.subAccountId, place.accountId, kindOf(object.id)]);
      if (live.length > 0) throw invalid('entryId', `This change cannot be undone: ${object.plural} has Records. Delete ${object.plural} instead, which takes its Records with it.`);
      continue;
    }
    const defs = await loadFields(db, place, kindOf(object.id));
    for (const fieldId of object.unique) {
      if (await sharesValues(db, place, object, fieldId)) {
        const name = defs.find((d) => d.id === fieldId)?.name ?? 'a field';
        throw invalid('entryId', `This change cannot be undone: Records of ${object.plural} share values of ${name}, so it cannot be unique until they differ.`);
      }
    }
  }
}

export async function valueHolder(db: ClientBase, place: Place, object: ObjectRow, fieldId: string, value: unknown, self: readonly string[] = []): Promise<string | null> {
  const key = comparable(value);
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('custom-objects.unique:' || $1 || ':' || $2 || ':' || $3, 0))`, [place.subAccountId, fieldId, key]);
  const [found] = await rows<{ id: string }>(
    db,
    `SELECT s.record_id AS id FROM record_state s JOIN records r ON r.sub_account_id = s.sub_account_id AND r.account_id = s.account_id AND r.id = s.record_id AND r.deleted_at IS NULL
     WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.kind = $3 AND s.fields ? $4
       AND (CASE WHEN jsonb_typeof(s.fields -> $4) = 'string' THEN lower(btrim(s.fields ->> $4)) ELSE (s.fields -> $4)::text END) = $5
       AND NOT (s.record_id = ANY ($6::uuid[]))
     LIMIT 1`,
    [place.subAccountId, place.accountId, kindOf(object.id), fieldId, key, [...self]],
  );
  return found?.id ?? null;
}

export function recordSnapshot(objectId: string, state: SharedState): JsonObject {
  return json({ objectId, ...stateOf(state) });
}

export const objectRecordUndoTarget: RecordUndoTarget = {
  async mayUndo(context, place, recordId) {
    const record = (await findRecords(context.db as ClientBase, place, [recordId])).get(recordId);
    if (record) await requireKindRight(context, place, record.kind, 'edit');
  },
  async lockVersion(db, place, recordId) {
    return (await lockRecords(db, place, [recordId])).get(recordId) ?? null;
  },
  async restore(db, place, recordId, state) {
    const record = (await findRecords(db, place, [recordId], { lock: true })).get(recordId);
    if (!record) throw new Error(`the Record ${recordId} is gone`);
    const s = state === null || state === undefined ? null : (state as Partial<SharedState>);
    const next: SharedState =
      s === null
        ? { ...stateOf(record), deletedAt: record.deletedAt ?? (await databaseNow(db)).toISOString() }
        : {
            ownerId: s.ownerId === undefined ? record.ownerId : s.ownerId,
            followerIds: s.followerIds ?? record.followerIds,
            tagIds: s.tagIds ?? record.tagIds,
            fields: s.fields ?? record.fields,
            deletedAt: s.deletedAt === undefined ? null : s.deletedAt,
          };
    const defs = await loadFields(db, place, record.kind);
    const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs));
    if (lines[0]) return { version: lines[0].versionAfter };
    const [bumped] = await rows<{ version: string }>(db, 'UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [
      place.subAccountId,
      place.accountId,
      recordId,
    ]);
    return { version: Number(bumped?.version ?? record.version + 1) };
  },
  async describe(db, place, recordId, visibility) {
    const record = (await findRecords(db, place, [recordId])).get(recordId);
    if (!record) return 'it is gone';
    const defs = await loadFields(db, place, record.kind);
    return `it is now ${describeValues(defs, record.fields, hiddenKeys(defs, visibility))}`;
  },
};
