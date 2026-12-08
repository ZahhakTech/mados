// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessEventInput, ChangeLine } from '@mados/outbox';
import { withOtherForms } from '@mados/shared';
import { isRecordVisible, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { mayDo } from './access.ts';
import type { Filter, QueryOptions } from './filter.ts';
import { KINDS, resolveKind } from './kinds.ts';
import type { RecordInfo } from './state.ts';
import type { Place } from './util.ts';

export interface TrashMove {
  id: string;
  kind: string;
  was: string | null;
  deletedAt: string | null;
}

export interface RecordMerge {
  kind: string;
  keptId: string;
  mergedId: string;
  keptOwnerId?: string | null;
}

export interface OwnerChange {
  id: string;
  kind: string;
  was: string | null;
  ownerId: string | null;
}

export interface OwnerFollowOn {
  id: string;
  ownerId?: string | null;
  addFollowers?: readonly string[];
}

export interface MergeCheck {
  moves?: Readonly<Record<string, number>>;
  blockers?: readonly string[];
}

export interface TimelineEntry {
  id: string;
  type: string;
  at: string;
  refId: string | null;
  field: string | null;
  summary: string;
}

export interface TimelineSubject {
  record: RecordInfo;
  types: readonly string[];
  conversations: readonly { conversationId: string; messageIds: readonly string[] | null }[];
}

export interface UndoLine {
  recordKind: string;
  recordId: string;
  before: unknown;
  after: unknown;
}

export interface DefinedField {
  field: string;
  column?: string;
  noun: string;
  next: string;
  rules: ReadonlyMap<string, Filter>;
  gone?: ReadonlySet<string>;
}

export interface LinkTarget {
  id: string;
  parts: readonly string[];
}

export interface KindHooks {
  sees?: (context: ToolContext, place: Place, records: readonly RecordInfo[]) => Promise<Set<string>>;
  query?: (context: ToolContext, place: Place) => Promise<Pick<QueryOptions, 'where' | 'owned'>>;
  followers?: (db: ClientBase, place: Place, moved: readonly TrashMove[]) => Promise<{ id: string; deletedAt: string | null }[]>;
  ownerChanged?: (db: ClientBase, place: Place, changes: readonly OwnerChange[]) => Promise<OwnerFollowOn[]>;
  ownerPartners?: (db: ClientBase, place: Place, ids: readonly string[]) => Promise<string[]>;
  followOnsOf?: (db: ClientBase, place: Place, ids: readonly string[]) => Promise<Set<string>>;
  merged?: (context: ToolContext, place: Place, merge: RecordMerge) => Promise<void>;
  mergeCheck?: (context: ToolContext, place: Place, merge: RecordMerge) => Promise<MergeCheck>;
  beforeUndoLock?: (db: ClientBase, place: Place, lines: readonly UndoLine[]) => Promise<void>;
  bulk?: KindBulk;
  seesObjects?: (context: ToolContext, place: Place, ids: readonly string[]) => Promise<Set<string>>;
  readBy?: string;
  private?: true;
  hiddenWith?: string;
  seesLogged?: (context: ToolContext, ids: readonly string[]) => Promise<Set<string>>;
  loggedAs?: (context: ToolContext, place: Place, snapshot: unknown, hidden: ReadonlySet<string>) => Promise<unknown>;
  accountLoggedAs?: (context: ToolContext, snapshot: unknown) => Promise<unknown>;
  timeline?: (context: ToolContext, place: Place, subject: TimelineSubject) => Promise<TimelineEntry[]>;
  linkable?: (context: ToolContext, place: Place, targets: readonly LinkTarget[]) => Promise<Map<string, Set<string>>>;
  defined?: (db: ClientBase, place: Place) => Promise<DefinedField[]>;
}

export interface KindBulk {
  fields: readonly string[];
  check: (context: ToolContext, place: Place, field: string, value: unknown) => Promise<void>;
  apply: (db: ClientBase, place: Place, ids: readonly string[], field: string, value: unknown, now: number) => Promise<{ lines: ChangeLine[]; events: BusinessEventInput[]; outcomes: Map<string, { outcome: 'done' | 'skipped' | 'failed'; reason: string | null }> }>;
}

const registered = new Map<string, KindHooks>();
const registrations = new Map<string, Map<string, KindHooks>>();

const SHARED_HOOKS: ReadonlySet<string> = new Set(['loggedAs', 'merged', 'beforeUndoLock', 'followers', 'ownerChanged', 'ownerPartners', 'timeline', 'mergeCheck']);

export function registerKindHooks(kind: string, hooks: KindHooks, by = ''): void {
  const own = new Map(registrations.get(kind) ?? []);
  own.set(by, hooks);
  registered.set(kind, composedHooks(kind, own));
  registrations.set(kind, own);
}

function eachHook<T>(all: readonly KindHooks[], pick: (hooks: KindHooks) => T | undefined): T[] {
  return all.flatMap((hooks) => {
    const hook = pick(hooks);
    return hook === undefined ? [] : [hook];
  });
}

function composedHooks(kind: string, own: ReadonlyMap<string, KindHooks>): KindHooks {
  const all = [...own.values()];
  const [only] = all;
  if (only !== undefined && all.length === 1) return only;
  const givers = new Map<string, string[]>();
  for (const [by, hooks] of own) for (const [key, hook] of Object.entries(hooks)) if (hook !== undefined) givers.set(key, [...(givers.get(key) ?? []), by || 'an unnamed module']);
  for (const [key, list] of givers) if (list.length > 1 && !SHARED_HOOKS.has(key)) throw new Error(`The kind '${kind}' is given its '${key}' hook by ${list.join(' and ')}; only ${[...SHARED_HOOKS].join(', ')} compose.`);
  const out: KindHooks = {};
  for (const hooks of all) Object.assign(out, hooks);
  const loggedAs = eachHook(all, (h) => h.loggedAs);
  if (loggedAs.length > 1) {
    out.loggedAs = async (context, place, snapshot, hidden) => {
      let shown = snapshot;
      for (const as of loggedAs) shown = await as(context, place, shown, hidden);
      return shown;
    };
  }
  const merged = eachHook(all, (h) => h.merged);
  if (merged.length > 1) {
    out.merged = async (context, place, merge) => {
      for (const hook of merged) await hook(context, place, merge);
    };
  }
  const beforeUndoLock = eachHook(all, (h) => h.beforeUndoLock);
  if (beforeUndoLock.length > 1) {
    out.beforeUndoLock = async (db, place, lines) => {
      for (const hook of beforeUndoLock) await hook(db, place, lines);
    };
  }
  const followers = eachHook(all, (h) => h.followers);
  if (followers.length > 1) {
    out.followers = async (db, place, moved) => {
      const found: { id: string; deletedAt: string | null }[] = [];
      for (const hook of followers) for (const item of await hook(db, place, moved)) found.push(item);
      return found;
    };
  }
  const ownerChanged = eachHook(all, (h) => h.ownerChanged);
  if (ownerChanged.length > 1) {
    out.ownerChanged = async (db, place, changes) => {
      const found: OwnerFollowOn[] = [];
      for (const hook of ownerChanged) for (const item of await hook(db, place, changes)) found.push(item);
      return found;
    };
  }
  const ownerPartners = eachHook(all, (h) => h.ownerPartners);
  if (ownerPartners.length > 1) {
    out.ownerPartners = async (db, place, ids) => {
      const found: string[] = [];
      for (const hook of ownerPartners) for (const item of await hook(db, place, ids)) found.push(item);
      return found;
    };
  }
  const timeline = eachHook(all, (h) => h.timeline);
  if (timeline.length > 1) {
    out.timeline = async (context, place, subject) => {
      const found: TimelineEntry[] = [];
      for (const hook of timeline) for (const item of await hook(context, place, subject)) found.push(item);
      return found;
    };
  }
  const mergeCheck = eachHook(all, (h) => h.mergeCheck);
  if (mergeCheck.length > 1) {
    out.mergeCheck = async (context, place, merge) => {
      const moves: Record<string, number> = {};
      const blockers: string[] = [];
      for (const hook of mergeCheck) {
        const found = await hook(context, place, merge);
        for (const [name, n] of Object.entries(found.moves ?? {})) moves[name] = (moves[name] ?? 0) + n;
        for (const blocker of found.blockers ?? []) blockers.push(blocker);
      }
      return { moves, blockers };
    };
  }
  return out;
}

export function hooksOf(kind: string): KindHooks | undefined {
  return registered.get(kind);
}

export async function timelineOf(context: ToolContext, place: Place, subject: TimelineSubject): Promise<TimelineEntry[]> {
  const out: TimelineEntry[] = [];
  for (const hooks of registered.values()) if (hooks.timeline) for (const item of (await hooks.timeline(context, place, subject))) out.push(item);
  return out;
}

export function trashFollowers(): KindHooks['followers'][] {
  return [...registered.values()].map((h) => h.followers).filter((f) => f !== undefined);
}

export function ownerFollowers(): NonNullable<KindHooks['ownerChanged']>[] {
  return [...registered.values()].map((h) => h.ownerChanged).filter((f) => f !== undefined);
}

export function ownerPartners(): NonNullable<KindHooks['ownerPartners']>[] {
  return [...registered.values()].map((h) => h.ownerPartners).filter((f) => f !== undefined);
}

export async function holdBeforeUndo(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  if (lines.length === 0) return;
  for (const hooks of registered.values()) await hooks.beforeUndoLock?.(db, place, lines);
}

export async function followOnRecords(db: ClientBase, place: Place, kind: string, ids: readonly string[]): Promise<Set<string>> {
  const hook = registered.get(kind)?.followOnsOf;
  return hook && ids.length ? hook(db, place, ids) : new Set();
}

export async function followMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  for (const hooks of registered.values()) await hooks.merged?.(context, place, merge);
}

