// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { bigWholeNumber, notByAPerson, sameValue, uuidv7, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changed, dbOf, EXAMPLE_ID, filterEnv, hiddenKeys, Id, invalid, loadFields, loggedSeen, mayDo, queryRecords, recordValues, iso, listParam, notFound, one, type Place, placeOf, type RecordInfo, recordTool, requireKindRight, rows, kept, tagsByIds, takeRecords, timelineOf, userInSubAccount, userSeesRecord, visibleRecord } from '@mados/record-core';
import { Attachment, Note, TIMELINE_TYPES } from '../schemas.ts';
import type { Records } from '../types.ts';
import { checkSize, filesOfNotes, saveFile } from './files.ts';
import { databaseNow } from '@mados/db';
import { BoundedInstant } from '@mados/shared/local-time';

export interface NoteRow {
  id: string;
  body: string;
  mentionIds: string[];
  createdBy: { kind: string; id: string };
  createdAt: string;
  deletedAt: string | null;
  version: number;
  recordIds: string[];
}

interface Row {
  id: string;
  body: string;
  mention_ids: string[];
  created_by_kind: string;
  created_by_id: string;
  created_at: Date;
  deleted_at: Date | null;
  version: string;
  record_ids: string[];
}

const SELECT = `SELECT n.id, n.body, n.mention_ids, n.created_by_kind, n.created_by_id, n.created_at, n.deleted_at, n.version,
  ARRAY(SELECT l.record_id::text FROM record_note_records l WHERE l.sub_account_id = n.sub_account_id AND l.account_id = n.account_id
        AND l.note_id = n.id ORDER BY l.record_id) AS record_ids
  FROM record_notes n`;

const toNote = (row: Row): NoteRow => ({
  id: row.id,
  body: row.body,
  mentionIds: row.mention_ids,
  createdBy: { kind: row.created_by_kind, id: row.created_by_id },
  createdAt: row.created_at.toISOString(),
  deletedAt: iso(row.deleted_at),
  version: Number(row.version),
  recordIds: row.record_ids,
});

