// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { copyAllowedIn, copyTarget } from '@mados/copying';
import { databaseNow } from '@mados/db';
import { EXAMPLE_ID, type RecordUndoTarget } from '@mados/record-core';
import { kept, queryBoolean, sameValue, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { bindingsFor, renameSteps, type StoredBinding } from '../definition.ts';
import { Definition, Folder, Id, Instant, ItemResult, Key, Notes, PageInput, Problem, StickyColour, WorkflowStatus, WorkflowSummary, listParam, type Step } from '../schemas.ts';
import {
  dbOf,
  findWorkflow,
  foldersOf,
  insertWorkflow,
  invalid,
  iso,
  json,
  lastChanges,
  notFound,
  pathOf,
  saveWorkflow,
  scopeOf,
  toWorkflow,
  workflowOr404,
  type FolderRow,
  type LastChange,
  type Scope,
  type WorkflowRow,
} from '../store.ts';
import { MODULE, workflowTool, type WorkflowsDeps } from './common.ts';
import { folderOr404, problemsOf, show } from './workflows.ts';
import { Workflow } from '../schemas.ts';

export const FOLDER_KIND = 'workflow-folder';
const NOTE_LIMIT = 5_000;

const FOLDER_COLUMNS = 'id, name, parent_id, sub_account_id, version, deleted_at';

async function lockFolder(db: ClientBase, scope: Scope, id: string): Promise<FolderRow> {
  const { rows } = await db.query<FolderRow>(`SELECT ${FOLDER_COLUMNS} FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE`, [
    scope.accountId,
    scope.subAccountId,
    id,
  ]);
  const row = rows[0];
  if (!row) throw notFound();
  return row;
}

function folderState(row: FolderRow) {
  return { name: row.name, parentId: row.parent_id, deletedAt: iso(row.deleted_at) };
}

function logFolder(context: ToolContext, before: FolderRow | null, after: FolderRow): void {
  context.activity.change({
    recordKind: FOLDER_KIND,
    recordId: after.id,
    subAccountId: after.sub_account_id,
    before: before === null ? null : json(folderState(before)),
    after: json(folderState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

async function writeFolder(db: ClientBase, scope: Scope, id: string, next: { name: string; parentId: string | null; deletedAt: Date | null }): Promise<FolderRow> {
  const { rows } = await db.query<FolderRow>(
    `UPDATE workflow_folders SET name = $4, parent_id = $5, deleted_at = $6, version = version + 1
      WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 RETURNING ${FOLDER_COLUMNS}`,
    [scope.accountId, scope.subAccountId, id, next.name, next.parentId, next.deletedAt],
  );
  const row = rows[0];
  if (!row) throw new Error('the folder went missing while locked');
  return row;
}

async function nameTaken(db: ClientBase, scope: Scope, parentId: string | null, name: string, except: string | null): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND parent_id IS NOT DISTINCT FROM $3
        AND lower(name) = lower($4) AND deleted_at IS NULL AND id IS DISTINCT FROM $5`,
    [scope.accountId, scope.subAccountId, parentId, name, except],
  );
  return rows.length > 0;
}

function folderOut(folders: Map<string, FolderRow>, row: FolderRow) {
  return { id: row.id, name: row.name, parentId: row.parent_id, path: pathOf(new Map(folders).set(row.id, row), row.id) };
}

export const folderUndoTarget: RecordUndoTarget = {
  account: { module: 'workflows', action: 'edit' },
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 FOR UPDATE', [place.accountId, place.subAccountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const { rows } = await db.query<FolderRow>(`SELECT ${FOLDER_COLUMNS} FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3`, [place.accountId, place.subAccountId, id]);
    const row = rows[0];
    if (!row) throw new Error(`folder ${id} is gone`);
    const s = state as { name?: string; parentId?: string | null; deletedAt?: string | null } | null;
    const next = await writeFolder(db, place, id, s === null ? { name: row.name, parentId: row.parent_id, deletedAt: row.deleted_at ?? (await databaseNow(db)) } : { name: s.name ?? row.name, parentId: s.parentId ?? null, deletedAt: s.deletedAt ? new Date(s.deletedAt) : null });
    return { version: Number(next.version) };
  },
};

async function summary(db: ClientBase, folders: Map<string, FolderRow>, row: WorkflowRow, change: LastChange | undefined) {
  const shown = await toWorkflow(db, row, { folders });
  return {
    id: shown.id,
    name: shown.name,
    type: shown.type,
    status: shown.status,
    folderId: shown.folderId,
    folderPath: shown.folderPath,
    liveVersion: shown.liveVersion,
    lastPublished: shown.lastPublished,
    counts: shown.counts,
    createdAt: shown.createdAt,
    deletedAt: shown.deletedAt,
    triggers: shown.draft.triggers.map((t) => ({ id: t.id, kind: t.kind })),
    updatedAt: iso(change?.at ?? row.created_at) ?? shown.createdAt,
    updatedBy: change?.by ?? null,
    deletedBy: row.deleted_at === null ? null : (change?.by ?? null),
  };
}

export function organiseTools(deps: WorkflowsDeps) {
  const folderCreate = workflowTool({
    name: 'workflows.folders.create',
    title: 'Add a workflow folder',
    description: 'Adds a folder, at the top level or inside another. Names are unique in a folder, in any letter case.',
    input: z.object({ name: z.string(), parentId: Id.optional() }),
    output: Folder,
    scope: 'either',
    tables: ['workflow_folders'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ name: 'Sales' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const name = input.name.trim();
      if (!name) throw invalid('name', 'A folder needs a name.');
      const parentId = input.parentId ?? null;
      if (parentId !== null) await lockFolder(db, scope, parentId);
      if (await nameTaken(db, scope, parentId, name, null)) throw invalid('name', `The name "${name}" is taken in that folder.`);
      const { rows } = await db.query<FolderRow>(
        `INSERT INTO workflow_folders (account_id, sub_account_id, id, name, parent_id) VALUES ($1, $2, $3, $4, $5) RETURNING ${FOLDER_COLUMNS}`,
        [scope.accountId, scope.subAccountId, uuidv7(), name, parentId],
      );
      const row = rows[0] as FolderRow;
      logFolder(context, null, row);
      return folderOut(await foldersOf(db, scope), row);
    },
  });

  const folderUpdate = workflowTool({
    name: 'workflows.folders.update',
    title: 'Rename or move a workflow folder',
    description: 'Renames a folder or moves it into another folder (never into itself or one inside it).',
    input: z.object({ id: Id, name: z.string().optional(), parentId: Id.nullable().optional() }),
    output: Folder,
    scope: 'either',
    tables: ['workflow_folders'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Sales' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const row = await lockFolder(db, scope, input.id);
      const name = input.name === undefined ? row.name : input.name.trim();
      if (!name) throw invalid('name', 'A folder needs a name.');
      const parentId = input.parentId === undefined ? row.parent_id : input.parentId;
      if (parentId !== null) {
        await lockFolder(db, scope, parentId);
        const folders = await foldersOf(db, scope);
        let at: string | null = parentId;
        const seen = new Set<string>();
        while (at !== null && !seen.has(at)) {
          if (at === row.id) throw invalid('parentId', 'A folder cannot go inside itself or a folder inside it.');
          seen.add(at);
          at = folders.get(at)?.parent_id ?? null;
        }
      }
      if (name === row.name && parentId === row.parent_id) return kept(context, folderOut(await foldersOf(db, scope), row));
      if (await nameTaken(db, scope, parentId, name, row.id)) throw invalid('name', `The name "${name}" is taken in that folder.`);
      const next = await writeFolder(db, scope, row.id, { name, parentId, deletedAt: null });
      logFolder(context, row, next);
      return folderOut(await foldersOf(db, scope), next);
    },
  });

  const folderDelete = workflowTool({
    name: 'workflows.folders.delete',
    title: 'Delete a workflow folder',
    description: 'Deletes a folder. Its workflows and folders move up one level; no workflow is deleted.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, movedWorkflows: z.array(Id), movedFolders: z.array(Id) }),
    scope: 'either',
    tables: ['workflow_folders', 'workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const row = await lockFolder(db, scope, input.id);
      const { rows: inside } = await db.query<WorkflowRow>(
        'SELECT id FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND folder_id = $3 ORDER BY id',
        [scope.accountId, scope.subAccountId, row.id],
      );
      const movedWorkflows: string[] = [];
      for (const { id } of inside) {
        const w = await findWorkflow(db, scope, id, { lock: true, trash: true });
        if (!w) continue;
        await saveWorkflow(context, w, { folderId: row.parent_id });
        movedWorkflows.push(id);
      }
      const { rows: children } = await db.query<FolderRow>(
        `SELECT ${FOLDER_COLUMNS} FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND parent_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
        [scope.accountId, scope.subAccountId, row.id],
      );
      const movedFolders: string[] = [];
      for (const child of children) {
        let name = child.name;
        for (let n = 2; await nameTaken(db, scope, row.parent_id, name, child.id); n++) name = `${child.name} (${n})`;
        logFolder(context, child, await writeFolder(db, scope, child.id, { name, parentId: row.parent_id, deletedAt: null }));
        movedFolders.push(child.id);
      }
      logFolder(context, row, await writeFolder(db, scope, row.id, { name: row.name, parentId: row.parent_id, deletedAt: (await databaseNow(db)) }));
      return { id: row.id, movedWorkflows, movedFolders };
    },
  });

  const move = workflowTool({
    name: 'workflows.move',
    title: 'Move workflows to a folder',
    description: 'Moves workflows into a folder, or to the top level with folderId null. One result per workflow.',
    input: z.object({ ids: z.array(Id).min(1), folderId: Id.nullable() }),
    output: z.object({ results: z.array(ItemResult) }),
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ ids: [EXAMPLE_ID], folderId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.folderId !== null) await folderOr404(db, scope, input.folderId);
      const results = [];
      let moved = 0;
      for (const id of input.ids) {
        const row = await findWorkflow(db, scope, id, { lock: true });
        if (!row) results.push({ id, ok: false, error: { code: 'not_found', message: 'Not found.' } });
        else if (row.folder_id === input.folderId) results.push({ id, ok: true, error: null });
        else {
          await saveWorkflow(context, row, { folderId: input.folderId });
          moved++;
          results.push({ id, ok: true, error: null });
        }
      }
      if (results.every((r) => r.error?.code === 'not_found')) throw notFound();
      return moved === 0 ? kept(context, { results }) : { results };
    },
  });

  const notes = workflowTool({
    name: 'workflows.notes.update',
    title: 'Change a workflow\'s notes',
    description: 'Sets the workflow\'s note, a note per step (null removes one) or the sticky notes on the canvas, each with its colour (yellow unless given). Notes travel with the workflow and its file but never change how it runs, and make no version.',
    input: z.object({
      workflowId: Id,
      workflow: z.string().nullable().optional(),
      steps: z.record(z.string(), z.string().nullable()).optional(),
      sticky: z.array(z.object({ id: Id.optional(), text: z.string(), nearStepId: Key.nullable(), color: StickyColour.optional() })).optional(),
    }),
    output: Notes,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ workflowId: EXAMPLE_ID, workflow: 'Ask Sam before changing.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId, { lock: true });
      const tooLong = (path: string, text: string | null | undefined) => {
        if (typeof text === 'string' && text.length > NOTE_LIMIT) throw invalid(path, `A note is at most 5,000 characters; this one has ${text.length.toLocaleString('en')}.`);
      };
      tooLong('workflow', input.workflow);
      for (const [id, text] of Object.entries(input.steps ?? {})) tooLong(`steps.${id}`, text);
      (input.sticky ?? []).forEach((n, i) => tooLong(`sticky.${i}.text`, n.text));
      const next: Notes = { workflow: row.notes.workflow, steps: { ...row.notes.steps }, sticky: row.notes.sticky };
      if (input.workflow !== undefined) next.workflow = input.workflow;
      for (const [id, text] of Object.entries(input.steps ?? {})) {
        if (text === null) delete next.steps[id];
        else next.steps[id] = text;
      }
      if (input.sticky !== undefined) next.sticky = input.sticky.map((n) => ({ id: n.id ?? uuidv7(), text: n.text, nearStepId: n.nearStepId, ...(n.color && n.color !== 'yellow' ? { color: n.color } : {}) }));
      if (sameValue(next, row.notes)) return kept(context, row.notes);
      return (await saveWorkflow(context, row, { notes: next })).notes;
    },
  });

  const list = workflowTool({
    name: 'workflows.list',
    title: 'List workflows',
    askedAs: ['which workflows are running', 'list workflows', 'my workflows', 'running workflows', 'active workflows', 'automations'],
    description:
      "Use this to find workflows, newest first, by name (q), status, folder (or the top level alone: topLevel), trigger, action (a step kind in the draft: stepKind), who last changed them (updatedBy, a User) or when they were made (createdFrom, createdTo), a page at a time (cursor). Returns each workflow's id, name, status, when it was made and last changed and by whom, with every folder.",
    input: PageInput.extend({
      q: z.string().optional(),
      status: listParam(WorkflowStatus).optional(),
      folderId: Id.optional(),
      topLevel: queryBoolean().optional(),
      triggerKind: z.string().optional(),
      stepKind: listParam(z.string().min(1)).optional(),
      updatedBy: Id.optional(),
      createdFrom: Instant.optional(),
      createdTo: Instant.optional(),
      templateId: Id.optional(),
      trash: queryBoolean().optional(),
    }),
    output: z.object({ workflows: z.array(WorkflowSummary), cursor: z.string().nullable(), count: z.number().int(), folders: z.array(Folder) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ q: 'welcome' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.folderId !== undefined) await folderOr404(db, scope, input.folderId);
      if (input.folderId !== undefined && input.topLevel === true) throw invalid('topLevel', 'Ask for one folder or for the top level, not both.');
      if (input.createdFrom && input.createdTo && Date.parse(input.createdFrom) > Date.parse(input.createdTo)) throw invalid('createdFrom', 'The date filter starts after it ends: "createdFrom" is later than "createdTo".');
      const after = input.cursor ?? null;
      if (after !== null && !(Id.safeParse(after).success && (await db.query('SELECT 1 FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3', [scope.accountId, scope.subAccountId, after])).rows.length > 0)) {
        throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      }
      const { rows } = await db.query<WorkflowRow & { after_cursor: boolean }>(
        `SELECT account_id, sub_account_id, id, name, type, folder_id, status, live_version, revision, draft, step_revisions, bindings, notes, inbound, shared, version, created_at, deleted_at,
                ($9::uuid IS NULL OR (created_at, id) < (SELECT c.created_at, c.id FROM workflows c WHERE c.account_id = $1 AND c.id = $9)) AS after_cursor
           FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND (deleted_at IS NOT NULL) = $3
            AND ($4::text IS NULL OR strpos(lower(name), lower($4)) > 0) AND ($5::uuid IS NULL OR folder_id = $5)
            AND ($6::timestamptz IS NULL OR created_at >= $6) AND ($7::timestamptz IS NULL OR created_at <= $7) AND (NOT $8::boolean OR folder_id IS NULL)
          ORDER BY created_at DESC, id DESC`,
        [scope.accountId, scope.subAccountId, input.trash === true, input.q ?? null, input.folderId ?? null, input.createdFrom ?? null, input.createdTo ?? null, input.topLevel === true, after],
      );
      let matching = rows.filter((row) => {
        if (input.status && !input.status.includes(row.status)) return false;
        const draft = Definition.parse(row.draft);
        if (input.triggerKind && !draft.triggers.some((t) => t.kind === input.triggerKind)) return false;
        if (input.stepKind && input.stepKind.length > 0 && !draft.steps.some((s) => input.stepKind?.includes(s.kind))) return false;
        if (input.templateId && !draft.steps.some((s) => s.kind === 'send' && (s.emailTemplateId === input.templateId || s.templateId === input.templateId))) return false;
        return true;
      });
      let changes = input.updatedBy === undefined ? null : await lastChanges(db, scope, matching.map((r) => r.id));
      if (changes !== null && input.updatedBy !== undefined) {
        const user = input.updatedBy;
        const found = changes;
        matching = matching.filter((row) => {
          const change = found.get(row.id);
          return change !== undefined && ((change.by.kind === 'user' && change.by.id === user) || change.onBehalfOf === user);
        });
      }
      const size = Math.min(Math.max(input.limit ?? 50, 1), 200);
      const rest = matching.filter((row) => row.after_cursor);
      const page = rest.slice(0, size);
      const cursor = rest.length > size ? (page.at(-1)?.id ?? null) : null;
      changes ??= await lastChanges(db, scope, page.map((r) => r.id));
      const folders = await foldersOf(db, scope);
      const workflows = [];
      for (const row of page) workflows.push(await summary(db, folders, row, changes.get(row.id)));
      const live = [...folders.values()].filter((row) => row.deleted_at === null).sort((a, b) => a.name.localeCompare(b.name));
      return { workflows, cursor, count: matching.length, folders: live.map((row) => folderOut(folders, row)) };
    },
  });

  const bulk = workflowTool({
    name: 'workflows.bulk',
    title: 'Act on many workflows',
    description:
      'Moves, pauses, publishes, drafts or deletes many workflows, with a result for each; a refused publish carries its problems. draft takes each published or paused one back to draft (unpublished: nothing new enrols); one already a draft is kept. Each workflow goes through the tool for its action (workflows.move, workflows.pause, workflows.publish, workflows.unpublish, workflows.delete), with that tool\'s right and approval: a publish needs the right to publish, and an internal assistant\'s publish waits for a person. An internal assistant deleting more than 20 needs a person\'s approval.',
    input: z.object({ ids: z.array(Id).min(1), action: z.enum(['move', 'pause', 'publish', 'draft', 'delete']), folderId: Id.nullable().optional() }),
    output: z.object({ results: z.array(ItemResult.extend({ problems: z.array(Problem).default([]) })) }),
    scope: 'either',
    tables: ['workflows', 'workflow_versions', 'workflow_enrollments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    calls: ['workflows.move', 'workflows.pause', 'workflows.publish', 'workflows.unpublish', 'workflows.delete'],
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => input.action === 'delete' && input.ids.length > 20 },
    examples: [{ ids: [EXAMPLE_ID], action: 'pause' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.action === 'move') {
        if (input.folderId === undefined) throw invalid('folderId', 'Moving needs a folder, or null for the top level.');
        if (input.folderId !== null) await folderOr404(db, scope, input.folderId);
      }
      const results: { id: string; ok: boolean; error: { code: string; message: string } | null; problems: z.output<typeof Problem>[] }[] = [];
      let done = 0;
      for (const id of input.ids) {
        if (input.action === 'draft') {
          const row = await findWorkflow(db, scope, id);
          if (row && (row.status === 'draft' || row.status === 'unpublished')) {
            results.push({ id, ok: true, error: null, problems: [] });
            continue;
          }
        }
        const [tool, args] =
          input.action === 'move'
            ? ['workflows.move', { ids: [id], folderId: input.folderId ?? null }]
            : input.action === 'pause'
              ? ['workflows.pause', { id }]
              : input.action === 'publish'
                ? ['workflows.publish', { id }]
                : input.action === 'draft'
                  ? ['workflows.unpublish', { id }]
                  : ['workflows.delete', { id, confirm: false }];
        const out = await context.tools.call(tool, args, { key: id });
        if (out.ok) {
          results.push({ id, ok: true, error: null, problems: [] });
          done++;
          continue;
        }
        if (out.error.code === 'approval_required') throw new ToolError(out.error);
        const row = input.action === 'publish' && out.error.code === 'invalid_input' ? await findWorkflow(db, scope, id) : null;
        results.push({ id, ok: false, error: { code: out.error.code, message: out.error.message }, problems: row ? await problemsOf(context, deps, row) : [] });
      }
      if (done === 0 && input.action === 'draft' && results.every((r) => r.ok)) return kept(context, { results });
      if (done === 0) throw new ToolError({ code: 'invalid_input', message: `No workflow changed: ${results.map((r) => r.error?.message).join(' ')}`, fields: [{ path: 'ids', message: 'No workflow changed.' }] });
      return { results };
    },
  });

  const copy = workflowTool({
    name: 'workflows.copy',
    title: 'Copy a workflow',
    description:
      'Copies a workflow\'s draft as a new draft named "<name> (copy)" unless named. Into another Sub-account (called at Account scope, within the caller\'s reach), its references to Sub-account objects become bindings to choose.',
    input: z.object({ id: Id, toSubAccountId: Id.optional(), name: z.string().optional() }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const source = await sourceOf(db, scope, input.id);
      if (source.sub_account_id !== null) await copyAllowedIn(context, 'workflows.get', source.sub_account_id);
      const target: Scope = { accountId: scope.accountId, subAccountId: await copyTarget(context, { to: input.toSubAccountId, from: source.sub_account_id, path: 'toSubAccountId', as: 'workflows.copy' }) };
      if (source.deleted_at !== null) throw invalid('id', 'This workflow is in the trash; restore it before copying it.');
      const draft = Definition.parse(source.draft);
      const moved = target.subAccountId !== source.sub_account_id;
      const bindings: StoredBinding[] = moved ? bindingsFor(draft) : source.bindings;
      const name = input.name?.trim() || `${source.name} (copy)`;
      const row = await insertWorkflow(context, target, { name, type: source.type, folderId: moved ? null : source.folder_id, draft, bindings, notes: source.notes });
      return show(context, deps, row);
    },
  });

  const stepsCopy = workflowTool({
    name: 'workflows.steps.copy',
    title: 'Copy steps into a workflow',
    description: 'Copies steps of one workflow into another\'s draft, with new ids, in the order given, after a chosen step (null: at the start).',
    input: z.object({ fromId: Id, stepIds: z.array(Key).min(1), toId: Id, afterStepId: Key.nullable() }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ fromId: EXAMPLE_ID, stepIds: ['tag1'], toId: EXAMPLE_ID, afterStepId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const from = await workflowOr404(db, scope, input.fromId);
      const to = input.toId === input.fromId ? await workflowOr404(db, scope, input.toId, { lock: true }) : await workflowOr404(db, scope, input.toId, { lock: true });
      const source = Definition.parse(from.draft);
      const picked: Step[] = input.stepIds.map((id, n) => {
        const step = source.steps.find((s) => s.id === id);
        if (!step) throw invalid(`stepIds.${n}`, `${from.name} has no step ${id}.`);
        return step;
      });
      const draft = Definition.parse(to.draft);
      const taken = new Set([...draft.steps, ...draft.triggers].map((s) => s.id));
      const fresh = (old: string) => {
        let id = `${old.slice(0, 50)}-c`;
        for (let n = 2; taken.has(id); n++) id = `${old.slice(0, 50)}-c${n}`;
        taken.add(id);
        return id;
      };
      const copies = renameSteps(picked, fresh);
      const after = input.afterStepId === null ? null : draft.steps.find((s) => s.id === input.afterStepId);
      if (input.afterStepId !== null && !after) throw invalid('afterStepId', `${to.name} has no step ${input.afterStepId}.`);
      const linear = (s: Step) => !('branches' in s && Array.isArray((s as { branches?: unknown }).branches)) && s.kind !== 'goto';
      const rest = after ? ((after as { next?: string | null }).next ?? null) : (draft.triggers[0]?.start ?? draft.steps[0]?.id ?? null);
      copies.forEach((copy, i) => {
        if (linear(copy)) (copy as { next?: string | null }).next = copies[i + 1]?.id ?? rest;
      });
      const steps = [...draft.steps];
      const at = after ? steps.indexOf(after) + 1 : 0;
      if (after && linear(after)) (steps[at - 1] as { next?: string | null }).next = copies[0]?.id ?? null;
      steps.splice(at, 0, ...copies);
      const triggers = after === null && copies[0] ? draft.triggers.map((t) => (t.start === rest ? { ...t, start: copies[0]?.id ?? t.start } : t)) : draft.triggers;
      const next = Definition.parse({ ...draft, steps, triggers });
      const revisions = { ...to.step_revisions, ...Object.fromEntries(copies.map((c) => [c.id, to.revision + 1])) };
      return show(context, deps, await saveWorkflow(context, to, { draft: next, stepRevisions: revisions, revise: true }));
    },
  });

  return [folderCreate, folderUpdate, folderDelete, move, notes, list, bulk, copy, stepsCopy];
}

async function sourceOf(db: ClientBase, scope: Scope, id: string): Promise<WorkflowRow> {
  const own = await findWorkflow(db, scope, id, { trash: true });
  if (own) return own;
  if (scope.subAccountId === null) {
    const { rows } = await db.query<{ sub_account_id: string }>('SELECT sub_account_id FROM workflows WHERE account_id = $1 AND id = $2', [scope.accountId, id]);
    const found = rows[0];
    if (found) {
      const row = await findWorkflow(db, { accountId: scope.accountId, subAccountId: found.sub_account_id }, id, { trash: true });
      if (row) return row;
    }
  }
  throw notFound();
}

