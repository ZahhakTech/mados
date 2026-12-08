// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { WORK_REFERENCE, unchangedSince, type ChangeLine, type JsonObject } from '@mados/outbox';
import { AGENT_BULK_LIMIT, deletes, NeedsPerson, notByAPerson, ROLE_ACTIONS, rightInWords, sameValue, wholeNumber, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { withOtherForms } from '@mados/shared';
import * as z from 'zod';
import { accountRoleAllows, actingUser, dbOf, EXAMPLE_ID, jsonParam, PrincipalRef, findRecords, followOnRecords, forbidden, hiddenKeys, holdBeforeUndo, holdsOwnerRole, Id, invalid, isAdmin, isRecordKind, isStateSnapshot, json, kept, kindHidden, loadFields, loadSmartList, lockKey, loggedSeen, mayDo, notFound, one, type Place, placeOf, recordTool, type RecordInfo, type RecordUndoTarget, requireKindRight, rows, saveStates, seenIds, seesList, seesRecord, type SharedState, tagsByName, type UndoPlace, unseenObjects, hooksOf } from '@mados/record-core';
import { ActivityEntry } from '../schemas.ts';
import { KIND_TOOL_NAMES, UNDO_TOOLS } from './kind-names.ts';
import { restoreSmartList } from './smart-lists.ts';
import type { Records } from '../types.ts';
import { restoreField, restoreFolder } from './fields.ts';
import { fileVersion, restoreFile, restoreFolderSnapshot } from './files.ts';
import { restoreConversationLink, restoreLabel, restoreLink, takeLinkRecords } from './links.ts';
import { restoreNote } from './notes.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

interface UndoOut {
  entryId: string;
  undoOf: string;
  conflicts: { recordId: string; reason: string }[];
}

interface AccountUndoTarget {
  historyKinds?: RecordUndoTarget['historyKinds'];
  lockVersion(db: ClientBase, place: UndoPlace, recordId: string): Promise<number | null>;
  restore(db: ClientBase, place: UndoPlace, recordId: string, state: unknown, was: unknown, context: ToolContext): ReturnType<RecordUndoTarget['restore']>;
  mayUndo?: RecordUndoTarget['mayUndo'];
}

type Restore =(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null) => Promise<number>;

interface ObjectKind {
  table: string;
  restore: Restore;
  settings: boolean;
}

const SNAPSHOT_KEPT = new Set(['id', 'version', 'kind', 'objectId', 'ownerId', 'followerIds', 'tagIds', 'tags', 'fields', 'attached', 'createdAt', 'deletedAt']);

function snapshotWithout(kind: string, value: unknown, hidden: ReadonlySet<string>, hiddenIds: ReadonlySet<string>): unknown {
  if (hidden.size === 0 || typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  if (isRecordKind(kind) || isStateSnapshot(value)) return loggedSeen(kind, value, withOtherForms(hidden), hiddenIds);
  const fields = (value as { fields?: unknown }).fields;
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return value;
  const gone = new Set<string>();
  for (const key of withOtherForms(hidden)) if (!SNAPSHOT_KEPT.has(key)) gone.add(key);
  const top = Object.entries(value).filter(([key]) => !gone.has(key));
  const kept = Object.entries(fields as Record<string, unknown>).filter(([id]) => !hiddenIds.has(id) && !hidden.has(id));
  return { ...Object.fromEntries(top), fields: Object.fromEntries(kept) };
}

const OBJECTS: Readonly<Record<string, ObjectKind>> = {
  'custom-field': { table: 'field_definitions', restore: restoreField, settings: true },
  'field-folder': { table: 'field_folders', restore: restoreFolder, settings: true },
  tag: { table: 'tags', restore: restoreTag, settings: true },
  'link-label': { table: 'link_labels', restore: restoreLabel, settings: true },
  'smart-list': { table: 'smart_lists', restore: restoreSmartList, settings: false },
  note: { table: 'record_notes', restore: restoreNote, settings: false },
  file: { table: 'record_files', restore: restoreFile, settings: false },
  'file-folder': { table: 'record_file_folders', restore: restoreFolderSnapshot, settings: false },
  link: { table: 'record_links', restore: restoreLink, settings: false },
  'conversation-link': { table: 'conversation_links', restore: restoreConversationLink, settings: false },
};

async function restoreTag(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  if (state !== null && (state['deletedAt'] ?? null) === null && typeof state['name'] === 'string') {
    const name = state['name'];
    const clash = (await tagsByName(db, place, [name])).get(name.toLowerCase());
    if (clash && clash.id !== id) throw invalid('entryId', `The tag "${clash.name}" now has that name, so this one cannot come back as "${name}". Rename or delete that tag first.`);
  }
  const row = await one<{ version: string }>(
    db,
    state === null
      ? 'UPDATE tags SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version'
      : `UPDATE tags SET name = $4, color = $5, category = $6, deleted_at = $7, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    state === null
      ? [place.subAccountId, place.accountId, id]
      : [place.subAccountId, place.accountId, id, state['name'], state['color'] ?? null, state['category'] ?? null, state['deletedAt'] ?? null],
  );
  return Number(row?.version ?? 0);
}

async function objectVersion(db: ClientBase, place: Place, kind: ObjectKind, id: string): Promise<number | null> {
  if (kind.table === 'record_files' || kind.table === 'record_file_folders') return fileVersion(db, place, kind.table, id);
  const row = await one<{ version: string }>(db, `SELECT version FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);
  return row ? Number(row.version) : null;
}

interface LineRow {
  action: string;
  line: number;
  record_kind: string;
  record_id: string;
  sub_account_id?: string | null;
  before: JsonObject | null;
  after: JsonObject | null;
  version_after: string;
}

function recordsOf(value: unknown): string[] {
  if (value === null || typeof value !== 'object') return [];
  const v = value as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['recordId', 'fromId', 'toId']) if (typeof v[key] === 'string') out.push(v[key]);
  if (Array.isArray(v['recordIds'])) for (const id of v['recordIds']) if (typeof id === 'string') out.push(id);
  return out;
}

const lineKey = (line: { record_kind: string; record_id: string }) => `${line.record_kind}:${line.record_id}`;

const lastChangedFirst = <L extends { line: number }>(latest: ReadonlyMap<string, L>): L[] => [...latest.values()].sort((a, b) => Number(b.line) - Number(a.line));

interface Writing {
  writers: readonly string[] | null;
  own: boolean;
}

const UNKNOWN: Writing = { writers: null, own: false };

interface Logged extends Writing {
  kind: string;
  id: string;
}

interface WrittenEntry {
  id: string;
  action: string;
  reason: string | null;
  principal_kind: string;
  principal_id: string;
  on_behalf_of: string | null;
}

interface SightCache {
  callable: Map<string, boolean>;
  rights: Map<string, boolean>;
}

const sightCache = (): SightCache => ({ callable: new Map(), rights: new Map() });

const WHOLE_LOG = { module: 'settings', action: 'manage-settings' } as const;

const WHOLE_LOG_ONLY = new Set(['approvals.']);

const GATE_PAGE = 100;
const GATE_PAGES = 10;

const calledIn = (reason: string | null): string[] => /^Called (.+)\.$/.exec(reason ?? '')?.[1]?.split(', ') ?? [];

const ranBy = (entry: { action: string; reason: string | null }): string[] => [entry.action, ...calledIn(entry.reason)].filter((name) => !UNDO_TOOLS.has(name));

function contactsOf(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const v = value as Record<string, unknown>;
  const data = v['data'];
  const nested = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>)['contactId'] : undefined;
  return [v['contactId'], v['contact_id'], nested].filter((id): id is string => typeof id === 'string');
}

function lineRecords(line: { record_kind: string; record_id: string; before: unknown; after: unknown }): string[] {
  const state = isStateSnapshot(line.before) || isStateSnapshot(line.after);
  if (state || !(line.record_kind in OBJECTS)) {
    const named = state || isRecordKind(line.record_kind) ? [] : [...contactsOf(line.after), ...contactsOf(line.before)];
    return [line.record_id, ...recordsOf(line.after), ...recordsOf(line.before), ...named];
  }
  return [...recordsOf(line.after), ...recordsOf(line.before)];
}

function judgedByWriters(kind: string): boolean {
  const hooks = hooksOf(kind);
  return hooks?.readBy === undefined && hooks?.seesObjects === undefined && hooks?.seesLogged === undefined && !isRecordKind(kind) && !(kind in OBJECTS);
}

const ListInputSchema = z.object({
  recordId: Id.optional(),
  principal: jsonParam(PrincipalRef).optional(),
  action: z.string().optional(),
  module: z.string().optional(),
  from: BoundedOffsetInstant.optional(),
  to: BoundedOffsetInstant.optional(),
  wholeAccount: z.boolean().optional(),
  cursor: z.string().optional(),
  limit: wholeNumber().optional(),
});
type ListInput = z.output<typeof ListInputSchema>;

