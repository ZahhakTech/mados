// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  ListCount,
  Sort,
  applyValues,
  checkFields,
  checkOperators,
  checkRequired,
  dbOf,
  defaultOwner,
  ensureTags,
  filterEnv,
  findRecords,
  forbidden,
  hiddenKeys,
  invalid,
  jsonParam,
  linkedColumns,
  listCounting,
  listKey,
  listParam,
  loadFields,
  mayDo,
  notFound,
  placeOf,
  queryRecords,
  readPosition,
  recordLines,
  recordTool,
  requireKindRight,
  requireStaff,
  resolveKind,
  listViewer,
  resolveSmartList,
  rows,
  saveStates,
  stateOf,
  tagNames,
  kept,
  writePosition,
  json,
  type TagRow,
} from '@mados/record-core';
import { rightInWords, actingUserOf, INTERNAL_AGENTS, NeedsPerson, notByAPerson, queryBoolean, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { kindOf, loadObject } from '../objects.ts';
import { ObjectRecord } from '../schemas.ts';
import { RECORD_LINE, describeRecords, describeValues, objectFor, readRecords, recordSnapshot, refuseTaken, replayedRecord, visibleObjectRecord } from '../records.ts';
import { databaseNow } from '@mados/db';

const AGENT_DELETE_LIMIT = 100;
const DEFAULT_LIMIT = 50;

async function readOne(db: Parameters<typeof readRecords>[0], place: Parameters<typeof readRecords>[1], object: Parameters<typeof readRecords>[2], id: string, context: ToolContext) {
  const [out] = await readRecords(db, place, object, [id], context.visibility);
  if (!out) throw notFound();
  return out;
}

export function logNewTag(context: ToolContext, tag: TagRow): void {
  context.activity.change({
    recordKind: 'tag',
    recordId: tag.id,
    before: null,
    after: json({ id: tag.id, name: tag.name, color: tag.color, category: tag.category, deletedAt: tag.deletedAt }),
    versionBefore: null,
    versionAfter: tag.version,
  });
}

export function recordTools(): AnyTool[] {
  const create = recordTool({
    name: 'custom-objects.records.create',
    title: 'Add a custom object Record',
    description:
      "Adds a Record of a custom object with its field values by key (the naming field is required), an owner and tags. A unique field refuses a value another live Record of the object holds. Needs create in the object's rights module.",
    input: z.object({
      objectId: Id,
      fields: z.record(z.string(), z.unknown()),
      ownerId: Id.optional(),
      tags: z.array(z.string()).optional(),
    }),
    output: ObjectRecord,
    answerReplay: (saved, context) => replayedRecord(context, placeOf(context.tenant), saved),
    tables: ['records', 'record_state', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: 'custom-objects', action: 'create' },
    examples: [{ objectId: EXAMPLE_ID, fields: { address: '12 Rue Royale', price: 400000 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const object = await objectFor(context, place, input.objectId);
      const kind = kindOf(object.id);
      await requireKindRight(context, place, kind, 'create', 'custom-objects', 'create');
      const defs = await loadFields(db, place, kind);
      const hidden = hiddenKeys(defs, context.visibility);
      const fields = applyValues(defs, {}, input.fields, hidden);
      checkRequired(defs, fields);
      await refuseTaken(context, place, object, defs, fields, []);
      if (input.ownerId !== undefined) await requireStaff(db, place, input.ownerId, 'ownerId');
      const names = tagNames(input.tags ?? [], 'tags');
      const id = uuidv7();
      await db.query('INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, $3, $4)', [place.subAccountId, place.accountId, kind, id]);
      await db.query('INSERT INTO record_state (sub_account_id, account_id, record_id, kind) VALUES ($1, $2, $3, $4)', [place.subAccountId, place.accountId, id, kind]);
      const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
      const record = (await findRecords(db, place, [id], { lock: true })).get(id);
      if (!record) throw new Error('a new Record has no identity row');
      const next = { ...stateOf(record), ownerId: input.ownerId ?? defaultOwner(context), tagIds: [...new Set(tags.map((t) => t.id))].sort(), fields };
      const lines = await saveStates(db, place, [{ record, next }], () => Promise.resolve(defs));
      context.activity.change({ recordKind: RECORD_LINE, recordId: id, before: null, after: recordSnapshot(object.id, next), versionBefore: null, versionAfter: lines[0]?.versionAfter ?? 1 });
      context.activity.event({ type: 'custom-objects.records.created', schemaVersion: 1, recordKind: kind, recordId: id, data: { objectId: object.id, recordId: id } });
      const [out] = await readRecords(db, place, object, [id], context.visibility);
      if (!out) throw new Error('a new Record came back empty');
      return out;
    },
  });

  const get = recordTool({
    name: 'custom-objects.records.get',
    title: 'Read a custom object Record',
    description: "A custom object Record's name, field values by key, owner, followers and tags. Fields the caller's Role hides are left out. A Record in the trash, or one the caller may not see, is not found.",
    input: z.object({ id: Id }),
    output: ObjectRecord,
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, object } = await visibleObjectRecord(context, place, input.id);
      const [out] = await describeRecords(db, place, object, [record], context.visibility);
      if (!out) throw notFound();
      return out;
    },
  });

  const update = recordTool({
    name: 'custom-objects.records.update',
    title: 'Edit a custom object Record',
    description:
      "Changes a custom object Record's field values by key; null clears one (not the naming field). Give the version you saw to refuse the save when someone saved a newer one. Unique fields stay unique. Needs edit in the object's rights module.",
    input: z.object({ id: Id, version: z.number().int().optional(), fields: z.record(z.string(), z.unknown()) }),
    output: ObjectRecord,
    answerReplay: (saved, context) => replayedRecord(context, placeOf(context.tenant), saved),
    tables: ['records', 'record_state', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: 'custom-objects', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, fields: { price: 380000 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, object } = await visibleObjectRecord(context, place, input.id, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit', 'custom-objects', 'edit');
      const defs = await loadFields(db, place, record.kind);
      const hidden = hiddenKeys(defs, context.visibility);
      if (input.version !== undefined && input.version !== record.version) {
        throw invalid(
          'version',
          `This Record was changed since version ${input.version}: it is now version ${record.version}, with ${describeValues(defs, record.fields, hidden)}. Read it again and save your change on top.`,
        );
      }
      const fields = applyValues(defs, record.fields, input.fields, hidden);
      checkRequired(defs, fields, 'fields', record.fields);
      const changedValues = Object.fromEntries(Object.entries(fields).filter(([id, v]) => !sameValue(record.fields[id], v)));
      await refuseTaken(context, place, object, defs, changedValues, [record.id]);
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), fields } }], () => Promise.resolve(defs));
      if (lines.length === 0) return kept(context, await readOne(db, place, object, record.id, context));
      const next = { ...stateOf(record), fields };
      context.activity.change({
        recordKind: RECORD_LINE,
        recordId: record.id,
        before: recordSnapshot(object.id, stateOf(record)),
        after: recordSnapshot(object.id, next),
        versionBefore: record.version,
        versionAfter: lines[0]?.versionAfter ?? record.version + 1,
      });
      context.activity.event({ type: 'custom-objects.records.updated', schemaVersion: 1, recordKind: record.kind, recordId: record.id, data: { objectId: object.id, recordId: record.id } });
      const [out] = await readRecords(db, place, object, [record.id], context.visibility);
      if (!out) throw new Error('an edited Record came back empty');
      return out;
    },
  });

  const remove = recordTool({
    name: 'custom-objects.records.delete',
    title: 'Delete a custom object Record',
    description: "Moves a custom object Record, with its notes, files and links, to the trash, where it can be restored for 30 days. Needs delete in the object's rights module.",
    input: z.object({ id: Id }),
    output: ObjectRecord,
    answerReplay: (saved, context) => replayedRecord(context, placeOf(context.tenant), saved),
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: 'custom-objects', action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, object } = await visibleObjectRecord(context, place, input.id, { lock: true, trash: true });
      await requireKindRight(context, place, record.kind, 'delete', 'custom-objects', 'delete');
      if (record.deletedAt !== null) return kept(context, await readOne(db, place, object, record.id, context));
      const sponsor = actingUserOf(context.tenant.principal);
      if (notByAPerson(context) && sponsor !== null && context.approved !== true) {
        const [counted] = await rows<{ n: string }>(
          db,
          `SELECT count(*) AS n FROM activity_log
           WHERE account_id = $1 AND action = 'custom-objects.records.delete' AND on_behalf_of = $2 AND principal_kind = ANY ($3::text[])
             AND at > now() - interval '30 days' AND undo_of IS NULL`,
          [place.accountId, sponsor, [...INTERNAL_AGENTS]],
        );
        const done = Number(counted?.n ?? 0);
        if (done >= AGENT_DELETE_LIMIT) {
          throw new NeedsPerson('bulk-delete', `Agents acting for this User deleted ${done} custom object Records in the last 30 days, more than ${AGENT_DELETE_LIMIT}, so a person must approve each further delete.`);
        }
      }
      recordLines(context, await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: (await databaseNow(db)).toISOString() } }], () => Promise.resolve([])));
      context.activity.event({ type: 'custom-objects.records.deleted', schemaVersion: 1, recordKind: record.kind, recordId: record.id, data: { objectId: object.id, recordId: record.id } });
      const [out] = await readRecords(db, place, object, [record.id], context.visibility);
      if (!out) throw new Error('a deleted Record came back empty');
      return out;
    },
  });

  const restore = recordTool({
    name: 'custom-objects.records.restore',
    title: 'Restore a custom object Record',
    description: "Brings a custom object Record back from the trash with its links, notes and files. Refused while a live Record holds one of its unique values. Needs delete in the object's rights module.",
    input: z.object({ id: Id }),
    output: ObjectRecord,
    answerReplay: (saved, context) => replayedRecord(context, placeOf(context.tenant), saved),
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: 'custom-objects', action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, object } = await visibleObjectRecord(context, place, input.id, { lock: true, trash: true });
      if (object.deletedAt !== null) throw notFound();
      await requireKindRight(context, place, record.kind, 'delete', 'custom-objects', 'delete');
      if (record.deletedAt === null) return kept(context, await readOne(db, place, object, record.id, context));
      const defs = await loadFields(db, place, record.kind);
      await refuseTaken(context, place, object, defs, record.fields, [record.id], 'id');
      recordLines(context, await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: null } }], () => Promise.resolve([])));
      context.activity.event({ type: 'custom-objects.records.restored', schemaVersion: 1, recordKind: record.kind, recordId: record.id, data: { objectId: object.id, recordId: record.id } });
      const [out] = await readRecords(db, place, object, [record.id], context.visibility);
      if (!out) throw new Error('a restored Record came back empty');
      return out;
    },
  });

  const list = recordTool({
    name: 'custom-objects.records.list',
    title: 'List custom object Records',
    description:
      "Records of a custom object matching a filter (conditions in all/any groups), sorted, a page at a time, with the count of every match the caller may see. Fields: the object's field keys, ownerId, followerIds, tags, createdAt, and a linked Record's field as \"linked.<kind, object key or label>.<field>\", such as linked.contact.tags. Columns add fields to each row's fields; linked.contact.name lists the linked Contacts' names. trash lists the trash, which needs delete in the object's rights module.",
    input: z.object({
      objectId: Id,
      filter: jsonParam(Filter).optional(),
      sort: listParam(jsonParam(Sort)).optional(),
      columns: listParam(z.string()).optional(),
      smartListId: Id.optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      count: ListCount,
    }),
    output: z.object({ records: z.array(ObjectRecord), count: z.number().int(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'custom-objects', action: 'view' },
    examples: [{ objectId: EXAMPLE_ID }, { objectId: EXAMPLE_ID, filter: { field: 'city', op: 'is', value: 'Nice' }, sort: [{ field: 'price', direction: 'asc' }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const trash = input.trash === true;
      const object = await loadObject(db, place, input.objectId);
      if (!object || (object.deletedAt !== null && !trash)) throw notFound();
      const kind = kindOf(object.id);
      const spec = await resolveKind(db, place, kind);
      if (trash && !(await mayDo(context, place, spec.module, 'delete'))) throw forbidden(`Your Role does not allow you to ${rightInWords(spec.module, 'delete')}, which the trash needs.`);
      const env = await filterEnv(db, place, kind, context);
      let filter = input.filter ?? null;
      let sort = input.sort ?? [];
      let columns = input.columns ?? [];
      const broken: string[] = [];
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== kind) throw notFound();
        for (const item of resolved.broken) broken.push(item);
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
        columns = [...new Set([...resolved.list.columns, ...columns])];
      }
      for (const item of checkFields(env, input.filter ?? null, input.columns ?? [], input.sort ?? [])) broken.push(item);
      checkOperators(env, input.filter ?? null);
      const key = listKey({ objectId: object.id, filter, sort, trash, smartListId: input.smartListId ?? null });
      const { offset, asOf } = readPosition(input.cursor, key);
      const limit = input.limit ?? DEFAULT_LIMIT;
      const result = await queryRecords(db, env, context.visibility, { filter, sort, limit, offset, asOf, trash, ...listCounting(input.count) });
      if (broken.length || result.broken.length) return { records: [], count: 0, cursor: null };
      const extra = await linkedColumns(db, env, result.ids, columns);
      const records = await readRecords(db, place, object, result.ids, context.visibility, extra);
      return { records, count: result.count, cursor: result.next ? writePosition(result.next.offset, key, result.next.asOf ?? new Date(context.now()).toISOString()) : null };
    },
  });

  return [create, get, update, remove, restore, list];
}
