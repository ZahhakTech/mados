// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { ACCOUNT_PLAN_LIMIT, one, refuseUndoPastAccountPlan, requireAccountPlanRoom, type RecordUndoTarget } from '@mados/record-core';
import { INTERNAL_AGENTS, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { holdEnrollments, keptPublisher, publishWorkflowVersion, resumeEnrollments, setTriggerEvents, unpublishWorkflow, type PublishInput } from '@mados/engine';
import { recordedContracts } from './contracts.ts';
import { listenedTypes, waitedTypes } from './listen.ts';
import { keepTimed, placeZoneOf, timedNow } from './timed.ts';
import { heldByRange, runningRangeOf } from './pauses.ts';
import { keepPause, type PauseCause } from './pause-history.ts';
import { syncHookConnections } from './inbound.ts';
import { engineProgram } from './program.ts';
import { liveBindings, publicBinding, same, type StoredBinding } from './definition.ts';
import { Definition, type Notes, type VersionSummary, type Workflow, type WorkflowStatus } from './schemas.ts';
import { databaseNow } from '@mados/db';

export const WORKFLOW_KIND = 'workflow';

export interface Scope {
  accountId: string;
  subAccountId: string | null;
}

export function scopeOf(context: ToolContext): Scope {
  return { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId };
}

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new Error('Workflows tools run on the database; give the runtime one.');
  return context.db;
}

export function notFound(): ToolError {
  return new ToolError({ code: 'not_found', message: 'Not found.' });
}

export function invalid(path: string, message: string): ToolError {
  return new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
}

export function forbidden(message: string, path?: string): ToolError {
  return new ToolError({ code: 'forbidden', message, ...(path ? { fields: [{ path, message }] } : {}) });
}

export function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface WorkflowRow {
  account_id: string;
  sub_account_id: string | null;
  id: string;
  name: string;
  type: string;
  folder_id: string | null;
  status: WorkflowStatus;
  live_version: number | null;
  revision: number;
  draft: unknown;
  step_revisions: Record<string, number>;
  bindings: StoredBinding[];
  notes: Notes;
  inbound: Record<string, { token: string; secret?: string | null; connectionId?: string }>;
  shared: { itemId: string; following: boolean; locked: boolean } | null;
  version: string | number;
  created_at: Date;
  deleted_at: Date | null;
}

const COLUMNS = 'account_id, sub_account_id, id, name, type, folder_id, status, live_version, revision, draft, step_revisions, bindings, notes, inbound, shared, version, created_at, deleted_at';

export interface WorkflowState {
  name: string;
  type: string;
  folderId: string | null;
  status: WorkflowStatus;
  liveVersion: number | null;
  revision: number;
  draft: Definition;
  stepRevisions: Record<string, number>;
  bindings: StoredBinding[];
  notes: Notes;
  inboundTriggers: string[];
  inboundAddresses: Record<string, string>;
  deletedAt: string | null;
}

const fingerprint = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 12);

export function stateOf(row: WorkflowRow): WorkflowState {
  return json({
    name: row.name,
    type: row.type,
    folderId: row.folder_id,
    status: row.status,
    liveVersion: row.live_version,
    revision: row.revision,
    draft: Definition.parse(row.draft),
    stepRevisions: row.step_revisions,
    bindings: row.bindings,
    notes: row.notes,
    inboundTriggers: Object.keys(row.inbound).sort(),
    inboundAddresses: Object.fromEntries(Object.entries(row.inbound).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, hook]) => [id, fingerprint(hook.token)])),
    deletedAt: iso(row.deleted_at),
  });
}

