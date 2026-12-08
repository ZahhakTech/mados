// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { NeedsPerson, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  AGENT_BULK_LIMIT,
  AGENT_PRINCIPALS,
  CONFIGURATION,
  EXAMPLE_ID,
  Id,
  Tag,
  changed,
  dbOf,
  ensureTags,
  findRecords,
  invalid,
  notFound,
  placeOf,
  recordLines,
  recordTool,
  requireKindRight,
  rows,
  saveStates,
  stateOf,
  tagNames,
  tagOut,
  tagsByIds,
  tagsByName,
  toTag,
  kept,
  visibleRecord,
  type Place,
  type TagDbRow as Row,
  type TagRow,
} from '@mados/record-core';
import type { Records } from '../types.ts';

const tagSnapshot = (tag: TagRow) => ({ ...tagOut(tag), deletedAt: tag.deletedAt });

function logTag(context: ToolContext, before: TagRow | null, after: TagRow): void {
  changed(context, 'tag', after.id, before && { value: tagSnapshot(before), version: before.version }, { value: tagSnapshot(after), version: after.version });
}

async function lockTag(db: ClientBase, place: Place, id: string): Promise<TagRow> {
  const [tag] = await tagsByIds(db, place, [id], true);
  if (!tag || tag.deletedAt !== null) throw notFound();
  return tag;
}

async function nameFree(db: ClientBase, place: Place, name: string, except: string | null): Promise<void> {
  const clash = (await tagsByName(db, place, [name])).get(name.toLowerCase());
  if (clash && clash.id !== except) throw invalid('name', `A tag named "${clash.name}" already exists.`);
}

export const RecordTags = z.object({ recordId: Id, tags: z.array(z.string()).min(1) });
export const RecordTagsOut = z.object({ recordId: Id, tags: z.array(Tag) });

