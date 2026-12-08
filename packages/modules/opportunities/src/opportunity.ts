// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  applyValues,
  bumpVersions,
  checkRequired,
  defaultOwner,
  takeRecords,
  ensureTags,
  findRecords,
  hiddenKeys,
  invalid,
  json,
  loadFields,
  notFound,
  recordFollowOns,
  recordLines,
  requireStaff,
  userInSubAccount,
  rows,
  saveStates,
  stateOf,
  tagNames,
  canSee,
  seesRecord,
  type FieldDef,
  type FollowTally,
  type Place,
  type RecordInfo,
  type RecordMerge,
  type SharedState,
  type TagRow,
  type UndoLine,
} from '@mados/record-core';
import type { BusinessEventInput } from '@mados/outbox';
import { sameValue, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import {
  KIND,
  PIPELINE_KIND,
  emptyState,
  insertOpportunity,
  loadPipeline,
  loadPipelines,
  loadRows,
  loadSettings,
  logOpportunity,
  ownersOf,
  settingsOf,
  stageAnywhere,
  typedOf,
  withSlips,
  writeTyped,
  type NewTyped,
  type OpportunityRow,
  type PipelineRow,
  type Typed,
} from './store.ts';
export { holdPipelines, lockContactsOpen, openFor, openInTurn } from './store.ts';
import { holdPipelines, lockContactsOpen, openFor } from './store.ts';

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

export async function fieldsFor(context: ToolContext, db: ClientBase, place: Place): Promise<{ defs: FieldDef[]; hidden: Set<string> }> {
  const defs = await loadFields(db, place, KIND);
  return { defs, hidden: hiddenKeys(defs, context.visibility) };
}

export function today(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export async function checkStage(db: ClientBase, place: Place, p: PipelineRow, stageId: string, path = 'stageId'): Promise<void> {
  if (p.stages.some((s) => s.id === stageId)) return;
  const other = await stageAnywhere(db, place, stageId);
  throw invalid(path, other ? `The stage "${other.name}" is not a stage of "${p.name}"; choose one of ${p.stages.map((s) => s.name).join(', ')}.` : `There is no stage ${stageId} in "${p.name}"; choose one of ${p.stages.map((s) => s.name).join(', ')}.`);
}

export async function holdLinked(db: ClientBase, place: Place, ids: readonly (string | null | undefined)[]): Promise<void> {
  await takeRecords(db, place, ids.filter((id): id is string => typeof id === 'string'));
}

export async function checkLinked(context: ToolContext, place: Place, id: string, kind: 'contact' | 'company'): Promise<void> {
  const record = (await findRecords(context.db as ClientBase, place, [id])).get(id);
  if (!record || record.kind !== kind || record.deletedAt !== null || !canSee(context, record)) throw notFound();
}

export function needsFor(contactId: string | null, companyId: string | null): void {
  if (contactId === null && companyId === null) throw invalid('contactId', 'An Opportunity needs a Contact or a Company it is for: give contactId or companyId.');
}

export async function refuseSecondOpen(context: ToolContext, place: Place, contactId: string | null, pipelineId: string, except: string | null, path = 'contactId'): Promise<void> {
  if (contactId === null) return;
  const db = context.db as ClientBase;
  await lockContactsOpen(db, place, [contactId]);
  if ((await settingsOf(db, place)).severalOpen) return;
  const [open] = await openFor(db, place, contactId, pipelineId, except);
  if (!open) return;
  const record = (await findRecords(db, place, [open.id])).get(open.id);
  const named = record !== undefined && (await seesRecord(context, place, record)) ? `the open Opportunity "${open.name}" (${open.id})` : 'an open Opportunity';
  throw invalid(path, `This Contact already has ${named} in this pipeline, and the Sub-account allows one per Contact.`);
}

export async function checkedValue(db: ClientBase, place: Place, value: unknown, path = 'value'): Promise<{ amountMicros: number; currency: string }> {
  const { currency } = await settingsOf(db, place);
  const v = value as { amountMicros?: unknown; currency?: unknown } | null;
  if (v === null || typeof v !== 'object' || typeof v.amountMicros !== 'number' || !Number.isSafeInteger(v.amountMicros) || v.amountMicros < 0) {
    throw invalid(path, `The value field needs money: { amountMicros, currency? }, a whole, non-negative number of millionths up to ${Number.MAX_SAFE_INTEGER}, such as 5000000000 for 5,000.`);
  }
  if (v.currency !== undefined && v.currency !== currency) throw invalid(`${path}.currency`, `Values are in the Sub-account's currency, ${currency}; ${JSON.stringify(v.currency)} is refused.`);
  return { amountMicros: v.amountMicros, currency };
}

export async function checkedLostReason(db: ClientBase, place: Place, given: string, path = 'lostReason'): Promise<string> {
  const { lostReasons } = await settingsOf(db, place);
  const reason = lostReasons.find((r) => r.toLowerCase() === given.toLowerCase());
  if (!reason) throw invalid(path, `"${given}" is not one of the lost reasons: ${lostReasons.join(', ') || 'there are none yet'}.`);
  return reason;
}

function wonOf(t: Typed | null, deleted: boolean): { amountMicros: number; currency: string; closedOn: string; pipelineId: string } | null {
  if (t === null || deleted || t.status !== 'won' || t.closedOn === null) return null;
  return { amountMicros: t.amountMicros, currency: t.currency, closedOn: t.closedOn, pipelineId: t.pipelineId };
}

export interface MetricSide {
  typed: Typed | null;
  deleted: boolean;
  ownerId?: string | null | undefined;
}

type ClosedState = { status: 'won' | 'lost'; closedOn: string; lostReason: string | null; pipelineId: string; ownerId: string | null };

function closedOf(side: MetricSide, ownerId: string | null): ClosedState | null {
  const t = side.typed;
  if (t === null || side.deleted || (t.status !== 'won' && t.status !== 'lost') || t.closedOn === null) return null;
  return { status: t.status, closedOn: t.closedOn, lostReason: t.status === 'lost' ? t.lostReason : null, pipelineId: t.pipelineId, ownerId: side.ownerId === undefined ? ownerId : side.ownerId };
}

export function wonRevenueEvent(context: ToolContext, id: string, before: MetricSide, after: MetricSide, ownerId: string | null): void {
  for (const event of metricEvents(id, before, after, ownerId)) context.activity.event(event);
}

export function metricEvents(id: string, before: MetricSide, after: MetricSide, ownerId: string | null): BusinessEventInput[] {
  const out: BusinessEventInput[] = [];
  const won = wonRevenue(id, before, after, ownerId);
  if (won) out.push(won);
  const closed = closedChanged(id, before, after, ownerId);
  if (closed) out.push(closed);
  return out;
}

function wonRevenue(id: string, before: MetricSide, after: MetricSide, ownerId: string | null): BusinessEventInput | null {
  const was = wonOf(before.typed, before.deleted);
  const now = wonOf(after.typed, after.deleted);
  if (sameValue(was, now)) return null;
  const contactId = after.typed?.contactId ?? before.typed?.contactId ?? null;
  return { type: 'opportunities.won-revenue', schemaVersion: 1, recordKind: KIND, recordId: id, data: json({ opportunityId: id, ownerId, contactId, before: was, after: now }) };
}

function closedChanged(id: string, before: MetricSide, after: MetricSide, ownerId: string | null): BusinessEventInput | null {
  const was = closedOf(before, ownerId);
  const now = closedOf(after, ownerId);
  const contactId = after.typed?.contactId ?? before.typed?.contactId ?? null;
  if (sameValue(was, now) && (now === null || (before.typed?.contactId ?? null) === contactId)) return null;
  return { type: 'opportunities.closed-changed', schemaVersion: 1, recordKind: KIND, recordId: id, data: json({ opportunityId: id, contactId, before: was, after: now }) };
}

export interface Extras {
  ownerId?: string | null | undefined;
  followerIds?: readonly string[] | undefined;
  tags?: readonly string[] | undefined;
  fields?: Readonly<Record<string, unknown>> | undefined;
  tally?: FollowTally | undefined;
  told?: Set<string> | undefined;
}

async function newOwner(context: ToolContext, db: ClientBase, place: Place, contactId: string | null): Promise<string | null> {
  if (contactId !== null && !ownersOf(await loadSettings(db, place)).allowDifferentOwners) {
    const contact = (await findRecords(db, place, [contactId])).get(contactId);
    if (contact && contact.deletedAt === null && contact.ownerId !== null && (await userInSubAccount(db, place, contact.ownerId)).ok) return contact.ownerId;
  }
  return defaultOwner(context);
}

export async function addOpportunity(context: ToolContext, db: ClientBase, place: Place, given: NewTyped, extras: Extras, path = ''): Promise<string> {
  const typed: Typed = { ...given, closeDateSlips: 0, closeDateSlipDays: 0, closeDateLast: given.expectedCloseDate };
  const { defs, hidden } = await fieldsFor(context, db, place);
  const fields = applyValues(defs, {}, extras.fields ?? {}, hidden, `${path}fields`);
  checkRequired(defs, fields, `${path}fields`);
  const names = tagNames(extras.tags ?? [], `${path}tags`);
  if (extras.ownerId) await requireStaff(db, place, extras.ownerId, `${path}ownerId`);
  const followerIds = await checkedFollowers(db, place, extras.followerIds ?? [], `${path}followerIds`);
  const id = uuidv7();
  await insertOpportunity(db, place, id, typed);
  let version = 1;
  const shared = emptyState();
  shared.ownerId = extras.ownerId ?? (await newOwner(context, db, place, typed.contactId));
  shared.fields = fields;
  shared.followerIds = followerIds;
  if (shared.ownerId !== null || followerIds.length > 0 || names.length > 0 || Object.keys(fields).length > 0) {
    const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
    shared.tagIds = [...new Set(tags.map((t) => t.id))].sort();
    const record = (await findRecords(db, place, [id], { lock: true })).get(id);
    if (!record) throw new Error('a new Opportunity has no identity row');
    const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
    version = lines.find((l) => l.recordId === id)?.versionAfter ?? version;
    recordFollowOns(context, lines, [id], extras.tally);
  }
  logOpportunity(context, id, null, { typed, shared, version });
  context.activity.event({
    type: 'opportunities.created',
    schemaVersion: 1,
    recordKind: KIND,
    recordId: id,
    data: json({ opportunityId: id, pipelineId: typed.pipelineId, stageId: typed.stageId, contactId: typed.contactId, companyId: typed.companyId }),
  });
  wonRevenueEvent(context, id, { typed: null, deleted: false }, { typed, deleted: false }, shared.ownerId);
  followersAdded(context, id, [], followerIds, extras.told);
  return id;
}

export async function checkedFollowers(db: ClientBase, place: Place, ids: readonly string[], path: string): Promise<string[]> {
  for (const [i, id] of ids.entries()) await requireStaff(db, place, id, `${path}.${i}`);
  return [...new Set(ids)].sort();
}

export function followersAdded(context: ToolContext, id: string, before: readonly string[], after: readonly string[], told?: Set<string>): void {
  for (const userId of after) {
    if (before.includes(userId) || told?.has(userId)) continue;
    told?.add(userId);
    context.activity.event({ type: 'records.follower.added', schemaVersion: 1, recordKind: KIND, recordId: id, data: { userId, recordId: id, kind: KIND } });
  }
}

export async function saveOpportunity(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  current: { record: RecordInfo; row: OpportunityRow },
  given: Typed,
  shared: SharedState,
  defs: readonly FieldDef[],
  tally?: FollowTally,
): Promise<number | null> {
  const { record, row } = current;
  const before = typedOf(row);
  const typed = withSlips(before, given);
  const typedChanged = !sameValue(before, typed);
  const lines = await saveStates(db, place, [{ record, next: shared }], () => Promise.resolve(defs));
  if (!typedChanged && lines.length === 0) return null;
  let version = lines.find((l) => l.recordId === record.id)?.versionAfter ?? null;
  if (version === null) version = (await bumpVersions(db, place, [record.id])).get(record.id) ?? record.version + 1;
  if (typedChanged) {
    await writeTyped(db, place, record.id, typed, new Date(context.now()).toISOString());
    logOpportunity(context, record.id, { typed: before, shared: stateOf(record), version: record.version }, { typed, shared, version });
    recordFollowOns(context, lines, [record.id], tally);
  } else {
    recordLines(context, lines, tally);
  }
  wonRevenueEvent(context, record.id, { typed: before, deleted: record.deletedAt !== null, ownerId: record.ownerId }, { typed, deleted: shared.deletedAt !== null }, shared.ownerId);
  return version;
}

export function moved(t: Typed, pipelineId: string, stageId: string, at: string): Typed {
  return { ...typedOf(t), pipelineId, stageId, stageEnteredAt: at, stageHistory: [...t.stageHistory, { stageId, enteredAt: at }] };
}

export async function moveToStages(context: ToolContext, db: ClientBase, place: Place, moves: ReadonlyMap<string, string>): Promise<void> {
  const ids = [...moves.keys()];
  const records = await findRecords(db, place, ids, { lock: true });
  const typed = await loadRows(db, place, ids, true);
  const bumped = await bumpVersions(db, place, ids);
  const at = new Date(context.now()).toISOString();
  for (const id of ids) {
    const record = records.get(id);
    const row = typed.get(id);
    const to = moves.get(id);
    if (!record || !row || to === undefined) continue;
    const next = moved(row, row.pipelineId, to, at);
    await writeTyped(db, place, id, next, at);
    logOpportunity(context, id, { typed: typedOf(row), shared: stateOf(record), version: record.version }, { typed: next, shared: stateOf(record), version: bumped.get(id) ?? record.version + 1 });
    context.activity.event({ type: 'opportunities.stage-changed', schemaVersion: 1, recordKind: KIND, recordId: id, data: { opportunityId: id, pipelineId: row.pipelineId, fromStageId: row.stageId, stageId: to } });
  }
}

export async function followOpportunityMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  const column = merge.kind === 'contact' ? 'contact_id' : merge.kind === 'company' ? 'company_id' : null;
  if (column === null) return;
  const db = context.db as ClientBase;
  const found = await rows<{ id: string }>(db, `SELECT id FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND ${column} = $3 ORDER BY id`, [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  const ids = found.map((r) => r.id);
  if (!ids.length) return;
  const records = await findRecords(db, place, ids, { lock: true });
  if (merge.kind === 'contact') await lockContactsOpen(db, place, [merge.keptId, merge.mergedId]);
  const typed = await loadRows(db, place, ids, true);
  const shared = await keptContactOwner(db, place, merge, records, typed);
  const changes = [...shared].flatMap(([id, next]) => {
    const record = records.get(id);
    return record ? [{ record, next }] : [];
  });
  const saved = changes.length ? await saveStates(db, place, changes, () => loadFields(db, place, KIND), { owners: false }) : [];
  const versions = new Map(saved.map((l) => [l.recordId, l.versionAfter]));
  for (const [id, version] of await bumpVersions(db, place, ids.filter((id) => !versions.has(id)))) versions.set(id, version);
  for (const id of ids) {
    const record = records.get(id);
    const row = typed.get(id);
    if (!record || !row) continue;
    const before = typedOf(row);
    const next: Typed = merge.kind === 'contact' ? { ...before, contactId: merge.keptId } : { ...before, companyId: merge.keptId };
    const after = shared.get(id) ?? stateOf(record);
    await writeTyped(db, place, id, next, new Date(context.now()).toISOString());
    logOpportunity(context, id, { typed: before, shared: stateOf(record), version: record.version }, { typed: next, shared: after, version: versions.get(id) ?? record.version + 1 });
    followersAdded(context, id, record.followerIds, after.followerIds);
    if (after.ownerId !== null && after.ownerId !== record.ownerId) {
      context.activity.event({ type: 'records.owner.assigned', schemaVersion: 1, recordKind: KIND, recordId: id, data: { userId: after.ownerId, recordId: id, kind: KIND } });
    }
    const deleted = record.deletedAt !== null;
    wonRevenueEvent(context, id, { typed: before, deleted, ownerId: record.ownerId }, { typed: next, deleted }, after.ownerId);
  }
}

async function keptContactOwner(db: ClientBase, place: Place, merge: RecordMerge, records: ReadonlyMap<string, RecordInfo>, typed: ReadonlyMap<string, OpportunityRow>): Promise<Map<string, SharedState>> {
  const out = new Map<string, SharedState>();
  if (merge.kind !== 'contact') return out;
  const s = ownersOf(await loadSettings(db, place));
  if (s.allowDifferentOwners && !s.contactOwnerFollows) return out;
  const owner = merge.keptOwnerId !== undefined ? merge.keptOwnerId : ((await findRecords(db, place, [merge.keptId])).get(merge.keptId)?.ownerId ?? null);
  if (owner !== null && !(await userInSubAccount(db, place, owner)).ok) return out;
  for (const [id, record] of records) {
    const row = typed.get(id);
    if (!row || record.deletedAt !== null) continue;
    const next = stateOf(record);
    if (!s.allowDifferentOwners && row.status === 'open') next.ownerId = owner;
    if (s.contactOwnerFollows && owner !== null && owner !== next.ownerId && !next.followerIds.includes(owner)) next.followerIds = [...next.followerIds, owner].sort();
    if (!sameValue(stateOf(record), next)) out.set(id, next);
  }
  return out;
}

function typedSnapshot(value: unknown): Typed | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Partial<Typed>;
  return typeof v.pipelineId === 'string' && typeof v.stageId === 'string' ? typedOf(v as Typed) : null;
}

export async function holdUndoPipelines(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  const mine = lines.filter((l) => l.recordKind === KIND);
  if (mine.length === 0) return;
  const changed = new Set(lines.filter((l) => l.recordKind === PIPELINE_KIND).map((l) => l.recordId));
  const ids = new Set(changed);
  for (const line of mine) {
    for (const state of [line.before, line.after]) {
      const typed = typedSnapshot(state);
      if (typed) ids.add(typed.pipelineId);
    }
  }
  for (const row of (await loadRows(db, place, mine.map((l) => l.recordId))).values()) ids.add(row.pipelineId);
  for (const id of [...ids].map((i) => i.toLowerCase()).sort()) {
    if (changed.has(id)) await loadPipeline(db, place, id, true);
    else await holdPipelines(db, place, [id]);
  }
}

export async function afterOpportunityUndo(context: ToolContext, place: Place, items: readonly { recordId: string; was: unknown }[]): Promise<void> {
  const db = context.db as ClientBase;
  const ids = [...new Set(items.map((i) => i.recordId))];
  const records = await findRecords(db, place, ids);
  const typed = await loadRows(db, place, ids);
  const live = ids.flatMap((id) => {
    const row = typed.get(id);
    return row && records.get(id)?.deletedAt === null ? [row] : [];
  });
  await holdPipelines(db, place, live.map((r) => r.pipelineId));
  const pipelines = new Map((await loadPipelines(db, place, [...new Set(live.map((r) => r.pipelineId))])).map((p) => [p.id, p]));
  for (const row of live) {
    const p = pipelines.get(row.pipelineId);
    if (!p || p.deletedAt !== null) throw invalid('entryId', `Undoing this would bring "${row.name}" back in the pipeline "${p?.name ?? row.pipelineId}", which is in the trash. Restore the pipeline first.`);
    if (!p.stages.some((st) => st.id === row.stageId)) throw invalid('entryId', `Undoing this would put "${row.name}" in a stage "${p.name}" no longer has. Move it to a stage instead.`);
  }
  const open = ids.flatMap((id) => {
    const row = typed.get(id);
    return row && row.status === 'open' && row.contactId !== null && records.get(id)?.deletedAt === null ? [row] : [];
  });
  if (open.length && !(await settingsOf(db, place)).severalOpen) {
    await lockContactsOpen(db, place, open.map((o) => o.contactId));
    for (const row of open) {
      if ((await openFor(db, place, row.contactId ?? '', row.pipelineId, row.id)).length === 0) continue;
      throw invalid('entryId', `Undoing this would give the Contact of "${row.name}" a second open Opportunity in its pipeline, and the Sub-account allows one per Contact. Close or move the other one first.`);
    }
  }
  for (const item of items) {
    const record = records.get(item.recordId);
    const now = typed.get(item.recordId);
    if (!record || !now) continue;
    const was = typedSnapshot(item.was) ?? now;
    const wasDeleted = ((item.was as { deletedAt?: unknown } | null)?.deletedAt ?? null) !== null;
    const wasOwner = (item.was as { ownerId?: unknown } | null)?.ownerId;
    const before = { typed: was, deleted: wasDeleted, ...(typeof wasOwner === 'string' || wasOwner === null ? { ownerId: wasOwner } : {}) };
    wonRevenueEvent(context, record.id, before, { typed: now, deleted: record.deletedAt !== null }, record.ownerId);
  }
}