const IN_SCOPE = '(sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) OR (sub_account_id IS NULL AND (SELECT tenancy.sub_account_id()) IS NULL))';
const LINES_IN_SCOPE = '(sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) OR sub_account_id IS NULL)';
const IN_SCOPE_E = '(e.sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) OR (e.sub_account_id IS NULL AND (SELECT tenancy.sub_account_id()) IS NULL))';

const wherever = (line: { sub_account_id?: string | null }): { subAccountId?: null } => (line.sub_account_id === null ? { subAccountId: null } : {});

const WHY_NOT: Record<string, string> = {
  irreversible: 'it was a send, an export, an erasure or another change that cannot be taken back',
  compensatable: 'it can only be corrected, not undone',
};

async function contextIn(context: ToolContext, place: Place): Promise<ToolContext> {
  return { ...context, visibility: await context.visibilityIn(place.subAccountId) };
}

export function activityTools(records: Records): AnyTool[] {
  const undo = recordTool({
    name: 'activity-log.undo',
    title: 'Undo a change',
    description:
      "Undoes one Activity log entry as a new entry. Objects edited since are left as they are and listed as conflicts. Sends, exports and erasures cannot be undone. An entry is undone at most once: undoing it again answers the undo that did it.",
    input: z.object({ entryId: Id }),
    output: z.object({ entryId: Id, undoOf: Id, conflicts: z.array(z.object({ recordId: Id, reason: z.string() })) }),
    tables: ['activity_log', 'record_state', 'record_tags', 'record_followers', 'tags', 'field_definitions', 'smart_lists', 'record_notes', 'record_files', 'record_links'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    scope: 'either',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ entryId: EXAMPLE_ID }],
    handler: (input, context) => undoIn(context, input.entryId, false),
  });
  Object.defineProperty(undo, 'includes', {
    enumerable: true,
    get: (): readonly string[] => [...new Set(Object.values(records.undoTargets).flatMap((target) => target.includes ?? []))].sort(),
  });

  interface UndoneEntry {
    id: string;
    action: string;
    action_class: string;
    sub_account_id: string | null;
    reason: string | null;
    principal_kind: string;
    principal_id: string;
    on_behalf_of: string | null;
  }

  interface Change {
    id: string;
    action: string;
    reason: string | null;
  }

  type Undoing = UndoneEntry & { change: Change };

  async function undoIn(context: ToolContext, entryId: string, asked: boolean): Promise<UndoOut> {
    const db = dbOf(context);
    if (context.tenant.subAccountId === null) return undoAtAccount(context, db, entryId, asked);
    const place = placeOf(context.tenant);
    const entry = await one<UndoneEntry>(
      db,
      `SELECT id, action, action_class, sub_account_id, reason, principal_kind, principal_id, on_behalf_of FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1 AND ${IN_SCOPE}`,
      [entryId],
    );
    if (!entry) throw notFound();
    if (entry.action_class !== 'reversible') throw await notUndoable(context, db, place, entry);
    await lockKey(db, 'activity-log.undo', place.accountId, entry.id);
    const left = leftByUndo(entry);
    const lines = (
      await rows<LineRow>(
        db,
        `SELECT $2::text AS action, line, sub_account_id, record_kind, record_id, before, after, version_after::text AS version_after FROM activity_log_lines
         WHERE account_id = tenancy.account_id() AND entry_id = $1 AND ${LINES_IN_SCOPE} ORDER BY record_kind, record_id, line`,
        [entry.id, entry.action],
      )
    ).filter((line) => !left.has(line.record_kind));
    const conflicts: { recordId: string; reason: string }[] = [];
    const undoing = await requireChangeRights(context, db, entry);
    await requireSight(context, db, place, lines, await writingOfEntry(context, db, entry, lines), sparedKindRights(context, undoing));
    const undoneBy = await one<{ id: string }>(db, 'SELECT id FROM activity_log WHERE account_id = tenancy.account_id() AND undo_of = $1', [entry.id]);
    if (undoneBy) return kept(context, { entryId: undoneBy.id, undoOf: entry.id, conflicts: [] });
    await refuseMergeOutOfOrder(db, place, entry.id, lines);
    if (!asked && (await askProviders(context, db, undoing, lines.map((line) => ({ line, place, at: context }))))) return undoIn(context, entryId, true);
    const reverse = await undoLinesIn(context, db, place, undoing, lines, conflicts, sparedKindRights(context, undoing), ownEntry(context, undoing));
    await requireDeleteRight(context, db, undoing, reverse);
    if (reverse.length === 0) {
      throw invalid('entryId', `Nothing could be undone: ${conflicts.map((c) => c.reason).join(' ') || 'the change left nothing to put back.'}`);
    }
    await checkAfterUndo(context, place, reverse);
    for (const line of reverse) context.activity.change(line);
    context.activity.undoOf(entry.id);
    return { entryId: context.activity.entryId, undoOf: entry.id, conflicts };
  }

  async function askProviders(context: ToolContext, db: ClientBase, entry: Undoing, lines: readonly { line: LineRow; place: Place; at: ToolContext | null }[]): Promise<boolean> {
    const latest = new Map<string, { line: LineRow; place: Place; at: ToolContext | null }>();
    const firsts = new Map<string, LineRow>();
    for (const item of lines) {
      const key = `${item.place.subAccountId ?? ''}:${lineKey(item.line)}`;
      latest.set(key, item);
      if (!firsts.has(key)) firsts.set(key, item.line);
    }
    const work: (() => Promise<void>)[] = [];
    const putBack: ChangeLine[] = [];
    for (const [key, { line, place, at }] of latest) {
      const target = records.undoTargets[line.record_kind];
      if (!target?.provider || line.record_kind in OBJECTS || isStateSnapshot(line.after) || isStateSnapshot(line.before)) continue;
      if (at !== null) {
        if (target.right && !(await mayDo(at, place, target.right.module, target.right.action))) {
          throw forbidden(`Undoing this change needs the right to ${target.right.action} in ${target.right.module}.`);
        }
        await requireOwnerFor(at, db, target, place.subAccountId);
        await target.mayUndo?.(at, place, line.record_id);
      }
      const version = await target.lockVersion(db, place, line.record_id);
      if (!(await unchangedSince(db, line, version, target.historyKinds))) continue;
      const before = firsts.get(key)?.before ?? null;
      const asked = await target.provider(db, place, line.record_id, before, at ?? context);
      if (asked === null) continue;
      work.push(asked);
      putBack.push({ recordKind: line.record_kind, recordId: line.record_id, before: line.after, after: before, versionBefore: version, versionAfter: (version ?? 0) + 1 });
    }
    if (work.length === 0) return false;
    await requireDeleteRight(context, db, entry, putBack);
    if (notByAPerson(context) && context.approved !== true && putBack.filter(deletes).length > AGENT_BULK_LIMIT) {
      throw new NeedsPerson('bulk-delete', `This undo deletes more than ${AGENT_BULK_LIMIT} items, so a person must approve it.`);
    }
    await context.outside(async () => {
      for (const ask of work) await ask();
    }, { again: 'checks-first' });
    return true;
  }

  async function undoLinesIn(context: ToolContext, db: ClientBase, place: Place, undoing: Undoing, lines: LineRow[], conflicts: { recordId: string; reason: string }[], own: boolean, mine: boolean): Promise<ChangeLine[]> {
    await holdBeforeUndo(db, place, lines.map((l) => ({ recordKind: l.record_kind, recordId: l.record_id, before: l.before, after: l.after })));
    await takeLinkRecords(db, place, lines);
    const reverse: ChangeLine[] = [];
    const latest = new Map<string, LineRow>();
    for (const line of lines) latest.set(lineKey(line), line);
    const firsts = new Map<string, LineRow>();
    for (const line of lines) if (!firsts.has(lineKey(line))) firsts.set(lineKey(line), line);

    const couldBeImplicit = (line: { record_kind: string }) =>
      (line.record_kind === 'tag' && undoing.change.action !== 'tags.create') ||
      (line.record_kind === 'link-label' && undoing.change.action !== 'records.link-labels.create');
    const candidates = [...firsts.values()].filter(couldBeImplicit);
    const creations = candidates.length && undoing.id !== undoing.change.id
      ? await rows<Pick<LineRow, 'record_kind' | 'record_id' | 'before'>>(db,
          `SELECT DISTINCT ON (record_kind, record_id) record_kind, record_id, before FROM activity_log_lines
           WHERE account_id = $1 AND sub_account_id = $2 AND entry_id = $3 AND record_id = ANY($4::uuid[])
             AND record_kind IN ('tag', 'link-label') ORDER BY record_kind, record_id, line`,
          [place.accountId, place.subAccountId, undoing.change.id, candidates.map((line) => line.record_id)])
      : candidates;
    const implicitSettings = new Set(creations.filter((line) => line.before === null && couldBeImplicit(line)).map(lineKey));
    const takesSettingAway = (line: LineRow) => implicitSettings.has(lineKey(line)) && firsts.get(lineKey(line))?.before === null;

    const stateLine = (l: LineRow | undefined) => l !== undefined && (isStateSnapshot(l.after) || isStateSnapshot(l.before));
    const shared = [...latest.values()].filter((l) => stateLine(l) && stateLine(firsts.get(lineKey(l))));
    if (shared.length) {
      const found = await findRecords(db, place, shared.map((l) => l.record_id), { lock: true });
      const seen = await seenIds(context, place, found.values());
      if (own) for (const id of await hiddenRecordLines(context, place, shared)) seen.add(id);
      const along = !own && mine ? await followOnLines(db, place, shared, firsts, found) : new Set<string>();
      const changes = [];
      for (const line of shared) {
        const record = found.get(line.record_id);
        const before = firsts.get(lineKey(line))?.before ?? null;
        if (!record || !seen.has(record.id)) {
          conflicts.push({ recordId: line.record_id, reason: 'The Record is gone or you may not see it.' });
          continue;
        }
        if (!(await unchangedSince(db, line, record.version))) {
          conflicts.push({ recordId: line.record_id, reason: `The Record was edited since (version ${record.version}, not ${line.version_after}).` });
          continue;
        }
        if (!isStateSnapshot(before)) {
          conflicts.push({ recordId: line.record_id, reason: 'This change made the Record; delete it instead.' });
          continue;
        }
        if (!own && !along.has(record.id)) await requireKindEdit(context, place, record.kind);
        const state = before as unknown as SharedState;
        changes.push({ record, next: { ownerId: state.ownerId, followerIds: state.followerIds, tagIds: state.tagIds, fields: state.fields, deletedAt: state.deletedAt } });
      }
      const objects = lastChangedFirst(latest).filter((l) => !shared.includes(l));
      for (const element of (await restoreObjects(context, db, place, objects.filter((l) => !takesSettingAway(l)), firsts, conflicts, own, implicitSettings))) reverse.push(element);
      const saved = await saveStates(db, place, changes, (kind) => records.defs(db, place, kind), { owners: false });
      const followed = new Map(saved.map((l) => [l.recordId, l]));
      for (const [i, c] of conflicts.entries()) {
        const line = followed.get(c.recordId);
        if (line === undefined) continue;
        const into = isStateSnapshot(line.after) && line.after.deletedAt !== null;
        conflicts[i] = { recordId: c.recordId, reason: `${c.reason} Its edits since stay, but it went ${into ? 'to the trash' : 'out of the trash'} with the Records this put back, which take it with them.` };
      }
      for (const element of saved) reverse.push(element);
      for (const element of (await restoreObjects(context, db, place, objects.filter((l) => takesSettingAway(l)), firsts, conflicts, own, implicitSettings))) reverse.push(element);
    } else {
      const objects = lastChangedFirst(latest);
      for (const element of (await restoreObjects(context, db, place, objects.filter((l) => !takesSettingAway(l)), firsts, conflicts, own, implicitSettings))) reverse.push(element);
      for (const element of (await restoreObjects(context, db, place, objects.filter((l) => takesSettingAway(l)), firsts, conflicts, own, implicitSettings))) reverse.push(element);
    }
    return reverse.map((line) => ({ ...line, subAccountId: line.subAccountId === null ? null : place.subAccountId }));
  }

  async function undoAtAccount(context: ToolContext, db: ClientBase, entryId: string, asked: boolean): Promise<UndoOut> {
    const accountId = context.tenant.accountId;
    const entry = await one<UndoneEntry>(
      db,
      `SELECT id, action, action_class, sub_account_id, reason, principal_kind, principal_id, on_behalf_of FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1 AND ${IN_SCOPE}`,
      [entryId],
    );
    if (!entry) throw notFound();
    if (entry.sub_account_id !== null) throw invalid('entryId', 'This change was made in a Sub-account; undo it in that Sub-account.');
    if ((await one<{ outside: boolean }>(db, 'SELECT activity_log_lines_outside_scope($1) AS outside', [entry.id]))?.outside !== false) throw notFound();
    if (entry.action_class !== 'reversible') throw await notUndoable(context, db, null, entry);
    if (notByAPerson(context) && context.approved !== true) {
      throw new NeedsPerson('keys-permissions-payments', "Undoing a change to the Account's settings needs a person's approval.");
    }
    const undoing = await requireChangeRights(context, db, entry);
    await lockKey(db, 'activity-log.undo', accountId, entry.id);
    const undoneBy = await one<{ id: string }>(db, 'SELECT id FROM activity_log WHERE account_id = tenancy.account_id() AND undo_of = $1', [entry.id]);
    if (undoneBy) return kept(context, { entryId: undoneBy.id, undoOf: entry.id, conflicts: [] });
    const left = leftByUndo(entry);
    const written = (
      await rows<LineRow & { sub_account_id: string | null }>(
        db,
        `SELECT $2::text AS action, line, sub_account_id, record_kind, record_id, before, after, version_after::text AS version_after FROM activity_log_lines
         WHERE account_id = tenancy.account_id() AND entry_id = $1 AND ${IN_SCOPE} ORDER BY record_kind, record_id, line`,
        [entry.id, entry.action],
      )
    ).filter((line) => !left.has(line.record_kind));
    const places = [...new Set(written.flatMap((line) => (line.sub_account_id === null ? [] : [line.sub_account_id])))];
    const trashed = new Set(
      places.length === 0
        ? []
        : (await rows<{ id: string }>(db, 'SELECT s::text AS id FROM unnest($1::uuid[]) AS s WHERE NOT tenancy.sub_account_live(tenancy.account_id(), s)', [places])).map((row) => row.id),
    );
    const inTrash = (line: LineRow & { sub_account_id: string | null }): boolean => line.sub_account_id !== null && line.record_id !== line.sub_account_id && trashed.has(line.sub_account_id);
    const lines = written.filter((line) => !inTrash(line));
    const byAccount = (line: LineRow & { sub_account_id: string | null }): boolean => {
      const target = records.undoTargets[line.record_kind];
      return target?.account !== undefined && !isStateSnapshot(line.after) && !isStateSnapshot(line.before) && !(line.record_kind in OBJECTS);
    };
    const inSubAccounts = new Map<string, LineRow[]>();
    for (const line of lines) {
      if (line.sub_account_id === null || byAccount(line)) continue;
      inSubAccounts.set(line.sub_account_id, [...(inSubAccounts.get(line.sub_account_id) ?? []), line]);
    }
    const ownLines = lines.filter((line) => line.sub_account_id === null || byAccount(line));
    const writing = await writingOfEntry(context, db, entry, lines);
    if ((await unreadable(context, db, null, ownLines.filter((l) => l.sub_account_id === null).map((l) => ({ kind: l.record_kind, id: l.record_id, ...writing })))).size > 0) throw notFound();
    const backFromAccount = new Map<string, LineRow[]>();
    for (const line of ownLines) if (line.sub_account_id !== null) backFromAccount.set(line.sub_account_id, [...(backFromAccount.get(line.sub_account_id) ?? []), line]);
    for (const [subAccountId, group] of backFromAccount) {
      const place: Place = { subAccountId, accountId };
      await requireSight(await contextIn(context, place), db, place, group, writing, sparedKindRights(context, undoing));
    }
    const latest = new Map<string, LineRow & { sub_account_id: string | null }>();
    const firsts = new Map<string, LineRow>();
    for (const line of ownLines) {
      latest.set(lineKey(line), line);
      if (!firsts.has(lineKey(line))) firsts.set(lineKey(line), line);
    }
    const me = actingUser(context.tenant);
    const ownedByMe = (target: RecordUndoTarget, line: LineRow): boolean =>
      me !== null && target.ownerOf !== undefined && [firsts.get(lineKey(line))?.before ?? null, line.before, line.after].some((state) => state !== null && target.ownerOf?.(state) === me);
    const targets = new Map<string, AccountUndoTarget>();
    for (const line of latest.values()) {
      const target = records.undoTargets[line.record_kind];
      if (!target?.account || !byAccount(line)) continue;
      if (!ownedByMe(target, line) && !(await accountRoleAllows(db, context.tenant, target.account.module, target.account.action))) {
        throw forbidden(`Undoing this change needs the right to ${target.account.action} in ${target.account.module}.`);
      }
      await requireOwnerFor(context, db, target, null);
      targets.set(line.record_kind, target);
    }
    const there = new Map<string, ToolContext>();
    for (const [subAccountId, group] of inSubAccounts) {
      const place: Place = { subAccountId, accountId };
      const inPlace = await contextIn(context, place);
      there.set(subAccountId, inPlace);
      if (!(await mayDo(context, place, 'contacts', 'edit'))) throw forbidden('Undoing this change needs the right to edit in every Sub-account it changed.');
      await requireSight(inPlace, db, place, group, writing, sparedKindRights(context, undoing));
    }
    if (!asked) {
      const own = [...latest.values()].filter((line) => targets.has(line.record_kind)).map((line) => ({ line, place: { accountId, subAccountId: line.sub_account_id } as Place, at: null }));
      const elsewhere = [...inSubAccounts].flatMap(([subAccountId, group]) => group.map((line) => ({ line, place: { subAccountId, accountId }, at: there.get(subAccountId) ?? context })));
      if (await askProviders(context, db, undoing, [...elsewhere, ...own])) return undoIn(context, entryId, true);
    }
    const conflicts: { recordId: string; reason: string }[] = [...new Set(written.filter(inTrash).map((line) => line.record_id))].map((recordId) => ({
      recordId,
      reason: 'Its Sub-account is in the trash, so it stays as it is; restore the Sub-account and undo this there.',
    }));
    const reverse: ChangeLine[] = [];
    const backAtAccount = new Map<string, { recordId: string; was: unknown }[]>();
    for (const [subAccountId, group] of inSubAccounts) {
      for (const element of (await undoLinesIn(there.get(subAccountId) ?? context, db, { subAccountId, accountId }, undoing, group, conflicts, sparedKindRights(context, undoing), ownEntry(context, undoing)))) reverse.push(element);
    }
    for (const line of lastChangedFirst(latest)) {
      const target = targets.get(line.record_kind);
      if (!target) {
        conflicts.push({ recordId: line.record_id, reason: `Changes to ${line.record_kind} cannot be undone at Account scope.` });
        continue;
      }
      const at: UndoPlace = { accountId, subAccountId: line.sub_account_id };
      await target.mayUndo?.(context, at as Place, line.record_id);
      const version = await target.lockVersion(db, at, line.record_id);
      if (!(await unchangedSince(db, line, version, target.historyKinds))) {
        conflicts.push({ recordId: line.record_id, reason: 'It was edited since.' });
        continue;
      }
      const before = firsts.get(lineKey(line))?.before ?? null;
      const restored = await target.restore(db, at, line.record_id, before, undefined, context);
      reverse.push({
        recordKind: line.record_kind,
        recordId: line.record_id,
        subAccountId: line.sub_account_id,
        before: line.after,
        after: before,
        versionBefore: version,
        versionAfter: restored.version,
      });
      for (const also of restored.alsoChanged ?? []) reverse.push({ ...also, subAccountId: also.subAccountId ?? line.sub_account_id });
      const items = backAtAccount.get(line.record_kind) ?? [];
      items.push({ recordId: line.record_id, was: line.after });
      backAtAccount.set(line.record_kind, items);
    }
    await requireDeleteRight(context, db, undoing, reverse);
    if (reverse.length === 0) {
      throw invalid('entryId', `Nothing could be undone: ${conflicts.map((c) => c.reason).join(' ') || 'the change left nothing to put back.'}`);
    }
    const at: UndoPlace = { accountId, subAccountId: null };
    for (const [kind, items] of backAtAccount) await records.undoTargets[kind]?.afterUndo?.(context, at as Place, items);
    for (const line of reverse) context.activity.change(line);
    context.activity.undoOf(entry.id);
    return { entryId: context.activity.entryId, undoOf: entry.id, conflicts };
  }

  async function refuseMergeOutOfOrder(db: ClientBase, place: Place, entryId: string, lines: readonly LineRow[]): Promise<void> {
    const trashed = (state: JsonObject | null) => state !== null && typeof state['deletedAt'] === 'string';
    const live = (state: JsonObject | null) => state !== null && state['deletedAt'] === null;
    const sides = lines.filter((l) => l.before !== null && l.after !== null && 'attached' in l.before && 'attached' in l.after && isRecordKind(l.record_kind));
    for (const merged of sides) {
      const undone = trashed(merged.before) && live(merged.after);
      if (!undone && !(live(merged.before) && trashed(merged.after))) continue;
      const word = `${merged.record_kind.charAt(0).toUpperCase()}${merged.record_kind.slice(1)}`;
      const again = undone ? 'made again' : 'undone';
      for (const keptLine of sides) {
        if (keptLine.record_kind !== merged.record_kind || keptLine.record_id === merged.record_id || !live(keptLine.before) || !live(keptLine.after)) continue;
        const now = (await findRecords(db, place, [keptLine.record_id])).get(keptLine.record_id);
        if (!now || now.deletedAt === null) continue;
        const later = await one<{ entry_id: string }>(
          db,
          `SELECT l.entry_id FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
            WHERE l.account_id = tenancy.account_id() AND l.record_kind = $1 AND l.record_id = $2
              AND l.before ? 'attached' AND l.before ->> 'deletedAt' IS NULL AND l.after ->> 'deletedAt' IS NOT NULL
            ORDER BY e.at DESC, e.id DESC LIMIT 1`,
          [keptLine.record_kind, keptLine.record_id],
        );
        const since = later ? `was merged into another since: undo that merge first (Activity log entry ${later.entry_id})` : 'is in the trash: restore it first';
        throw invalid('entryId', `This merge cannot be ${again} yet: the ${word} it kept ${since}. Nothing was put back.`);
      }
      if (!undone) continue;
      const older = await rows<{ last_id: string }>(
        db,
        `WITH RECURSIVE chain AS (
           SELECT e.id AS merge_id, e.id AS last_id, e.at AS last_at, 0 AS undos
             FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
            WHERE l.account_id = tenancy.account_id() AND l.record_kind = $1 AND l.record_id = $2 AND e.undo_of IS NULL
              AND l.before ? 'attached' AND l.before ->> 'deletedAt' IS NULL AND l.after ->> 'deletedAt' IS NULL
              AND EXISTS (
                SELECT 1 FROM activity_log_lines o
                 WHERE o.account_id = l.account_id AND o.entry_id = l.entry_id AND o.record_kind = l.record_kind AND o.record_id <> l.record_id
                   AND o.before ? 'attached' AND o.before ->> 'deletedAt' IS NULL AND o.after ->> 'deletedAt' IS NOT NULL)
           UNION ALL
           SELECT c.merge_id, u.id, u.at, c.undos + 1 FROM chain c JOIN activity_log u ON u.account_id = tenancy.account_id() AND u.undo_of = c.last_id
         )
         SELECT c.last_id FROM chain c JOIN activity_log mine ON mine.account_id = tenancy.account_id() AND mine.id = $3
          WHERE c.undos % 2 = 1 AND (c.last_at, c.last_id) > (mine.at, mine.id)
            AND NOT EXISTS (SELECT 1 FROM chain n WHERE n.merge_id = c.merge_id AND n.undos > c.undos)
          ORDER BY c.last_at DESC, c.last_id DESC LIMIT 1`,
        [merged.record_kind, merged.record_id, entryId],
      );
      const first = older[0];
      if (first) {
        throw invalid('entryId', `This merge cannot be made again yet: an older merge into the ${word} it merged was undone since: make that merge again first (undo Activity log entry ${first.last_id}). Nothing was put back.`);
      }
    }
  }

  async function checkAfterUndo(context: ToolContext, place: Place, reverse: readonly ChangeLine[]): Promise<void> {
    const byKind = new Map<string, { recordId: string; was: unknown }[]>();
    const sharedIds = reverse.filter((l) => isStateSnapshot(l.after) || isStateSnapshot(l.before)).map((l) => l.recordId);
    const kinds = sharedIds.length ? await findRecords(dbOf(context), place, sharedIds) : new Map<string, { kind: string }>();
    for (const line of reverse) {
      const kind = isStateSnapshot(line.after) || isStateSnapshot(line.before) ? kinds.get(line.recordId)?.kind : line.recordKind;
      if (kind === undefined || !records.undoTargets[kind]?.afterUndo) continue;
      byKind.set(kind, [...(byKind.get(kind) ?? []), { recordId: line.recordId, was: line.before }]);
    }
    for (const [kind, items] of byKind) await records.undoTargets[kind]?.afterUndo?.(context, place, items);
  }

  async function permits(context: ToolContext, db: ClientBase, tool: AnyTool): Promise<boolean> {
    const { module, action: right } = tool.permission;
    if (!records.permissions) {
      return context.tenant.subAccountId === null ? accountRoleAllows(db, context.tenant, module, right) : mayDo(context, placeOf(context.tenant), module, right);
    }
    const decision = await records.permissions.check({
      tenant: context.tenant,
      surface: context.surface,
      tool: { name: tool.name, permission: tool.permission, actionClass: tool.actionClass },
      input: {},
      sensitive: false,
      costEstimate: null,
      approvalId: null,
      operationId: null,
      db,
    });
    return decision.outcome === 'allow';
  }

  async function notUndoable(context: ToolContext, db: ClientBase, place: Place | null, entry: UndoneEntry): Promise<Error> {
    const lines = await rows<{ sub_account_id: string | null; record_kind: string; record_id: string }>(
      db,
      `SELECT sub_account_id, record_kind, record_id FROM activity_log_lines WHERE account_id = tenancy.account_id() AND entry_id = $1 AND ${place === null ? IN_SCOPE : LINES_IN_SCOPE}`,
      [entry.id],
    );
    if (await hidesALine(context, db, place, lines, await writingOfEntry(context, db, entry, lines))) return notFound();
    return invalid('entryId', notUndone(entry));
  }

  async function hidesALine(context: ToolContext, db: ClientBase, place: Place | null, lines: readonly { sub_account_id: string | null; record_kind: string; record_id: string }[], writing: Writing): Promise<boolean> {
    const logged = (group: readonly { record_kind: string; record_id: string }[]): Logged[] => group.map((l) => ({ kind: l.record_kind, id: l.record_id, ...writing }));
    if (place !== null) return (await unreadable(context, db, place, logged(lines))).size > 0;
    const bySubAccount = new Map<string | null, { record_kind: string; record_id: string }[]>();
    for (const line of lines) bySubAccount.set(line.sub_account_id, [...(bySubAccount.get(line.sub_account_id) ?? []), line]);
    for (const [subAccountId, group] of bySubAccount) {
      const at: Place | null = subAccountId === null ? null : { subAccountId, accountId: context.tenant.accountId };
      if ((await unreadable(at === null ? context : await contextIn(context, at), db, at, logged(group))).size > 0) return true;
    }
    return false;
  }

  async function unreadable(context: ToolContext, db: ClientBase, place: Place | null, objects: readonly Logged[], cache: SightCache = sightCache()): Promise<Set<Logged>> {
    const unseen = await unseenObjects(context, place, objects);
    const out = new Set(objects.filter((o) => unseen.has(o.id)));
    const hidden = place === null ? new Set<string>() : await hiddenRecordLines(context, place, objects.map((o) => ({ record_kind: o.kind, record_id: o.id })));
    for (const object of objects) {
      if (out.has(object)) continue;
      if (hidden.has(object.id)) {
        out.add(object);
        continue;
      }
      if (object.kind === 'note' && place !== null) {
        if (!cache.rights.has('notes:view')) cache.rights.set('notes:view', await mayDo(context, place, 'notes', 'view'));
        if (cache.rights.get('notes:view') !== true) {
          out.add(object);
          continue;
        }
      }
      const name = hooksOf(object.kind)?.readBy;
      if (name !== undefined) {
        if (!cache.callable.has(name)) {
          const tool = records.tools[name];
          const wrongScope = tool?.scope === (context.tenant.subAccountId === null ? 'sub-account' : 'account');
          cache.callable.set(name, tool !== undefined && !wrongScope && tool.principals.includes(context.tenant.principal.kind) && (await permits(context, db, tool)));
        }
        if (cache.callable.get(name) !== true) out.add(object);
        continue;
      }
      if (!judgedByWriters(object.kind)) continue;
      if (object.own) continue;
      if (!(await viewsWriters(context, db, place, object.writers, cache.rights, hooksOf(object.kind)?.private === true))) out.add(object);
    }
    return out;
  }

  async function unreadableLines<L extends { entry_id: string; record_kind: string; record_id: string }>(context: ToolContext, db: ClientBase, place: Place | null, lines: readonly L[], writing: ReadonlyMap<string, Writing>): Promise<Set<L>> {
    const objects = lines.map((l) => ({ kind: l.record_kind, id: l.record_id, ...(writing.get(l.entry_id) ?? UNKNOWN) }));
    const hidden = await unreadable(context, db, place, objects);
    return new Set(lines.filter((_, i) => {
      const object = objects[i];
      return object !== undefined && hidden.has(object);
    }));
  }

  async function viewsWriters(context: ToolContext, db: ClientBase, place: Place | null, writers: readonly string[] | null, rights: Map<string, boolean>, whole: boolean): Promise<boolean> {
    if (writers === null || writers.length === 0) return false;
    for (const name of writers) {
      const of = whole ? null : (records.tools[name]?.permission.module ?? builtInModule(name));
      const { module, action } = of === null ? WHOLE_LOG : { module: of, action: 'view' as const };
      const key = `${module}:${action}`;
      let may = rights.get(key);
      if (may === undefined) {
        may = place === null ? await (context.mayDo?.(module, action) ?? accountRoleAllows(db, context.tenant, module, action)) : await mayDo(context, place, module, action);
        rights.set(key, may);
      }
      if (!may) return false;
    }
    return true;
  }

  const builtIns = new Map<string, string | null>();

  function builtInModule(name: string): string | null {
    const known = builtIns.get(name);
    if (known !== undefined) return known;
    const at = name.lastIndexOf('.');
    const namespace = at > 0 ? name.slice(0, at + 1) : null;
    const modules = new Set(namespace === null || WHOLE_LOG_ONLY.has(namespace) ? [] : Object.values(records.tools).filter((tool) => tool.name.startsWith(namespace)).map((tool) => tool.permission.module));
    const module = modules.size === 1 ? ([...modules][0] ?? null) : null;
    builtIns.set(name, module);
    return module;
  }

  async function writersByEntry(db: ClientBase, entries: readonly { id: string; action: string; reason: string | null }[]): Promise<Map<string, string[] | null>> {
    const out = new Map<string, string[] | null>();
    const undos = entries.filter((e) => UNDO_TOOLS.has(e.action));
    for (const e of entries) if (!UNDO_TOOLS.has(e.action)) out.set(e.id, ranBy(e));
    if (undos.length === 0) return out;
    const changes = await rows<{ start: string; action: string; reason: string | null }>(
      db,
      `WITH RECURSIVE chain (start, id, action, reason, undo_of, depth) AS (
         SELECT id, id, action, reason, undo_of, 0 FROM activity_log WHERE account_id = tenancy.account_id() AND id = ANY ($1::uuid[])
         UNION ALL
         SELECT c.start, e.id, e.action, e.reason, e.undo_of, c.depth + 1 FROM chain c JOIN activity_log e ON e.account_id = tenancy.account_id() AND e.id = c.undo_of
          WHERE c.action = ANY ($2::text[]) AND c.depth < 1000)
       SELECT DISTINCT ON (start) start::text AS start, action, reason FROM chain ORDER BY start, depth DESC`,
      [[...new Set(undos.map((e) => e.id))], [...UNDO_TOOLS]],
    );
    const byStart = new Map(changes.map((c) => [c.start, c]));
    for (const e of undos) {
      const change = byStart.get(e.id);
      out.set(e.id, change === undefined || UNDO_TOOLS.has(change.action) ? null : [...new Set([...ranBy(change), ...ranBy(e)])]);
    }
    return out;
  }

  async function writingOf(context: ToolContext, db: ClientBase, entries: readonly WrittenEntry[], lines: readonly { entry_id: string; record_kind: string }[]): Promise<Map<string, Writing>> {
    const judged = new Set(lines.filter((l) => judgedByWriters(l.record_kind)).map((l) => l.entry_id));
    const own = new Set(entries.filter((e) => ownEntry(context, e)).map((e) => e.id));
    const writers = await writersByEntry(db, entries.filter((e) => judged.has(e.id) && !own.has(e.id)));
    return new Map(entries.map((e) => [e.id, { writers: writers.get(e.id) ?? null, own: own.has(e.id) }]));
  }

  async function writingOfEntry(context: ToolContext, db: ClientBase, entry: WrittenEntry, lines: readonly { record_kind: string }[]): Promise<Writing> {
    return (await writingOf(context, db, [entry], lines.map((l) => ({ entry_id: entry.id, record_kind: l.record_kind })))).get(entry.id) ?? UNKNOWN;
  }

  function notUndone(entry: { action: string; action_class: string; reason: string | null }): string {
    const called = calledIn(entry.reason);
    const words = (name: string) => {
      const tool = records.tools[name];
      return tool !== undefined && 'none' in tool.undo ? { cls: tool.actionClass, none: tool.undo.none } : null;
    };
    const chain = [entry.action, ...called].map(words).filter((w) => w !== null);
    const own = chain.find((w) => w.cls === entry.action_class) ?? words(entry.action);
    const others = chain.filter((w) => w !== own && w.cls !== 'read' && w.cls !== 'reversible').map((w) => w.none);
    const said = [...new Set([...(own ? [own.none] : []), ...others])];
    return `This change cannot be undone: ${WHY_NOT[entry.action_class] ?? 'it is not reversible'}.${said.map((none) => ` ${none}`).join('')}`;
  }

  function leftByUndo(entry: { action: string; reason: string | null }): Set<string> {
    const kinds = new Set<string>([WORK_REFERENCE]);
    for (const name of [entry.action, ...calledIn(entry.reason)]) {
      const undo = records.tools[name]?.undo;
      if (undo !== undefined && 'none' in undo) for (const kind of undo.leaves ?? []) kinds.add(kind);
    }
    return kinds;
  }

  async function changeOf(db: ClientBase, entry: Change): Promise<Change> {
    if (!UNDO_TOOLS.has(entry.action)) return entry;
    const found = await one<Change>(
      db,
      `WITH RECURSIVE chain (id, action, reason, undo_of, depth) AS (
         SELECT id, action, reason, undo_of, 0 FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1
         UNION ALL
         SELECT e.id, e.action, e.reason, e.undo_of, c.depth + 1 FROM chain c JOIN activity_log e ON e.account_id = tenancy.account_id() AND e.id = c.undo_of
          WHERE c.action = ANY ($2::text[]) AND c.depth < 1000)
       SELECT id, action, reason FROM chain ORDER BY depth DESC LIMIT 1`,
      [entry.id, [...UNDO_TOOLS]],
    );
    if (!found || UNDO_TOOLS.has(found.action)) throw notFound();
    return found;
  }

  async function requireChangeRights(context: ToolContext, db: ClientBase, entry: UndoneEntry): Promise<Undoing> {
    const change = await changeOf(db, entry);
    await requireWriterRight(context, db, change);
    await requireNeededRights(context, db, [...new Set([entry.id, change.id])]);
    return { ...entry, change };
  }

  async function requireNeededRights(context: ToolContext, db: ClientBase, entryIds: readonly string[]): Promise<void> {
    const needs = await rows<{ module: string | null; action: string | null; sub_account_id: string | null }>(
      db,
      `SELECT DISTINCT n ->> 'module' AS module, n ->> 'action' AS action, n ->> 'subAccountId' AS sub_account_id
         FROM activity_log_lines l CROSS JOIN LATERAL jsonb_array_elements(l.needs) AS n
        WHERE l.account_id = tenancy.account_id() AND l.entry_id = ANY ($1::uuid[]) AND jsonb_typeof(l.needs) = 'array'
        ORDER BY 1, 2, 3`,
      [entryIds],
    );
    for (const need of needs) {
      const action = ROLE_ACTIONS.find((known) => known === need.action);
      if (need.module === null || action === undefined) throw forbidden('Undoing this change needs a right your Role cannot be checked for.');
      const allowed =
        need.sub_account_id === null
          ? await accountRoleAllows(db, context.tenant, need.module, action)
          : await mayDo(context, { accountId: context.tenant.accountId, subAccountId: need.sub_account_id }, need.module, action);
      if (!allowed) throw forbidden(`Undoing this change needs what it needed: your Role does not allow you to ${rightInWords(need.module, action)}.`);
      context.activity.needed({ module: need.module, action, subAccountId: need.sub_account_id });
    }
  }

  async function requireWriterRight(context: ToolContext, db: ClientBase, change: { action: string; reason: string | null }): Promise<void> {
    if (context.authorizeChange) {
      await context.authorizeChange([change.action, ...calledIn(change.reason)]);
      return;
    }
    const tool = records.tools[change.action];
    if (!tool) return;
    const { module, action: right } = tool.permission;
    if (!(await permits(context, db, tool))) throw forbidden(`Undoing this change needs what ${tool.name} needs: the right to ${right} in ${module}.`);
    if (tool.sensitive !== false && notByAPerson(context) && context.approved !== true) {
      throw new NeedsPerson(tool.sensitive.kind, `Undoing ${tool.name} needs a person's approval, as the change did.`);
    }
  }

  async function requireOwnerFor(context: ToolContext, db: ClientBase, target: RecordUndoTarget, subAccountId: string | null): Promise<void> {
    if (!target.owner) return;
    if (await holdsOwnerRole(db, context.tenant)) return;
    if (subAccountId !== null && (await holdsOwnerRole(db, context.tenant, subAccountId))) return;
    throw forbidden('Only an Owner makes this change, so only an Owner undoes it, whatever their Role allows.');
  }

  async function requireSight(context: ToolContext, db: ClientBase, place: Place, lines: LineRow[], writing: Writing, spared = false): Promise<void> {
    const putBack = spared ? await hiddenRecordLines(context, place, lines) : new Set<string>();
    const ids = [...new Set(lines.flatMap(lineRecords))];
    const found = await findRecords(db, place, ids);
    const seen = await seenIds(context, place, found.values());
    for (const record of found.values()) if (!seen.has(record.id) && !putBack.has(record.id)) throw notFound();
    const judged = lines.filter((l) => !putBack.has(l.record_id));
    if ((await unreadable(context, db, place, judged.map((l) => ({ kind: l.record_kind, id: l.record_id, ...writing })))).size > 0) throw notFound();
    const me = actingUser(context.tenant);
    let admin: boolean | null = null;
    for (const line of lines) {
      if (line.record_kind !== 'smart-list') continue;
      const list = await loadSmartList(db, place, line.record_id);
      if (!list || list.ownerId === me) continue;
      admin ??= await isAdmin(context, place);
      if (admin) continue;
      if (seesList(list, me)) throw forbidden('Only the User who saved this smart list, or an Admin, may change it.');
      throw notFound();
    }
  }

  async function hiddenRecordLines(context: ToolContext, place: Place, lines: readonly { record_kind: string; record_id: string }[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const line of lines) if (isRecordKind(line.record_kind) && (await kindHidden(context, place, line.record_kind))) out.add(line.record_id);
    return out;
  }

  function parentsFirst(lines: readonly LineRow[]): LineRow[] {
    const depth = new Map<string, number>();
    const depthOf = (kind: string, seen: readonly string[]): number => {
      const known = depth.get(kind);
      if (known !== undefined) return known;
      const parents = (records.undoTargets[kind]?.after ?? []).filter((parent) => !seen.includes(parent));
      const value = parents.length === 0 ? 0 : 1 + parents.map((parent) => depthOf(parent, [...seen, kind])).reduce((m, v) => Math.max(m, v), -Infinity);
      depth.set(kind, value);
      return value;
    };
    return [...lines].sort((a, b) => depthOf(a.record_kind, []) - depthOf(b.record_kind, []));
  }

  function ownEntry(context: ToolContext, entry: Pick<UndoneEntry, 'principal_kind' | 'principal_id' | 'on_behalf_of'>): boolean {
    const { principal } = context.tenant;
    return entry.principal_kind === principal.kind && entry.principal_id === principal.id && (entry.on_behalf_of ?? undefined) === principal.onBehalfOf;
  }

  function sparedKindRights(context: ToolContext, entry: Undoing): boolean {
    const action = entry.change.action;
    return ownEntry(context, entry) && action !== 'records.bulk.start' && !KIND_TOOL_NAMES.has(action);
  }

  async function requireKindEdit(context: ToolContext, place: Place, kind: string): Promise<void> {
    await requireKindRight(context, place, kind, 'edit', (context.via?.length ?? 0) > 0 ? '' : 'contacts');
  }

  async function followOnLines(db: ClientBase, place: Place, shared: readonly LineRow[], firsts: ReadonlyMap<string, LineRow>, found: ReadonlyMap<string, RecordInfo>): Promise<Set<string>> {
    const byKind = new Map<string, string[]>();
    for (const record of found.values()) byKind.set(record.kind, [...(byKind.get(record.kind) ?? []), record.id]);
    const named = new Set<string>();
    if (byKind.size < 2) return named;
    for (const [kind, ids] of byKind) {
      for (const id of await followOnRecords(db, place, kind, ids)) if (found.get(id) !== undefined && found.get(id)?.kind !== kind) named.add(id);
    }
    const people = (value: unknown) => (isStateSnapshot(value) ? { ...value, ownerId: null, followerIds: [] } : null);
    const peopleOnly = (line: LineRow) => {
      const before = people(firsts.get(lineKey(line))?.before);
      return before !== null && sameValue(before, people(line.after));
    };
    return new Set(shared.filter((line) => named.has(line.record_id) && peopleOnly(line)).map((line) => line.record_id));
  }

  async function requireDeleteRight(context: ToolContext, db: ClientBase, entry: Undoing, reverse: readonly ChangeLine[]): Promise<void> {
    const module = records.tools[entry.change.action]?.permission.module;
    if (module === undefined || !reverse.some(deletes)) return;
    if (ownEntry(context, entry)) return;
    const allowed = context.tenant.subAccountId === null ? await accountRoleAllows(db, context.tenant, module, 'delete') : await mayDo(context, placeOf(context.tenant), module, 'delete');
    if (!allowed) throw forbidden(`Undoing this change deletes, so it needs the right to delete in ${module}.`);
  }

  async function restoreObjects(context: ToolContext, db: ClientBase, place: Place, lines: LineRow[], firsts: Map<string, LineRow>, conflicts: { recordId: string; reason: string }[], own: boolean, implicitSettings: ReadonlySet<string>): Promise<ChangeLine[]> {
    const out: ChangeLine[] = [];
    const unguarded = own ? [] : lines.filter((line) => !OBJECTS[line.record_kind] && records.undoTargets[line.record_kind] !== undefined && !records.undoTargets[line.record_kind]?.right);
    if (unguarded.length) {
      const kinds = new Set([...(await findRecords(db, place, [...new Set(unguarded.map((line) => line.record_id))])).values()].map((record) => record.kind));
      for (const kind of kinds) await requireKindEdit(context, place, kind);
    }
    const unseen = await hiddenRecordLines(context, place, lines);
    const many = new Map<string, LineRow[]>();
    for (const line of parentsFirst(lines)) {
      const kind = OBJECTS[line.record_kind];
      const before = firsts.get(lineKey(line))?.before ?? null;
      if (!kind) {
        const target = records.undoTargets[line.record_kind];
        if (!target) {
          conflicts.push({ recordId: line.record_id, reason: `Changes to ${line.record_kind} cannot be undone here.` });
          continue;
        }
        if (!own && target.right && !(await mayDo(context, place, target.right.module, target.right.action))) {
          throw forbidden(`Undoing this change needs the right to ${target.right.action} in ${target.right.module}.`);
        }
        await requireOwnerFor(context, db, target, place.subAccountId);
        await target.mayUndo?.(context, place, line.record_id);
        if (target.lockVersions && target.restoreMany) {
          many.set(line.record_kind, [...(many.get(line.record_kind) ?? []), line]);
          continue;
        }
        const version = await target.lockVersion(db, place, line.record_id);
        const stands = target.judgesItself === true && version !== null ? true : await unchangedSince(db, line, version, target.historyKinds);
        if (!stands) {
          const now = target.describe && !unseen.has(line.record_id) ? await target.describe(db, place, line.record_id, context.visibility) : '';
          conflicts.push({ recordId: line.record_id, reason: `It was edited since${now ? `; ${now}` : ''}.` });
          continue;
        }
        const restored = await target.restore(db, place, line.record_id, before, line.after, context);
        const put = restored.put ?? { before: line.after, after: before };
        out.push({ recordKind: line.record_kind, recordId: line.record_id, ...wherever(line), before: put.before, after: put.after, versionBefore: version, versionAfter: restored.version });
        for (const element of (restored.alsoChanged ?? [])) out.push(element);
        continue;
      }
      const madeByChange = implicitSettings.has(lineKey(line));
      if (kind.settings && !madeByChange && !(await mayDo(context, place, 'contacts', 'manage-settings'))) {
        throw forbidden('Undoing this change needs the right to manage settings.');
      }
      if (line.record_kind === 'link-label' && before === null && madeByChange) {
        const used = await one(db, 'SELECT 1 FROM record_links WHERE sub_account_id = $1 AND account_id = $2 AND label_id = $3 AND deleted_at IS NULL LIMIT 1', [place.subAccountId, place.accountId, line.record_id]);
        if (used) {
          conflicts.push({ recordId: line.record_id, reason: 'The label still links Records linked since, so it stays.' });
          continue;
        }
      }
      if (line.record_kind === 'tag' && before === null) {
        const carried = await one(db, 'SELECT 1 FROM record_tags WHERE sub_account_id = $1 AND account_id = $2 AND tag_id = $3 LIMIT 1', [place.subAccountId, place.accountId, line.record_id]);
        if (carried) {
          conflicts.push({ recordId: line.record_id, reason: 'The tag is still on a Record that was edited since, so it stays.' });
          continue;
        }
      }
      const version = await objectVersion(db, place, kind, line.record_id);
      if (version === null || !(await unchangedSince(db, line, version))) {
        const now = await one<Record<string, unknown>>(db, `SELECT * FROM ${kind.table} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, line.record_id]);
        const name = now?.['name'] ?? now?.['body'];
        conflicts.push({ recordId: line.record_id, reason: `It was edited since${typeof name === 'string' ? `; it is now "${name}"` : ''}.` });
        continue;
      }
      const restored = await kind.restore(db, place, line.record_id, before);
      out.push({ recordKind: line.record_kind, recordId: line.record_id, before: line.after, after: before === null ? null : json(before), versionBefore: version, versionAfter: restored });
    }
    for (const [recordKind, list] of many) {
      const target = records.undoTargets[recordKind];
      if (!target?.lockVersions || !target.restoreMany) continue;
      const versions = await target.lockVersions(db, place, list.map((l) => l.record_id));
      const ready: { line: LineRow; version: number }[] = [];
      for (const line of list) {
        const version = versions.get(line.record_id);
        if (version === undefined || !(await unchangedSince(db, line, version, target.historyKinds))) {
          const now = version !== undefined && target.describe && !unseen.has(line.record_id) ? await target.describe(db, place, line.record_id, context.visibility) : '';
          conflicts.push({ recordId: line.record_id, reason: `It was edited since${now ? `; ${now}` : ''}.` });
          continue;
        }
        ready.push({ line, version });
      }
      const restored = await target.restoreMany(db, place, ready.map(({ line }) => ({ recordId: line.record_id, state: firsts.get(lineKey(line))?.before ?? null, was: line.after })));
      for (const { line, version } of ready) {
        const before = firsts.get(lineKey(line))?.before ?? null;
        const got = restored.get(line.record_id);
        const put = typeof got === 'object' ? got.put : undefined;
        const versionAfter = typeof got === 'object' ? got.version : (got ?? version + 1);
        out.push({ recordKind, recordId: line.record_id, ...wherever(line), before: put ? put.before : line.after, after: put ? put.after : before, versionBefore: version, versionAfter });
      }
    }
    return out;
  }

  type ListLine = { entry_id: string; sub_account_id: string | null; record_kind: string; record_id: string; before: unknown; after: unknown };
  type EntryRow = {
    id: string;
    at: Date;
    action: string;
    action_class: 'reversible' | 'compensatable' | 'irreversible';
    principal_kind: string;
    principal_id: string;
    on_behalf_of: string | null;
    undo_of: string | null;
    reason: string | null;
    sub_account_id: string | null;
  };

  async function viewIn(context: ToolContext, db: ClientBase, place: Place, lines: readonly ListLine[], writing: ReadonlyMap<string, Writing>) {
    const defs = await loadFields(db, place, null, { deleted: true });
    const hiddenKeySet = hiddenKeys(defs, context.visibility);
    const hiddenIds = new Set(defs.filter((d) => hiddenKeySet.has(d.key)).map((d) => d.id));
    const strip = (kind: string, value: unknown): unknown => snapshotWithout(kind, value, hiddenKeySet, hiddenIds);
    const inHiddenField = (value: unknown): boolean => {
      const fieldId = (value as { fieldId?: unknown } | null)?.fieldId;
      return typeof fieldId === 'string' && hiddenIds.has(fieldId);
    };
    const about = await findRecords(db, place, [...new Set(lines.flatMap(lineRecords))]);
    const seen = await seenIds(context, place, about.values());
    const unseen = new Set([...about.values()].filter((r) => !seen.has(r.id)).map((r) => r.id));
    const hiddenLines = await unreadableLines(context, db, place, lines, writing);
    const me = actingUser(context.tenant);
    const admin = lines.some((l) => l.record_kind === 'smart-list') ? await isAdmin(context, place) : true;
    const listSeen = new Map<string, boolean>();
    for (const l of lines) {
      if (l.record_kind !== 'smart-list' || admin || listSeen.has(l.record_id)) continue;
      const current = await loadSmartList(db, place, l.record_id);
      listSeen.set(l.record_id, current !== null && (current.ownerId === me || seesList(current, me)));
    }
    const shows = (l: ListLine): boolean => {
      if (lineRecords(l).some((id) => unseen.has(id))) return false;
      if (hiddenLines.has(l)) return false;
      if (l.record_kind === 'smart-list' && listSeen.get(l.record_id) === false) return false;
      if (l.record_kind === 'custom-field' && hiddenIds.has(l.record_id)) return false;
      if (inHiddenField(l.before) || inHiddenField(l.after)) return false;
      if (l.record_kind === 'bulk-job' && hiddenKeySet.size > 0) {
        const field = (v: unknown) => ((v as { action?: { field?: unknown } } | null)?.action?.field ?? null);
        if ([field(l.before), field(l.after)].some((f) => typeof f === 'string' && hiddenKeySet.has(f))) return false;
      }
      return true;
    };
    const shownAs = new Map<ListLine, { before: unknown; after: unknown }>();
    for (const l of lines) {
      const as = hooksOf(l.record_kind)?.loggedAs;
      if (as === undefined || !shows(l)) continue;
      shownAs.set(l, { before: await as(context, place, strip(l.record_kind, l.before), hiddenKeySet), after: await as(context, place, strip(l.record_kind, l.after), hiddenKeySet) });
    }
    const lineOut = (l: ListLine): { before: unknown; after: unknown } => shownAs.get(l) ?? { before: strip(l.record_kind, l.before), after: strip(l.record_kind, l.after) };
    return { shows, lineOut };
  }

  function pageOut(page: readonly EntryRow[], lines: readonly ListLine[], view: (l: ListLine) => { shows: boolean; before: unknown; after: unknown }, withPlace: boolean) {
    return page
      .map((e) => {
        const all = lines.filter((l) => l.entry_id === e.id);
        return {
          entry: e,
          had: all.length,
          lines: all
            .filter((l) => view(l).shows)
            .map((l) => {
              const { before, after } = view(l);
              return { recordKind: l.record_kind, recordId: l.record_id, before, after };
            })
            .filter((l) => !sameValue(l.before, l.after) || l.before === null),
        };
      })
      .filter((x) => x.had === 0 || x.lines.length > 0)
      .map(({ entry: e, lines: shown }) => ({
        id: e.id,
        at: e.at.toISOString(),
        action: e.action,
        actionClass: e.action_class,
        principal: { kind: e.principal_kind, id: e.principal_id },
        onBehalfOf: e.on_behalf_of,
        undoOf: e.undo_of,
        ...(withPlace ? { subAccountId: e.sub_account_id } : {}),
        lines: shown,
      }));
  }

  function entryFilters(input: ListInput, next: number): { sql: string; params: unknown[] } {
    if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) {
      throw invalid('to', `The end date ${input.to.slice(0, 10)} is before the start date ${input.from.slice(0, 10)}.`);
    }
    const params: unknown[] = [];
    const p = (value: unknown) => {
      params.push(value);
      return `$${next + params.length - 1}`;
    };
    const parts: string[] = [];
    if (input.principal !== undefined) parts.push(`e.principal_kind = ${p(input.principal.kind)} AND e.principal_id = ${p(input.principal.id)}`);
    if (input.action !== undefined) parts.push(`e.action = ${p(input.action)}`);
    if (input.module !== undefined) parts.push(`split_part(e.action, '.', 1) = ${p(input.module)}`);
    if (input.from !== undefined) parts.push(`e.at >= ${p(input.from)}::timestamptz`);
    if (input.to !== undefined) parts.push(`e.at <= ${p(input.to)}::timestamptz`);
    return { sql: parts.map((part) => ` AND ${part}`).join(''), params };
  }

  async function requireWholeLog(context: ToolContext, place: Place | null): Promise<void> {
    const allowed =
      place === null
        ? await (context.mayDo?.('settings', 'manage-settings') ?? accountRoleAllows(dbOf(context), context.tenant, 'settings', 'manage-settings'))
        : await mayDo(context, place, 'settings', 'manage-settings');
    if (!allowed) throw forbidden("Reading the whole Activity log needs manage-settings in Settings; a Record's own history needs only view of it.");
  }

  async function readsLogged(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<boolean> {
    const cache = sightCache();
    let after: { id: string; kind: string } | null = null;
    for (let page = 0; page < GATE_PAGES; page++) {
      const logged: (WrittenEntry & { record_kind: string })[] = await rows<WrittenEntry & { record_kind: string }>(
        db,
        `SELECT DISTINCT e.id, l.record_kind, e.action, e.reason, e.principal_kind, e.principal_id, e.on_behalf_of
           FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
          WHERE l.account_id = $1 AND (l.sub_account_id = $2 OR l.sub_account_id IS NULL) AND l.record_id = $3
            AND ($4::uuid IS NULL OR (e.id, l.record_kind) < ($4::uuid, $5::text))
          ORDER BY e.id DESC, l.record_kind DESC LIMIT ${GATE_PAGE}`,
        [place.accountId, place.subAccountId, id, after?.id ?? null, after?.kind ?? null],
      );
      const writing = await writingOf(context, db, logged, logged.map((l) => ({ entry_id: l.id, record_kind: l.record_kind })));
      const objects = logged.map((l) => ({ kind: l.record_kind, id, ...(writing.get(l.id) ?? UNKNOWN) }));
      if ((await unreadable(context, db, place, objects, cache)).size < objects.length) return true;
      const last = logged.at(-1);
      if (last === undefined || logged.length < GATE_PAGE) return false;
      after = { id: last.id, kind: last.record_kind };
    }
    return false;
  }

  async function listAtAccount(context: ToolContext, db: ClientBase, input: ListInput) {
    const where = input.wholeAccount === true ? IN_SCOPE_E : 'e.sub_account_id IS NULL';
    const recordId = input.recordId ?? null;
    if (recordId === null) await requireWholeLog(context, null);
    const filters = entryFilters(input, 4);
    if (recordId !== null) {
      const logged = await one(
        db,
        `SELECT 1 FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
         WHERE e.account_id = tenancy.account_id() AND ${where} AND l.record_id = $1 LIMIT 1`,
        [recordId],
      );
      if (!logged) throw notFound();
    }
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const offset = Number(input.cursor ?? 0) || 0;
    const found = await rows<EntryRow>(
      db,
      `SELECT e.id, e.at, e.action, e.action_class, e.principal_kind, e.principal_id, e.on_behalf_of, e.undo_of, e.reason, e.sub_account_id FROM activity_log e
       WHERE e.account_id = tenancy.account_id() AND ${where}
         AND ($1::uuid IS NULL OR EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1))${filters.sql}
       ORDER BY e.at DESC, e.id DESC LIMIT $2 OFFSET $3`,
      [recordId, limit + 1, offset, ...filters.params],
    );
    const page = found.slice(0, limit);
    const lines = await rows<ListLine>(
      db,
      `SELECT entry_id, sub_account_id, record_kind, record_id, before, after FROM activity_log_lines
       WHERE account_id = tenancy.account_id() AND entry_id = ANY ($1::uuid[]) AND ${IN_SCOPE}
         AND ($2::uuid IS NULL OR record_id = $2) ORDER BY entry_id, line`,
      [page.map((e) => e.id), recordId],
    );
    const writing = await writingOf(context, db, page, lines);
    const views = new Map<string, Awaited<ReturnType<typeof viewIn>>>();
    for (const sub of new Set(lines.map((l) => l.sub_account_id))) {
      if (sub === null) continue;
      const place: Place = { subAccountId: sub, accountId: context.tenant.accountId };
      views.set(sub, await viewIn(await contextIn(context, place), db, place, lines.filter((l) => l.sub_account_id === sub), writing));
    }
    const ownLines = lines.filter((l) => l.sub_account_id === null);
    const unreadOwn = await unreadableLines(context, db, null, ownLines, writing);
    const ownAs = new Map<ListLine, { before: unknown; after: unknown }>();
    for (const l of ownLines) {
      const as = hooksOf(l.record_kind)?.accountLoggedAs;
      if (as !== undefined && !unreadOwn.has(l)) ownAs.set(l, { before: await as(context, l.before), after: await as(context, l.after) });
    }
    const view = (l: ListLine) => {
      const v = l.sub_account_id === null ? undefined : views.get(l.sub_account_id);
      return v ? { shows: v.shows(l), ...v.lineOut(l) } : { shows: !unreadOwn.has(l), ...(ownAs.get(l) ?? { before: l.before, after: l.after }) };
    };
    return { entries: pageOut(page, lines, view, true), cursor: found.length > limit ? String(offset + limit) : null };
  }

  const list = recordTool({
    name: 'activity-log.list',
    title: 'Read the Activity log',
    description:
      "Who changed what and when, newest first, for one Record or object or the whole Sub-account, optionally only one principal's (principal), one action or module's, or a period (from, to). From Account scope, the Account's own entries, or with wholeAccount those of every Sub-account in reach too. A Record's own history needs view of it; the whole log needs manage-settings in Settings. Values of fields the caller's Role hides are left out.",
    input: ListInputSchema,
    output: z.object({ entries: z.array(ActivityEntry), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'either',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (context.tenant.subAccountId === null) return listAtAccount(context, db, input);
      const place = placeOf(context.tenant);
      if (input.recordId === undefined) await requireWholeLog(context, place);
      const filters = entryFilters(input, 6);
      if (input.recordId !== undefined) {
        const record = (await findRecords(db, place, [input.recordId])).get(input.recordId);
        if (record && !(await seesRecord(context, place, record))) throw notFound();
        if (!record && !(await readsLogged(context, db, place, input.recordId))) throw notFound();
      }
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const offset = Number(input.cursor ?? 0) || 0;
      const found = await rows<EntryRow>(
        db,
        `SELECT e.id, e.at, e.action, e.action_class, e.principal_kind, e.principal_id, e.on_behalf_of, e.undo_of, e.reason, e.sub_account_id FROM activity_log e
         WHERE e.account_id = $1
           AND (e.sub_account_id = $2
             -- An Account-level entry that changed something here: its lines here only.
             OR (e.sub_account_id IS NULL AND e.id IN (SELECT w.entry_id FROM activity_log_lines w WHERE w.account_id = $1 AND w.sub_account_id = $2)))
           AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $3))${filters.sql}
         ORDER BY e.at DESC, e.id DESC LIMIT $4 OFFSET $5`,
        [place.accountId, place.subAccountId, input.recordId ?? null, limit + 1, offset, ...filters.params],
      );
      const page = found.slice(0, limit);
      const lines = await rows<ListLine>(
        db,
        `SELECT entry_id, sub_account_id, record_kind, record_id, before, after FROM activity_log_lines WHERE account_id = $1 AND entry_id = ANY ($2::uuid[])
           AND ($3::uuid IS NULL OR record_id = $3) ORDER BY entry_id, line`,
        [place.accountId, page.map((e) => e.id), input.recordId ?? null],
      );
      const seen = await viewIn(context, db, place, lines, await writingOf(context, db, page, lines));
      return {
        entries: pageOut(page, lines, (l) => ({ shows: seen.shows(l), ...seen.lineOut(l) }), false),
        cursor: found.length > limit ? String(offset + limit) : null,
      };
    },
  });

  return [undo, list];
}