export function tagTools(records: Records): AnyTool[] {
  const add = recordTool({
    name: 'records.tags.add',
    title: 'Tag a Record',
    description: "Use this to add tags to a Contact or other Record. A new tag name joins the Sub-account's tags (tags_list), and names match in any letter case. For an Opportunity, use opportunities.tags.add.",
    input: RecordTags,
    output: RecordTagsOut,
    tables: ['record_tags', 'record_state', 'tags'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    principals: AGENT_PRINCIPALS,
    examples: [{ recordId: EXAMPLE_ID, tags: ['vip'] }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const names = tagNames(input.tags);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      const tags = await ensureTags(db, place, names, (tag) => logTag(context, null, tag));
      const next = stateOf(record);
      next.tagIds = [...new Set([...next.tagIds, ...tags.map((t) => t.id)])];
      const lines = await saveStates(db, place, [{ record, next }], (kind) => records.defs(db, place, kind));
      if (lines.length === 0) return kept(context, { recordId: record.id, tags: (await tagsByIds(db, place, next.tagIds)).map(tagOut) });
      recordLines(context, lines);
      return { recordId: record.id, tags: (await tagsByIds(db, place, next.tagIds)).map(tagOut) };
    },
  });

  const remove = recordTool({
    name: 'records.tags.remove',
    title: 'Untag a Record',
    mcp: { core: true },
    description: "Use this to remove tags from a Contact or other Record. The tags stay in the Sub-account's tags (tags_list). For an Opportunity, use opportunities.tags.remove.",
    input: RecordTags,
    output: RecordTagsOut,
    tables: ['record_tags', 'record_state'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    principals: AGENT_PRINCIPALS,
    examples: [{ recordId: EXAMPLE_ID, tags: ['vip'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const names = tagNames(input.tags);
      const record = await visibleRecord(context, place, input.recordId, { lock: true });
      await requireKindRight(context, place, record.kind, 'edit');
      const gone = new Set([...(await tagsByName(db, place, names)).values()].map((t) => t.id));
      const next = stateOf(record);
      next.tagIds = next.tagIds.filter((id) => !gone.has(id));
      const lines = await saveStates(db, place, [{ record, next }], (kind) => records.defs(db, place, kind));
      if (lines.length === 0) return kept(context, { recordId: record.id, tags: (await tagsByIds(db, place, next.tagIds)).map(tagOut) });
      recordLines(context, lines);
      return { recordId: record.id, tags: (await tagsByIds(db, place, next.tagIds)).map(tagOut) };
    },
  });

  const create = recordTool({
    name: 'tags.create',
    title: 'Add a tag to the library',
    description: "Adds a tag to the Sub-account's tag library, with an optional colour and category.",
    input: z.object({ name: z.string().trim().min(1), color: z.string().optional(), category: z.string().optional() }),
    output: Tag,
    tables: ['tags'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ name: 'vip', color: 'gold' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const [name] = tagNames([input.name], 'name');
      if (name === undefined) throw invalid('name', 'A tag needs a name.');
      await nameFree(db, place, name, null);
      const made = await rows<Row>(
        db,
        `INSERT INTO tags (sub_account_id, account_id, id, name, color, category) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, name, color, category, version, deleted_at`,
        [place.subAccountId, place.accountId, uuidv7(), name, input.color ?? null, input.category?.trim() || null],
      );
      const tag = toTag(made[0] as Row);
      logTag(context, null, tag);
      return tagOut(tag);
    },
  });

  const update = recordTool({
    name: 'tags.update',
    title: 'Change a tag',
    description: 'Renames a tag, changes its colour, or moves it into a category (a new category name makes the category; null takes it out). Every Record with the tag shows the change.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).optional(),
      color: z.string().nullable().optional(),
      category: z.string().nullable().optional(),
    }),
    output: Tag,
    tables: ['tags'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, category: 'Events' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockTag(db, place, input.id);
      let name = before.name;
      if (input.name !== undefined) {
        name = tagNames([input.name], 'name')[0] ?? name;
        await nameFree(db, place, name, before.id);
      }
      const color = input.color === undefined ? before.color : input.color;
      const category = input.category === undefined ? before.category : input.category?.trim() || null;
      if (name === before.name && color === before.color && category === before.category) return kept(context, tagOut(before));
      const saved = await rows<Row>(
        db,
        `UPDATE tags SET name = $4, color = $5, category = $6, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id, name, color, category, version, deleted_at`,
        [place.subAccountId, place.accountId, before.id, name, color, category],
      );
      const after = toTag(saved[0] as Row);
      logTag(context, before, after);
      return tagOut(after);
    },
  });

  const remove_ = recordTool({
    name: 'tags.delete',
    title: 'Delete a tag',
    description: 'Deletes a tag from the library and takes it off every Record that has it, in one step that can be undone.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, removedFrom: z.number().int() }),
    tables: ['tags', 'record_tags', 'record_state'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockTag(db, place, input.id);
      const tagged = await rows<{ record_id: string }>(
        db,
        'SELECT record_id FROM record_tags WHERE sub_account_id = $1 AND account_id = $2 AND tag_id = $3 ORDER BY record_id',
        [place.subAccountId, place.accountId, before.id],
      );
      if (tagged.length > AGENT_BULK_LIMIT && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-delete', `This tag is on ${tagged.length} Records, more than ${AGENT_BULK_LIMIT}, so a person must approve deleting it.`);
      }
      const found = await findRecords(db, place, tagged.map((r) => r.record_id), { lock: true });
      const changes = [...found.values()].map((record) => ({ record, next: { ...stateOf(record), tagIds: record.tagIds.filter((t) => t !== before.id) } }));
      const lines = await saveStates(db, place, changes, (kind) => records.defs(db, place, kind));
      const saved = await rows<Row>(
        db,
        `UPDATE tags SET deleted_at = now(), version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id, name, color, category, version, deleted_at`,
        [place.subAccountId, place.accountId, before.id],
      );
      logTag(context, before, toTag(saved[0] as Row));
      recordLines(context, lines);
      return { id: before.id, removedFrom: lines.length };
    },
  });

  const list = recordTool({
    name: 'tags.list',
    title: 'List tags',
    mcp: { core: true },
    description: "Use this to see the Sub-account's tags, with how many Contacts and other Records carry each.",
    input: z.object({}),
    output: z.object({ tags: z.array(Tag.extend({ usage: z.record(z.string(), z.number().int()) })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row & { usage: Record<string, number> | null }>(
        db,
        `SELECT t.id, t.name, t.color, t.category, t.version, t.deleted_at,
                (SELECT jsonb_object_agg(kind, n) FROM (
                   SELECT r.kind, count(*)::int AS n FROM record_tags rt
                   JOIN records r ON r.sub_account_id = rt.sub_account_id AND r.account_id = rt.account_id AND r.id = rt.record_id AND r.deleted_at IS NULL
                   WHERE rt.sub_account_id = t.sub_account_id AND rt.account_id = t.account_id AND rt.tag_id = t.id
                     -- "Assigned to me only" counts only the Records the caller owns or follows.
                     AND (NOT $3::boolean OR ($4::uuid IS NOT NULL AND (
                       EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = $4::uuid)
                       OR EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id AND f.user_id = $4::uuid))))
                   GROUP BY r.kind) u) AS usage
         FROM tags t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.deleted_at IS NULL ORDER BY lower(t.name)`,
        [place.subAccountId, place.accountId, context.visibility.onlyAssigned, context.visibility.viewerId],
      );
      return { tags: found.map((row) => ({ ...tagOut(toTag(row)), usage: row.usage ?? {} })) };
    },
  });

  return [add, remove, create, update, remove_, list];
}