export async function checkMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<{ moves: Record<string, number>; blockers: string[] }> {
  const moves: Record<string, number> = {};
  const blockers: string[] = [];
  for (const hooks of registered.values()) {
    const found = await hooks.mergeCheck?.(context, place, merge);
    if (!found) continue;
    for (const [name, n] of Object.entries(found.moves ?? {})) moves[name] = (moves[name] ?? 0) + n;
    for (const blocker of found.blockers ?? []) blockers.push(blocker);
  }
  return { moves, blockers };
}

export function canSee(context: ToolContext, record: Pick<RecordInfo, 'ownerId' | 'followerIds'> & { id?: string }): boolean {
  return isRecordVisible(context.visibility, { ...(record.id === undefined ? {} : { id: record.id }), ownerIds: record.ownerId ? [record.ownerId] : [], followerIds: record.followerIds });
}

export async function seenIds(context: ToolContext, place: Place, records: Iterable<RecordInfo>): Promise<Set<string>> {
  const out = new Set<string>();
  const byKind = new Map<string, RecordInfo[]>();
  for (const record of records) byKind.set(record.kind, [...(byKind.get(record.kind) ?? []), record]);
  for (const [kind, list] of byKind) await collectVisibleKind(context, place, kind, list, out);
  return out;
}

export async function collectVisibleKind(context: ToolContext, place: Place, kind: string, list: readonly RecordInfo[], out: Set<string>): Promise<string | null> {
  const hidden = await hiddenKindModule(context, place, kind);
  if (hidden !== null) return hidden;
  const sees = registered.get(kind)?.sees;
  if (sees) for (const id of await sees(context, place, list)) out.add(id);
  else for (const record of list) if (canSee(context, record)) out.add(record.id);
  if (kind.startsWith(CUSTOM_KIND_PREFIX)) for (const id of await linkedToNamed(context, place, list.map((r) => r.id).filter((id) => !out.has(id)))) out.add(id);
  return null;
}