export async function findWorkflow(db: ClientBase, scope: Scope, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<WorkflowRow | null> {
  const { rows } = await db.query<WorkflowRow>(
    `SELECT ${COLUMNS} FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 ${options.lock ? 'FOR UPDATE' : ''}`,
    [scope.accountId, scope.subAccountId, id],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.deleted_at !== null && !options.trash) return null;
  return row;
}

export async function workflowOr404(db: ClientBase, scope: Scope, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<WorkflowRow> {
  const row = await findWorkflow(db, scope, id, options);
  if (!row) throw notFound();
  return row;
}

export interface Change {
  name?: string;
  type?: string;
  folderId?: string | null;
  status?: WorkflowStatus;
  liveVersion?: number | null;
  draft?: Definition;
  stepRevisions?: Record<string, number>;
  bindings?: StoredBinding[];
  notes?: Notes;
  inbound?: WorkflowRow['inbound'];
  deletedAt?: Date | null;
  revise?: boolean;
  revision?: number;
  why?: PauseCause;
}

export async function saveWorkflow(context: ToolContext, row: WorkflowRow, change: Change): Promise<WorkflowRow> {
  const db = dbOf(context);
  const after = {
    ...row,
    status: change.status ?? row.status,
    live_version: change.liveVersion === undefined ? row.live_version : change.liveVersion,
    deleted_at: change.deletedAt === undefined ? row.deleted_at : change.deletedAt,
  };
  if (!runs(row) && runs(after)) await requireActiveWorkflowRoom(context, db, row);
  const placeZone = change.status !== undefined || change.liveVersion !== undefined ? await placeZoneOf(context) : undefined;
  const next = await writeRow(db, row, change, placeZone, false, context.now());
  logWorkflow(context, row, next);
  return next;
}

export function withHooks(draft: Definition, inbound: WorkflowRow['inbound']): WorkflowRow['inbound'] {
  const out = { ...inbound };
  for (const trigger of draft.triggers) {
    if (trigger.kind !== 'inbound-webhook' || out[trigger.id]) continue;
    out[trigger.id] = { token: randomBytes(24).toString('base64url'), secret: trigger.options['requireSignature'] === true ? randomBytes(32).toString('base64url') : null };
  }
  return out;
}

async function writeRow(db: ClientBase, row: WorkflowRow, change: Change, placeZone?: string, zoneUnread = false, at: number = timedNow()): Promise<WorkflowRow> {
  const draft = change.draft ?? Definition.parse(row.draft);
  const bindings = liveBindings(draft, change.bindings ?? row.bindings);
  const place = row.sub_account_id === null ? null : { accountId: row.account_id, subAccountId: row.sub_account_id };
  const range = place !== null && change.status === 'published' && row.status !== 'published' ? await runningRangeOf(db, place, row.id, timedNow()) : null;
  if (place !== null && range !== null) await heldByRange(db, place, range.id, row.id);
  const { rows } = await db.query<WorkflowRow>(
    `UPDATE workflows SET name = $4, type = $5, folder_id = $6, status = $7, live_version = $8, revision = coalesce($16, revision + $9), draft = $10,
            step_revisions = $11, bindings = $12, notes = $13, inbound = $14, deleted_at = $15, version = version + 1
      WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3
      RETURNING ${COLUMNS}`,
    [
      row.account_id,
      row.sub_account_id,
      row.id,
      change.name ?? row.name,
      change.type ?? row.type,
      change.folderId === undefined ? row.folder_id : change.folderId,
      range !== null ? 'paused' : (change.status ?? row.status),
      change.liveVersion === undefined ? row.live_version : change.liveVersion,
      change.revise ? 1 : 0,
      JSON.stringify(draft),
      JSON.stringify(change.stepRevisions ?? row.step_revisions),
      JSON.stringify(bindings),
      JSON.stringify(change.notes ?? row.notes),
      JSON.stringify(await syncHookConnections(db, row.inbound, withHooks(draft, change.inbound ?? row.inbound))),
      change.deletedAt === undefined ? row.deleted_at : change.deletedAt,
      change.revision ?? null,
    ],
  );
  const next = rows[0];
  if (!next) throw new Error('the workflow went missing while locked');
  await keepPause(db, row, next, range !== null ? { cause: 'schedule', rangeId: range.id } : change.why, at);
  await syncEngine(db, row, next, placeZone, zoneUnread);
  return next;
}

function grantOf(publisher: Publisher): Pick<PublishInput, 'publisherGrant'> {
  const kind = INTERNAL_AGENTS.find((agent) => agent === publisher.kind);
  return kind === undefined ? {} : { publisherGrant: { kind, id: publisher.id } };
}

const runs = (row: WorkflowRow) => row.deleted_at === null && row.live_version !== null && (row.status === 'published' || row.status === 'paused');

async function requireActiveWorkflowRoom(context: ToolContext, db: ClientBase, row: WorkflowRow): Promise<void> {
  await requireAccountPlanRoom(context, 'active-workflows', 'id', async () => {
    const found = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM workflows
        WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL AND live_version IS NOT NULL AND status IN ('published', 'paused')`,
      [row.account_id, row.sub_account_id],
    );
    return found?.n ?? 0;
  });
}

async function syncEngine(db: ClientBase, before: WorkflowRow, after: WorkflowRow, placeZone?: string, zoneUnread = false): Promise<void> {
  if (runs(after) && (!runs(before) || before.live_version !== after.live_version)) {
    const version = await versionOf(db, after, after.live_version as number);
    const publisher = await publisherOf(db, { accountId: after.account_id, subAccountId: after.sub_account_id });
    const kept = publisher.kind === 'system' ? await keptPublisher(db, after.id) : null;
    const authority: Pick<PublishInput, 'publisherRole' | 'publisherUserId' | 'publisherGrant'> | null =
      kept ?? (publisher.role === null ? null : { publisherRole: publisher.role as PublishInput['publisherRole'], publisherUserId: publisher.kind === 'user' ? publisher.id : publisher.onBehalfOf, ...grantOf(publisher) });
    if (!version || authority === null || version.publisher_role === null) {
      await unpublishWorkflow(db, after.id);
      return;
    }
    const definition = Definition.parse(version.definition);
    await publishWorkflowVersion(db, {
      workflowId: after.id,
      definition: engineProgram(definition, recordedContracts(version.contracts, definition), { type: after.type, subAccountId: after.sub_account_id, pins: version.pins }),
      ...authority,
    });
    const replies = definition.settings.endOnReply ? ['conversations.message.received'] : [];
    await setTriggerEvents(db, after.id, [...new Set([...listenedTypes(definition.triggers), ...waitedTypes(definition.steps), ...replies])]);
    await keepTimed(db, { accountId: after.account_id, subAccountId: after.sub_account_id }, after.id, definition, placeZone, zoneUnread);
  } else if (runs(before) && !runs(after)) {
    await unpublishWorkflow(db, after.id);
    await keepTimed(db, { accountId: after.account_id, subAccountId: after.sub_account_id }, after.id, null);
  }
  if (before.status !== after.status && (after.status === 'paused' || before.status === 'paused')) {
    const outOfTrash =
      after.status === 'paused'
        ? ''
        : ' AND (e.test OR NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = e.sub_account_id AND r.account_id = e.account_id AND r.id = e.record_id AND r.deleted_at IS NOT NULL))';
    const { rows } = await db.query<{ id: string }>(`SELECT e.id FROM workflow_enrollments e WHERE e.account_id = $1 AND e.workflow_id = $2 AND e.status = 'active' AND e.deleted_at IS NULL${outOfTrash}`, [after.account_id, after.id]);
    const ids = rows.map((r) => r.id);
    if (after.status === 'paused') await holdEnrollments(db, ids);
    else if (after.status === 'published') await resumeEnrollments(db, ids);
  }
}

export function logWorkflow(context: ToolContext, before: WorkflowRow | null, after: WorkflowRow): void {
  context.activity.change({
    recordKind: WORKFLOW_KIND,
    recordId: after.id,
    subAccountId: after.sub_account_id,
    before: before === null ? null : (json(stateOf(before)) as unknown as Record<string, never>),
    after: json(stateOf(after)) as unknown as Record<string, never>,
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
  savedEvent(context, after);
}

export const WORKFLOW_SAVED = 'workflows.workflow.saved';

export function savedEvent(context: ToolContext, row: Pick<WorkflowRow, 'id' | 'sub_account_id' | 'status' | 'created_at' | 'deleted_at'>): void {
  if (row.sub_account_id === null) return;
  context.activity.event({
    type: WORKFLOW_SAVED,
    schemaVersion: 1,
    subAccountId: row.sub_account_id,
    data: { workflowId: row.id, status: row.status, createdAt: iso(row.created_at), deleted: row.deleted_at !== null },
  });
}

export interface NewWorkflow {
  name: string;
  type: string;
  folderId: string | null;
  draft: Definition;
  bindings: StoredBinding[];
  notes?: Notes;
}

export const EMPTY_NOTES: Notes = { workflow: null, steps: {}, sticky: [] };

export async function insertWorkflow(context: ToolContext, scope: Scope, input: NewWorkflow): Promise<WorkflowRow> {
  const db = dbOf(context);
  const id = uuidv7();
  const revisions = Object.fromEntries([...input.draft.steps, ...input.draft.triggers].map((s) => [s.id, 1]));
  const { rows } = await db.query<WorkflowRow>(
    `INSERT INTO workflows (account_id, sub_account_id, id, name, type, folder_id, draft, step_revisions, bindings, notes, inbound)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLUMNS}`,
    [scope.accountId, scope.subAccountId, id, input.name, input.type, input.folderId, JSON.stringify(input.draft), JSON.stringify(revisions), JSON.stringify(input.bindings), JSON.stringify(input.notes ?? EMPTY_NOTES), JSON.stringify(await syncHookConnections(db, {}, withHooks(input.draft, {})))],
  );
  const row = rows[0];
  if (!row) throw new Error('the workflow was not added');
  logWorkflow(context, null, row);
  return row;
}

export interface VersionRow {
  account_id: string;
  sub_account_id: string | null;
  workflow_id: string;
  number: number;
  definition: unknown;
  pins: { kind: string; id: string; version: number }[];
  kind: VersionSummary['kind'];
  copied_from: number | null;
  published_at: Date;
  published_by_kind: string;
  published_by_id: string;
  on_behalf_of: string | null;
  publisher_role: unknown;
  contracts: Record<string, number> | null;
}

const VERSION_COLUMNS = 'account_id, sub_account_id, workflow_id, number, definition, pins, kind, copied_from, published_at, published_by_kind, published_by_id, on_behalf_of, publisher_role, contracts';

export function versionSummary(row: VersionRow): VersionSummary {
  return {
    number: row.number,
    publishedAt: iso(row.published_at) ?? '',
    publishedBy: { kind: row.published_by_kind, id: row.published_by_id },
    onBehalfOf: row.on_behalf_of,
    kind: row.kind,
    copiedFrom: row.copied_from,
  };
}

export async function versionsOf(db: ClientBase, row: Pick<WorkflowRow, 'account_id' | 'id'>): Promise<VersionRow[]> {
  const { rows } = await db.query<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM workflow_versions WHERE account_id = $1 AND workflow_id = $2 ORDER BY number DESC`, [row.account_id, row.id]);
  return rows;
}

export async function versionOf(db: ClientBase, row: Pick<WorkflowRow, 'account_id' | 'id'>, number: number): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM workflow_versions WHERE account_id = $1 AND workflow_id = $2 AND number = $3`, [row.account_id, row.id, number]);
  return rows[0] ?? null;
}

export interface Publisher {
  kind: string;
  id: string;
  onBehalfOf: string | null;
  role: unknown;
}

export async function publisherOf(db: ClientBase, scope: Scope): Promise<Publisher> {
  const { rows } = await db.query<{ kind: string; id: string; on_behalf_of: string | null }>(
    'SELECT tenancy.principal_kind() AS kind, tenancy.principal_id() AS id, tenancy.on_behalf_of() AS on_behalf_of',
  );
  const who = rows[0];
  if (!who) throw new Error('no principal in this transaction');
  const userId = who.kind === 'user' ? who.id : who.on_behalf_of;
  let role: unknown = null;
  if (userId) {
    const found = await db.query<{ built_in: string | null; role_id: string | null }>(
      `SELECT built_in, role_id FROM (
         SELECT 1 AS o, built_in, role_id FROM sub_account_user_roles WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3
         UNION ALL SELECT 2, built_in, role_id FROM account_user_roles WHERE account_id = $2 AND user_id = $3) r ORDER BY o LIMIT 1`,
      [scope.subAccountId, scope.accountId, userId],
    );
    const r = found.rows[0];
    if (r) role = r.built_in ? { builtIn: r.built_in } : { roleId: r.role_id };
  }
  return { kind: who.kind, id: who.id, onBehalfOf: who.kind === 'user' ? null : who.on_behalf_of, role };
}

export async function addVersion(
  db: ClientBase,
  row: WorkflowRow,
  definition: Definition,
  kind: VersionSummary['kind'],
  copiedFrom: number | null,
  pins: VersionRow['pins'],
  contracts: Record<string, number>,
  keeps?: VersionRow,
): Promise<VersionRow> {
  const publisher: Publisher = keeps
    ? { kind: keeps.published_by_kind, id: keeps.published_by_id, onBehalfOf: keeps.on_behalf_of, role: keeps.publisher_role }
    : await publisherOf(db, { accountId: row.account_id, subAccountId: row.sub_account_id });
  const { rows } = await db.query<VersionRow>(
    `INSERT INTO workflow_versions (account_id, sub_account_id, workflow_id, number, definition, pins, kind, copied_from, published_by_kind, published_by_id, on_behalf_of, publisher_role, contracts)
     SELECT $1, $2, $3, coalesce(max(number), 0) + 1, $4, $5, $6, $7, $8, $9, $10, $11, $12 FROM workflow_versions WHERE account_id = $1 AND workflow_id = $3
     RETURNING ${VERSION_COLUMNS}`,
    [
      row.account_id,
      row.sub_account_id,
      row.id,
      JSON.stringify(definition),
      JSON.stringify(pins),
      kind,
      copiedFrom,
      publisher.kind,
      publisher.id,
      publisher.onBehalfOf,
      publisher.role === null ? null : JSON.stringify(publisher.role),
      JSON.stringify(contracts),
    ],
  );
  const version = rows[0];
  if (!version) throw new Error('the version was not added');
  return version;
}

export interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
  sub_account_id: string | null;
  version: string | number;
  deleted_at: Date | null;
}

export async function foldersOf(db: ClientBase, scope: Scope): Promise<Map<string, FolderRow>> {
  const { rows } = await db.query<FolderRow>(
    'SELECT id, name, parent_id, sub_account_id, version, deleted_at FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2',
    [scope.accountId, scope.subAccountId],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

export function pathOf(folders: Map<string, FolderRow>, id: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let at = id;
  while (at && !seen.has(at)) {
    seen.add(at);
    const folder = folders.get(at);
    if (!folder) break;
    out.unshift(folder.name);
    at = folder.parent_id;
  }
  return out;
}

export interface Shown {
  folders?: Map<string, FolderRow>;
  mayEdit?: boolean;
  hookBase?: string;
}

export async function toWorkflow(db: ClientBase, row: WorkflowRow, shown: Shown = {}): Promise<Workflow> {
  const scope = { accountId: row.account_id, subAccountId: row.sub_account_id };
  const folders = shown.folders ?? (await foldersOf(db, scope));
  const versions = await versionsOf(db, row);
  const live = row.live_version === null ? null : (versions.find((v) => v.number === row.live_version) ?? null);
  const draft = Definition.parse(row.draft);
  const counts = await countsOf(db, row);
  const hooks = draft.triggers.filter((t) => t.kind === 'inbound-webhook');
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    subAccountId: row.sub_account_id,
    folderId: row.folder_id,
    folderPath: pathOf(folders, row.folder_id),
    status: row.status,
    liveVersion: row.live_version,
    hasDraftChanges: live === null ? true : !same(draft, Definition.parse(live.definition)),
    revision: row.revision,
    draft,
    bindings: liveBindings(draft, row.bindings).map(publicBinding),
    notes: row.notes,
    lastPublished: live ? versionSummary(live) : null,
    inboundWebhooks: hooks.map((t) => {
      const token = row.inbound[t.id]?.token;
      return { triggerId: t.id, url: shown.mayEdit && token ? `${shown.hookBase ?? ''}/hooks/workflows/${token}` : null };
    }),
    shared: row.shared,
    counts,
    createdAt: iso(row.created_at) ?? '',
    deletedAt: iso(row.deleted_at),
  };
}

export interface LastChange {
  at: Date;
  by: { kind: string; id: string };
  onBehalfOf: string | null;
}

export async function lastChanges(db: ClientBase, scope: Scope, ids: readonly string[]): Promise<Map<string, LastChange>> {
  const out = new Map<string, LastChange>();
  if (ids.length === 0) return out;
  const { rows } = await db.query<{ record_id: string; at: Date; principal_kind: string; principal_id: string; on_behalf_of: string | null }>(
    `SELECT DISTINCT ON (l.record_id) l.record_id, e.at, e.principal_kind, e.principal_id, e.on_behalf_of
       FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
      WHERE l.account_id = $1 AND l.sub_account_id IS NOT DISTINCT FROM $2 AND l.record_kind = $3 AND l.record_id = ANY ($4::uuid[])
      ORDER BY l.record_id, e.at DESC, e.id DESC`,
    [scope.accountId, scope.subAccountId, WORKFLOW_KIND, [...ids]],
  );
  for (const r of rows) out.set(r.record_id, { at: r.at, by: { kind: r.principal_kind, id: r.principal_id }, onBehalfOf: r.on_behalf_of });
  return out;
}

export async function countsOf(db: ClientBase, row: Pick<WorkflowRow, 'account_id' | 'id'>): Promise<{ active: number; finished: number }> {
  const { rows } = await db.query<{ active: string; finished: string }>(
    `SELECT count(*) FILTER (WHERE status = 'active') AS active, count(*) FILTER (WHERE status <> 'active') AS finished
       FROM workflow_enrollments WHERE account_id = $1 AND workflow_id = $2 AND NOT test AND deleted_at IS NULL`,
    [row.account_id, row.id],
  );
  return { active: Number(rows[0]?.active ?? 0), finished: Number(rows[0]?.finished ?? 0) };
}

function isState(value: unknown): value is WorkflowState {
  return value !== null && typeof value === 'object' && 'draft' in value && 'status' in value;
}

export const workflowUndoTarget: RecordUndoTarget = {
  account: { module: 'workflows', action: 'edit' },
  includes: [ACCOUNT_PLAN_LIMIT],
  async afterUndo(context, place, items) {
    const stopped = items
      .filter((i) => {
        const was = i.was as { status?: unknown; liveVersion?: unknown; deletedAt?: unknown } | null | undefined;
        return was === null || was === undefined || was.deletedAt != null || was.liveVersion == null || (was.status !== 'published' && was.status !== 'paused');
      })
      .map((i) => i.recordId);
    if (stopped.length === 0) return;
    const db = dbOf(context);
    const running = (ids: readonly string[] | null) =>
      one<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM workflows
          WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL AND live_version IS NOT NULL AND status IN ('published', 'paused')
            AND ($3::uuid[] IS NULL OR id = ANY ($3::uuid[]))`,
        [place.accountId, place.subAccountId, ids === null ? null : [...ids]],
      ).then((r) => r?.n ?? 0);
    await refuseUndoPastAccountPlan(context, place, 'active-workflows', await running(stopped), () => running(null));
  },
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflows WHERE account_id = $1 AND id = $2 AND sub_account_id IS NOT DISTINCT FROM $3 FOR UPDATE', [place.accountId, id, place.subAccountId]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const row = await findWorkflow(db, place, id, { lock: true, trash: true });
    if (!row) throw new Error(`workflow ${id} is gone`);
    if (state === null) {
      const next = await writeRow(db, row, { deletedAt: row.deleted_at ?? (await databaseNow(db)) }, undefined, true);
      return { version: Number(next.version) };
    }
    if (!isState(state)) throw new Error('not a workflow line');
    let liveVersion = row.live_version;
    let status = state.status;
    if (state.liveVersion === null) liveVersion = null;
    else if (state.liveVersion !== row.live_version) {
      const old = await versionOf(db, row, state.liveVersion);
      if (old) {
        const definition = Definition.parse(old.definition);
        liveVersion = (await addVersion(db, row, definition, 'undo', old.number, old.pins, recordedContracts(old.contracts, definition))).number;
      }
    }
    if (liveVersion === null && status !== 'draft') status = 'draft';
    const next = await writeRow(db, row, {
      name: state.name,
      type: state.type,
      folderId: state.folderId,
      status,
      liveVersion,
      draft: Definition.parse(state.draft),
      stepRevisions: state.stepRevisions,
      bindings: state.bindings,
      notes: state.notes,
      deletedAt: state.deletedAt === null ? null : new Date(state.deletedAt),
      revision: state.revision,
    }, undefined, true);
    return { version: Number(next.version) };
  },
  async describe(db, place, id) {
    const row = await findWorkflow(db, place, id, { trash: true });
    return row ? `it is now "${row.name}", ${row.status}` : '';
  },
};