export async function loadNote(db: ClientBase, place: Place, id: string, lock = false): Promise<NoteRow | null> {
  const row = await one<Row>(db, `${SELECT} WHERE n.sub_account_id = $1 AND n.account_id = $2 AND n.id = $3 ${lock ? 'FOR UPDATE OF n' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? toNote(row) : null;
}

async function noteOut(db: ClientBase, place: Place, note: NoteRow, unnotified: { userId: string; reason: string }[] = []) {
  const files = await filesOfNotes(db, place, [note.id]);
  return {
    id: note.id,
    recordIds: note.recordIds,
    body: note.body,
    attachments: files.map((f) => ({ fileId: f.id, name: f.name })),
    mentionIds: note.mentionIds,
    unnotified,
    version: note.version,
    createdBy: note.createdBy,
    deletedAt: note.deletedAt,
  };
}

const noteSnapshot = (n: NoteRow) => ({ id: n.id, recordIds: n.recordIds, body: n.body, mentionIds: n.mentionIds, createdBy: n.createdBy, deletedAt: n.deletedAt });

function log(context: ToolContext, before: NoteRow | null, after: NoteRow): void {
  changed(context, 'note', after.id, before && { value: noteSnapshot(before), version: before.version }, { value: noteSnapshot(after), version: after.version });
}

async function writeNote(db: ClientBase, place: Place, id: string, body: string, deletedAt: string | null): Promise<NoteRow> {
  await db.query('UPDATE record_notes SET body = $4, deleted_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    id,
    body,
    deletedAt,
  ]);
  const note = await loadNote(db, place, id);
  if (!note) throw new Error('a note went missing while it was written');
  return note;
}

async function visibleNote(context: ToolContext, place: Place, id: string, lock = true): Promise<{ note: NoteRow; records: RecordInfo[] }> {
  const note = await loadNote(context.db as ClientBase, place, id, lock);
  if (!note || note.deletedAt !== null) throw notFound();
  const records: RecordInfo[] = [];
  for (const recordId of note.recordIds) records.push(await visibleRecord(context, place, recordId));
  return { note, records };
}

export function noteTools(records: Records): AnyTool[] {
  const create = recordTool({
    name: 'records.notes.create',
    title: 'Add a note',
    description: 'Use this to add a note to one or more Contacts or other Records (recordIds). Users it mentions (mentionIds, from users_list) get a Notification.',
    input: z.object({ recordIds: z.array(Id).min(1), body: z.string().default(''), attachments: z.array(Attachment).default([]), mentionIds: z.array(Id).default([]) }),
    output: Note,
    tables: ['record_notes', 'record_note_records', 'record_files', 'record_file_blobs'],
    actionClass: 'reversible',
    permission: { module: 'notes', action: 'create' },
    examples: [{ recordIds: [EXAMPLE_ID], body: 'Sent the quote.' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const body = input.body.trim();
      if (body === '' && input.attachments.length === 0) throw invalid('body', 'The note is empty: write some text or attach a file.');
      const contents = input.attachments.map((a, i) => checkSize(a.contentBase64, `attachments.${i}`));
      const targets: RecordInfo[] = [];
      await takeRecords(db, place, input.recordIds);
      for (const id of [...new Set(input.recordIds)]) {
        const record = await visibleRecord(context, place, id);
        await requireKindRight(context, place, record.kind, 'edit', 'notes', 'create');
        targets.push(record);
      }
      const first = targets[0];
      if (!first) throw invalid('recordIds', 'Choose a Record.');
      const unnotified: { userId: string; reason: string }[] = [];
      const notified: string[] = [];
      for (const userId of [...new Set(input.mentionIds)]) {
        const user = await userInSubAccount(db, place, userId);
        if (!user.ok) unnotified.push({ userId, reason: `${user.name} cannot work in this Sub-account.` });
        else if (!(await Promise.all(targets.map((r) => userSeesRecord(db, place, userId, r)))).every(Boolean)) {
          unnotified.push({ userId, reason: `${user.name} cannot see this Record, so they were not notified.` });
        } else notified.push(userId);
      }
      const id = uuidv7();
      await db.query(
        `INSERT INTO record_notes (sub_account_id, account_id, id, body, mention_ids, created_by_kind, created_by_id)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7)`,
        [place.subAccountId, place.accountId, id, body, [...new Set(input.mentionIds)], context.tenant.principal.kind, context.tenant.principal.id],
      );
      await db.query(
        `INSERT INTO record_note_records (sub_account_id, account_id, note_id, record_id) SELECT $1, $2, $3, unnest($4::uuid[])`,
        [place.subAccountId, place.accountId, id, targets.map((r) => r.id)],
      );
      for (const [i, attachment] of input.attachments.entries()) {
        await saveFile(records, db, place, context, first, { name: attachment.name, contentType: attachment.contentType, content: contents[i] ?? Buffer.alloc(0), noteId: id });
      }
      const note = await loadNote(db, place, id);
      if (!note) throw new Error('a new note came back empty');
      log(context, null, note);
      for (const userId of notified) {
        context.activity.event({ type: 'records.note.mentioned', schemaVersion: 1, recordKind: first.kind, recordId: first.id, data: { userId, noteId: id, recordId: first.id } });
      }
      return noteOut(db, place, note, unnotified);
    },
  });

  const get = recordTool({
    name: 'records.notes.get',
    title: 'Read a note',
    description: 'A note in full, with its version, for editing it: its text, attachments and mentions, and the Records it is on. A note on a Record the caller does not see is not found.',
    input: z.object({ id: Id }),
    output: Note,
    tables: [],
    actionClass: 'read',
    permission: { module: 'notes', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { note } = await visibleNote(context, place, input.id, false);
      return noteOut(dbOf(context), place, note);
    },
  });

  const update = recordTool({
    name: 'records.notes.update',
    title: 'Edit a note',
    description: 'Changes the text of a note. Give the version you read (an assistant must) to be told, instead of overwriting it, when someone saved a newer one; a person without a version saves over it.',
    input: z.object({ id: Id, body: z.string(), version: bigWholeNumber().optional() }),
    output: Note,
    tables: ['record_notes'],
    actionClass: 'reversible',
    permission: { module: 'notes', action: 'edit' },
    examples: [{ id: EXAMPLE_ID, body: 'Call on Monday', version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { note } = await visibleNote(context, place, input.id);
      const body = input.body.trim();
      if (body === note.body) return kept(context, await noteOut(db, place, note));
      if (input.version === undefined && notByAPerson(context)) {
        throw invalid('version', `Read the note with records.notes.get and send its version (${note.version} now), so a newer edit is not overwritten.`);
      }
      if (input.version !== undefined && note.version !== input.version) throw invalid('version', `Someone saved a newer version of this note: "${note.body}".`);
      if (body === '' && (await filesOfNotes(db, place, [note.id])).length === 0) throw invalid('body', 'The note would be empty: write some text.');
      const after = await writeNote(db, place, note.id, body, null);
      log(context, note, after);
      return noteOut(db, place, after);
    },
  });

  const remove = recordTool({
    name: 'records.notes.delete',
    title: 'Delete a note',
    description: 'Moves a note to the trash, where it can be restored for 30 days with its attachments.',
    input: z.object({ id: Id }),
    output: Note,
    tables: ['record_notes'],
    actionClass: 'reversible',
    permission: { module: 'notes', action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { note } = await visibleNote(context, place, input.id);
      const after = await writeNote(db, place, note.id, note.body, (await databaseNow(db)).toISOString());
      log(context, note, after);
      return noteOut(db, place, after);
    },
  });

  const timeline = recordTool({
    name: 'records.timeline.list',
    title: "Read a Record's timeline",
    description: `What happened on a Record, newest first: ${TIMELINE_TYPES.join(', ')}. Filter by types.`,
    input: z.object({ recordId: Id, types: listParam(z.string()).optional(), cursor: z.string().optional(), limit: wholeNumber().optional() }),
    output: z.object({
      entries: z.array(
        z.object({ id: z.string(), type: z.enum(TIMELINE_TYPES), at: BoundedInstant, refId: Id.nullable(), field: z.string().nullable(), summary: z.string() }),
      ),
      cursor: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ recordId: EXAMPLE_ID, types: ['note'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const types = input.types ?? [...TIMELINE_TYPES];
      types.forEach((t, i) => {
        if (!(TIMELINE_TYPES as readonly string[]).includes(t)) throw invalid(`types.${i}`, `"${t}" is not a timeline entry type. The types are: ${TIMELINE_TYPES.join(', ')}.`);
      });
      const record = await visibleRecord(context, place, input.recordId);
      type Entry = { id: string; type: (typeof TIMELINE_TYPES)[number]; at: string; refId: string | null; field: string | null; summary: string };
      const entries: Entry[] = [];
      if (types.includes('note') && (await mayDo(context, place, 'notes', 'view'))) {
        const notes = await rows<Row>(
          db,
          `${SELECT} JOIN record_note_records x ON x.sub_account_id = n.sub_account_id AND x.account_id = n.account_id AND x.note_id = n.id
           WHERE n.sub_account_id = $1 AND n.account_id = $2 AND x.record_id = $3 AND n.deleted_at IS NULL`,
          [place.subAccountId, place.accountId, record.id],
        );
        for (const n of notes.map(toNote)) entries.push({ id: `note:${n.id}`, type: 'note', at: n.createdAt, refId: n.id, field: null, summary: n.body.slice(0, 140) });
      }
      if (types.includes('document')) {
        const files = await rows<{ id: string; name: string; created_at: Date }>(
          db,
          `SELECT id, name, created_at FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL AND note_id IS NULL`,
          [place.subAccountId, place.accountId, record.id],
        );
        for (const f of files) entries.push({ id: `file:${f.id}`, type: 'document', at: f.created_at.toISOString(), refId: f.id, field: null, summary: f.name });
      }
      if (types.includes('task')) {
        const env = await filterEnv(db, place, 'task', context);
        if (env.table !== null) {
          const sight = env.sight;
          const found = await queryRecords(db, env, context.visibility, {
            filter: { field: 'recordIds', op: 'is', value: record.id },
            limit: 200,
            ...(sight?.where ? { where: sight.where } : {}),
            ...(sight?.owned ? { owned: sight.owned } : {}),
          });
          const titles = await recordValues(db, env, found.ids, 'title');
          const made = await recordValues(db, env, found.ids, 'createdAt');
          for (const id of found.ids) {
            const title = titles.get(id);
            const at = made.get(id);
            entries.push({ id: `task:${id}`, type: 'task', at: typeof at === 'string' ? at : new Date(context.now()).toISOString(), refId: id, field: null, summary: typeof title === 'string' ? title.slice(0, 140) : '' });
          }
        }
      }
      if (types.includes('field-change') || types.includes('tag')) {
        const defs = await loadFields(db, place, record.kind, { deleted: true });
        const hidden = new Set([...context.visibility.hiddenFields, ...hiddenKeys(defs.filter((d) => d.deletedAt === null), context.visibility)]);
        const keyOf = new Map(defs.map((d) => [d.id, d.key]));
        const lines = await rows<{ entry_id: string; line: number; at: Date; before: Record<string, unknown> | null; after: Record<string, unknown> | null }>(
          db,
          `SELECT l.entry_id, l.line, e.at, l.before, l.after FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
           WHERE l.account_id = $2 AND l.sub_account_id = $1 AND l.record_id = $3 AND l.before IS NOT NULL AND l.after IS NOT NULL AND e.undo_of IS NULL AND NOT EXISTS (SELECT 1 FROM activity_log u WHERE u.account_id = e.account_id AND u.undo_of = e.id)`,
          [place.subAccountId, place.accountId, record.id],
        );
        const tagChanges: { entry: string; line: number; at: Date; id: string; added: boolean }[] = [];
        for (const l of lines) {
          const before = l.before ?? {};
          const after = l.after ?? {};
          if (after['erased'] === true || before['erased'] === true) continue;
          const changedKeys: string[] = [];
          if (after['sharedState'] === true && types.includes('tag')) {
            const was = new Set(Array.isArray(before['tagIds']) ? (before['tagIds'] as string[]) : []);
            const now = new Set(Array.isArray(after['tagIds']) ? (after['tagIds'] as string[]) : []);
            for (const id of now) if (!was.has(id)) tagChanges.push({ entry: l.entry_id, line: l.line, at: l.at, id, added: true });
            for (const id of was) if (!now.has(id)) tagChanges.push({ entry: l.entry_id, line: l.line, at: l.at, id, added: false });
          }
          if (!types.includes('field-change')) continue;
          if (after['sharedState'] === true) {
            const was = (before['fields'] ?? {}) as Record<string, unknown>;
            const now = (after['fields'] ?? {}) as Record<string, unknown>;
            for (const id of new Set([...Object.keys(was), ...Object.keys(now)])) if (!sameValue(was[id], now[id])) changedKeys.push(keyOf.get(id) ?? id);
          } else {
            for (const [key, value] of Object.entries(after)) {
              if (/At$|^(id|version|fields|sharedState)$/.test(key) || (value !== null && typeof value === 'object')) continue;
              if (!sameValue(before[key], value)) changedKeys.push(key);
            }
          }
          const shown = loggedSeen(record.kind, Object.fromEntries(changedKeys.map((key) => [key, true])), hidden);
          for (const key of changedKeys) {
            if (hidden.has(key) || !Object.hasOwn(shown, key)) continue;
            entries.push({ id: `change:${l.entry_id}:${l.line}:${key}`, type: 'field-change', at: l.at.toISOString(), refId: null, field: key, summary: `${key} changed` });
          }
        }
        if (tagChanges.length) {
          const names = new Map((await tagsByIds(db, place, [...new Set(tagChanges.map((c) => c.id))])).map((tag) => [tag.id, tag.name]));
          for (const c of tagChanges) {
            const name = names.get(c.id);
            if (name === undefined) continue;
            entries.push({ id: `tag:${c.entry}:${c.line}:${c.id}`, type: 'tag', at: c.at.toISOString(), refId: c.id, field: null, summary: `${c.added ? 'Tag added' : 'Tag removed'}: ${name}` });
          }
        }
      }
      const links = await rows<{ conversation_id: string; message_ids: string[] | null }>(
        db,
        'SELECT conversation_id, message_ids FROM conversation_links WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL',
        [place.subAccountId, place.accountId, record.id],
      );
      const conversations = links.map((l) => ({ conversationId: l.conversation_id, messageIds: l.message_ids }));
      for (const entry of await timelineOf(context, place, { record, types, conversations })) {
        const type = TIMELINE_TYPES.find((t) => t === entry.type);
        if (type && types.includes(type)) entries.push({ ...entry, type });
      }
      entries.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
      const offset = Number(input.cursor ?? 0) || 0;
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const page = entries.slice(offset, offset + limit);
      return { entries: page, cursor: offset + limit < entries.length ? String(offset + limit) : null };
    },
  });

  return [create, get, update, remove, timeline];
}

export async function restoreNote(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  const before = await loadNote(db, place, id, true);
  if (!before) return 0;
  const after =
    state === null
      ? await writeNote(db, place, id, before.body, (await databaseNow(db)).toISOString())
      : await writeNote(db, place, id, (state['body'] ?? before.body) as string, (state['deletedAt'] ?? null) as string | null);
  return after.version;
}