const CUSTOM_KIND_PREFIX = 'custom:';

export async function linkedToNamed(context: ToolContext, place: Place, ids: readonly string[]): Promise<Set<string>> {
  const named = context.visibility.recordIds ?? [];
  if (ids.length === 0 || named.length === 0 || place.subAccountId === null) return new Set();
  const { rows } = await (context.db as ClientBase).query<{ id: string }>({
    name: 'record_core.linked_custom_records',
    text: 'SELECT t::text AS id FROM permissions.linked_custom_records($1::uuid[], $2::uuid[]) t',
    values: [[...ids], [...named]],
  });
  return new Set(rows.map((r) => r.id));
}

export async function hiddenKindModule(context: ToolContext, place: Place, kind: string): Promise<string | null> {
  const spec = await resolveKind(context.db as ClientBase, place, kind);
  if (context.visibility.modulesOff?.includes(spec.module) === true) return spec.module;
  if (kind === 'contact') return null;
  return (await viewsModule(context, place, spec.module)) ? null : spec.module;
}

const viewing = new WeakMap<ToolContext, Map<string, boolean>>();

async function viewsModule(context: ToolContext, place: Place, module: string): Promise<boolean> {
  const known = viewing.get(context) ?? new Map<string, boolean>();
  viewing.set(context, known);
  const key = `${place.subAccountId}/${module}`;
  const may = known.get(key) ?? (await mayDo(context, place, module, 'view'));
  known.set(key, may);
  return may;
}

export async function kindHidden(context: ToolContext, place: Place, kind: string): Promise<boolean> {
  return (await hiddenKindModule(context, place, kind)) !== null;
}

export async function seesRecord(context: ToolContext, place: Place, record: RecordInfo): Promise<boolean> {
  return (await seenIds(context, place, [record])).has(record.id);
}

export async function unseenObjects(context: ToolContext, place: Place | null, objects: Iterable<{ kind: string; id: string }>): Promise<Set<string>> {
  const byKind = new Map<string, Set<string>>();
  for (const { kind, id } of objects) {
    const hooks = registered.get(kind);
    if (!hooks?.seesLogged && !(place && hooks?.seesObjects)) continue;
    byKind.set(kind, (byKind.get(kind) ?? new Set()).add(id));
  }
  const out = new Set<string>();
  for (const [kind, ids] of byKind) {
    const hooks = registered.get(kind);
    const asked = [...ids];
    const logged = hooks?.seesLogged ? await hooks.seesLogged(context, asked) : null;
    const objects = place && hooks?.seesObjects ? await hooks.seesObjects(context, place, asked) : null;
    for (const id of ids) if ((logged && !logged.has(id)) || (objects && !objects.has(id))) out.add(id);
  }
  return out;
}

export function kindsHiddenFrom(visibility: RecordVisibility, kinds: Iterable<string>): Set<string> {
  const hidden = withOtherForms(visibility.hiddenFields);
  const out = new Set<string>();
  for (const kind of kinds) {
    const field = registered.get(kind)?.hiddenWith;
    if (field !== undefined && hidden.has(field)) out.add(kind);
  }
  return out;
}

export async function sightOf(context: ToolContext, place: Place, kind: string): Promise<Pick<QueryOptions, 'where' | 'owned'>> {
  return (await registered.get(kind)?.query?.(context, place)) ?? {};
}

export interface KindSight extends Pick<QueryOptions, 'where' | 'owned'> {
  none: boolean;
}

export async function kindsNarrow(context: ToolContext, place: Place): Promise<boolean> {
  for (const hooks of registered.values()) if (hooks.query && (await hooks.query(context, place)).where !== undefined) return true;
  const { rows: custom } = await (context.db as ClientBase).query<{ kind: string }>(
    `SELECT DISTINCT kind FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind LIKE 'custom:%'`,
    [place.subAccountId, place.accountId],
  );
  for (const kind of [...Object.keys(KINDS), ...custom.map((r) => r.kind)]) if (await kindHidden(context, place, kind)) return true;
  return false;
}

export async function kindSightOf(context: ToolContext, place: Place, kind: string): Promise<KindSight> {
  return { ...(await sightOf(context, place, kind)), none: await kindHidden(context, place, kind) };
}
