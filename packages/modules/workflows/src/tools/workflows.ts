// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, actingUser, unresolvedReferences } from '@mados/record-core';
import { ToolError, kept, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  applyBinding,
  bindingsFor,
  draftProblems,
  invalidFields,
  liveBindings,
  parseDefinition,
  refusalPath,
  replaceText,
  same,
  type StoredBinding,
} from '../definition.ts';
import { contractsFor, type Contracts } from '../contracts.ts';
import { UNPUBLISHED_REASON, endEnrollments, findEnrollments } from '../enrollments.ts';
import { loopKey } from '../running.ts';
import { unsignedAddressProblems } from '../inbound.ts';
import { READINESS_READS, TRIGGER_OPTION_READS, channelPairProblems, lookedUpProblems, lookupOf, mergeFieldWarnings, readinessWarnings, pinsOf, requireStepRights, savedInputProblems, stoppedKey, unknownSenders } from '../publishing.ts';
import { DEFINITION_EXAMPLE, Definition, DefinitionInput, Id, Key, Problem, Settings, VersionSummary, Workflow, type Definition as Def } from '../schemas.ts';
import {
  addVersion,
  dbOf,
  forbidden,
  insertWorkflow,
  invalid,
  saveWorkflow,
  scopeOf,
  toWorkflow,
  versionOf,
  versionSummary,
  workflowOr404,
  type Scope,
  type VersionRow,
  type WorkflowRow,
} from '../store.ts';
import { MODULE, checkType, closedToolReason, dateFieldsOf, mayDo, workflowTool, type WorkflowsDeps } from './common.ts';
import { readFile } from './files.ts';
import { databaseNow } from '@mados/db';

export async function show(context: ToolContext, deps: WorkflowsDeps, row: WorkflowRow): Promise<Workflow> {
  const scope = { accountId: row.account_id, subAccountId: row.sub_account_id };
  return toWorkflow(dbOf(context), row, { mayEdit: await mayDo(context, scope, MODULE, 'edit'), hookBase: deps.hookBase });
}

export async function parseOptions(context: ToolContext, deps: WorkflowsDeps, scope: Scope) {
  const dates = await dateFieldsOf(dbOf(context), scope);
  return { closedTool: closedToolReason(deps.catalogue), dateFields: () => dates };
}

export async function problemsOf(context: ToolContext, deps: WorkflowsDeps, row: WorkflowRow, definition: Def = Definition.parse(row.draft), rollback = false): Promise<Problem[]> {
  const scope = { accountId: row.account_id, subAccountId: row.sub_account_id };
  const isDraft = same(definition, Definition.parse(row.draft));
  const bindings = isDraft ? liveBindings(definition, row.bindings) : [];
  return [
    ...draftProblems(definition, { workflowId: row.id, bindings, rollback }),
    ...(await lookedUpProblems(context, deps, scope, row.id, definition)),
    ...(await unsignedAddressProblems(dbOf(context), row.inbound, definition)),
  ];
}

function requireUnlocked(row: WorkflowRow): void {
  if (row.shared?.locked) throw forbidden('The Account locked this shared workflow; only the Account can change it.');
}

export async function publishRow(
  context: ToolContext,
  deps: WorkflowsDeps,
  row: WorkflowRow,
  from: { definition: Def; kind: 'rollback'; copiedFrom: number; pins: VersionRow['pins']; contracts: Contracts } | null = null,
): Promise<{ row: WorkflowRow; version: VersionSummary }> {
  const definition = from?.definition ?? Definition.parse(row.draft);
  const problems = await problemsOf(context, deps, row, definition, from !== null);
  if (problems.length) {
    const what = from ? `Version ${from.copiedFrom}` : 'The draft';
    throw invalidFields(
      problems.map((p) => ({ path: refusalPath(p), message: p.message })),
      `${what} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`} to fix before it can go live: ${problems.map((p) => p.message).join(' ')}`,
    );
  }
  const scope = { accountId: row.account_id, subAccountId: row.sub_account_id };
  await requireStepRights(context, deps, scope, definition);
  const contracts = from?.contracts ?? contractsFor(definition, deps.stepContracts);
  const pins = from?.pins ?? (await pinsOf(context, definition));
  const version = await addVersion(dbOf(context), row, definition, from?.kind ?? 'publish', from?.copiedFrom ?? null, pins, contracts);
  const next = await saveWorkflow(context, row, { liveVersion: version.number, status: row.status === 'paused' ? 'paused' : 'published' });
  await dbOf(context).query('UPDATE workflow_attention SET step_id = NULL WHERE account_id = $1 AND workflow_id = $2 AND step_id IS NOT NULL', [row.account_id, row.id]);
  context.activity.event({ type: 'workflows.published', schemaVersion: 1, data: { workflowId: row.id, version: version.number, attentionResolved: stoppedKey(row.id) } });
  return { row: next, version: versionSummary(version) };
}

export const PUBLISHES = { kind: 'bulk-send', agentsOnly: true } as const;


const DEFINITION_HELP =
  'A definition is { "format": 1, "triggers": [...], "steps": [...], "settings": {} }: each trigger is { "id", "kind" (workflows.triggers.list names them and their options), "options", "filter": null, "start": <the id of the first step> }, and each step is { "id", "kind" (workflows.steps.list names them, and gives the fields of the kinds it is asked for), ..., "next": <the id of the step after it, or null at the end> }. For example, two days after a tag is added, find the open Opportunity, mark the conversation read, log the follow-up call and add another tag: ' +
  JSON.stringify(DEFINITION_EXAMPLE) +
  '. A tool step calls any tool of workflows.tools.list, which gives the inputs of the tools it is asked for; workflows.validate names every problem of a draft by step and field.';

export function workflowTools(deps: WorkflowsDeps) {
  const create = workflowTool({
    name: 'workflows.create',
    title: 'Create a workflow',
    description:
      'Adds a draft workflow, in the Sub-account or (at Account scope) for the whole Account, from a blank canvas or a ready-made definition: an exported file\'s text, or a Workflow definition. A file\'s references to another Sub-account\'s objects become bindings to choose before publishing. A whole workflow can be given at once in from, then published with workflows.publish. type is "marketing" or "informational:<category>" (such as "informational:reminders"): what its messages are sent for. ' + DEFINITION_HELP,
    input: z.object({
      name: z.string(),
      type: z.string().describe('What its messages are sent for: "marketing", or "informational:<category>" such as "informational:reminders".'),
      folderId: Id.optional(),
      from: z.union([z.string(), DefinitionInput]).optional(),
    }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ name: 'Welcome series', type: 'marketing' }],
    handler: async (input, context) => {
      const scope = scopeOf(context);
      const db = dbOf(context);
      const name = input.name.trim();
      if (!name) throw invalid('name', 'A workflow needs a name.');
      if (name.length > 200) throw invalid('name', 'A workflow name is at most 200 characters.');
      const type = checkType(input.type);
      if (input.folderId !== undefined) await folderOr404(db, scope, input.folderId);
      let draft: Def = Definition.parse({});
      let bindings: StoredBinding[] = [];
      let notes;
      if (typeof input.from === 'string') {
        const file = readFile(input.from, 'from', await parseOptions(context, deps, scope));
        draft = file.definition;
        bindings = bindingsFor(draft);
        notes = file.notes;
      } else if (input.from !== undefined) {
        draft = parseDefinition(input.from, 'from', await parseOptions(context, deps, scope));
      }
      if (typeof input.from !== 'string') await checkRescheduleCalendars(context, draft, 'from');
      await refuseChannelPairs(context, deps, draft, 'from');
      const row = await insertWorkflow(context, scope, { name, type, folderId: input.folderId ?? null, draft, bindings, ...(notes ? { notes } : {}) });
      return show(context, deps, row);
    },
  });

  const get = workflowTool({
    name: 'workflows.get',
    title: 'Read a workflow',
    description: "A workflow with its draft definition, live version, bindings, notes and counts, and whether you chose a Notification when one of its steps fails (failureNotify, workflows.failure-notifications.set).",
    input: z.object({ id: Id }),
    output: Workflow.extend({ failureNotify: z.boolean() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const row = await workflowOr404(db, scope, input.id);
      const userId = actingUser(context.tenant);
      const { rows: watching } =
        userId === null || scope.subAccountId === null
          ? { rows: [] }
          : await db.query<{ notify: boolean }>('SELECT notify FROM workflow_failure_watchers WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND user_id = $4', [
              scope.subAccountId,
              scope.accountId,
              row.id,
              userId,
            ]);
      return { ...(await show(context, deps, row)), failureNotify: watching[0]?.notify ?? false };
    },
  });

  const update = workflowTool({
    name: 'workflows.update',
    title: 'Change a workflow\'s draft',
    description:
      'Changes the draft: its name or type, the whole definition (refused when basedOn is older than the draft), a patch of named steps and triggers (only steps someone else changed since basedOn are refused), a find and replace across every step, or the bindings a copied workflow needs. The live version never changes until the draft is published. ' + DEFINITION_HELP,
    input: z.object({
      id: Id,
      basedOn: z.number().int().optional(),
      name: z.string().optional(),
      type: z.string().optional(),
      definition: DefinitionInput.optional(),
      patch: z
        .object({
          steps: z.array(z.record(z.string(), z.unknown())).optional(),
          removeSteps: z.array(Key).optional(),
          triggers: z.array(z.record(z.string(), z.unknown())).optional(),
          removeTriggers: z.array(Key).optional(),
          settings: z.record(z.string(), z.unknown()).optional(),
        })
        .optional(),
      replace: z.object({ find: z.string().min(1), with: z.string() }).optional(),
      bindings: z.record(z.string(), Id).optional(),
    }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Welcome series' }],
    handler: async (input, context) => {
      const scope = scopeOf(context);
      const db = dbOf(context);
      const row = await workflowOr404(db, scope, input.id, { lock: true });
      requireUnlocked(row);
      const options = await parseOptions(context, deps, scope);
      let draft = Definition.parse(row.draft);
      const revisions = { ...row.step_revisions };
      const nextRevision = row.revision + 1;
      let bindings = [...row.bindings];
      const name = input.name === undefined ? row.name : input.name.trim();
      if (!name) throw invalid('name', 'A workflow needs a name.');
      const type = input.type === undefined ? row.type : checkType(input.type);

      if (input.definition !== undefined) {
        if (input.basedOn !== undefined && input.basedOn !== row.revision) {
          throw invalid('basedOn', `The draft changed since revision ${input.basedOn}; it is at revision ${row.revision}. Read it again, or send a patch of the steps you changed.`);
        }
        draft = parseDefinition(input.definition, 'definition', options);
      }
      if (input.patch !== undefined) draft = applyPatch(draft, input.patch, input.basedOn, revisions, options);
      if (input.replace !== undefined) {
        const replaced = replaceText(draft, input.replace.find, input.replace.with);
        if (replaced.changed === 0) throw invalid('replace.find', `No step or trigger holds "${input.replace.find}".`);
        draft = Definition.parse(replaced.definition);
      }
      for (const [key, value] of Object.entries(input.bindings ?? {})) {
        const at = bindings.findIndex((b) => b.key === key);
        const binding = bindings[at];
        if (!binding) throw invalid(`bindings.${key}`, `This workflow has no binding ${key}.`);
        await requireBound(context, binding, value, row.id, draft);
        bindings[at] = { ...binding, value };
        draft = applyBinding(draft, binding, value);
      }
      bindings = liveBindings(draft, bindings);
      for (const item of [...draft.steps, ...draft.triggers]) {
        const old = [...Definition.parse(row.draft).steps, ...Definition.parse(row.draft).triggers].find((o) => o.id === item.id);
        if (!old || !same(old, item)) revisions[item.id] = nextRevision;
      }
      const draftChanged = !same(draft, Definition.parse(row.draft));
      if (draftChanged) {
        await checkRescheduleCalendars(context, draft, 'definition', Definition.parse(row.draft));
        await refuseChannelPairs(context, deps, draft, 'definition');
      }
      if (!draftChanged && name === row.name && type === row.type && same(bindings, row.bindings)) return kept(context, await show(context, deps, row));
      const next = await saveWorkflow(context, row, { name, type, draft, bindings, stepRevisions: revisions, revise: draftChanged });
      return show(context, deps, next);
    },
  });

  const validate = workflowTool({
    name: 'workflows.validate',
    title: 'Check a draft',
    description:
      'Every problem that stops the draft from being published, each with the place in the definition it is about, and the warnings that do not: a merge field nothing knows (it will be empty, or its fallback, when the step runs), an AI call step whose AI agent is not live, a step that calls or texts in a Sub-account with no phone number, and a Book appointment step whose given time is no date and time (a date alone names none).',
    input: z.object({ id: Id }),
    output: z.object({ problems: z.array(Problem), warnings: z.array(Problem) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [...READINESS_READS, ...TRIGGER_OPTION_READS],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await workflowOr404(dbOf(context), scopeOf(context), input.id);
      const problems = await problemsOf(context, deps, row);
      const draft = Definition.parse(row.draft);
      return { problems, warnings: [...(await mergeFieldWarnings(context, scopeOf(context), draft)), ...(await readinessWarnings(context, scopeOf(context), draft))] };
    },
  });

  const publish = workflowTool({
    name: 'workflows.publish',
    title: 'Publish a workflow',
    description:
      'Publishes the draft as a new Workflow version, live at once for new Enrollments; running Enrollments stay on their version. Refused with every problem in the draft, or when the publisher\'s Role lacks a right a step needs, or when it would start running past the Account\'s Plan\'s limit on active workflows (Free: 5 published or paused), naming the limit and the Plan that allows more. A merge field nothing knows never refuses it: it is answered in warnings (as workflows.validate names it first), and renders empty or as its fallback. An internal assistant\'s publish waits for a person\'s approval.',
    input: z.object({ id: Id }),
    output: z.object({ workflow: Workflow, version: VersionSummary, warnings: z.array(Problem) }),
    scope: 'either',
    tables: ['workflows', 'workflow_versions', 'workflow_attention'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'publish' },
    sensitive: PUBLISHES,
    includes: [...new Set([...READINESS_READS, ...TRIGGER_OPTION_READS, 'settings.get', ACCOUNT_PLAN_LIMIT])],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await workflowOr404(dbOf(context), scopeOf(context), input.id, { lock: true });
      requireUnlocked(row);
      const out = await publishRow(context, deps, row);
      const draft = Definition.parse(row.draft);
      const warnings = [...(await mergeFieldWarnings(context, scopeOf(context), draft)), ...(await readinessWarnings(context, scopeOf(context), draft))];
      return { workflow: await show(context, deps, out.row), version: out.version, warnings };
    },
  });

  const discard = workflowTool({
    name: 'workflows.drafts.discard',
    title: 'Discard a draft',
    description: 'Puts the draft back to the live version, dropping every unpublished change.',
    input: z.object({ id: Id }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.id, { lock: true });
      requireUnlocked(row);
      if (row.live_version === null) return kept(context, await show(context, deps, row));
      const live = await versionOf(db, row, row.live_version);
      const definition = Definition.parse(live?.definition ?? {});
      if (same(definition, Definition.parse(row.draft))) return kept(context, await show(context, deps, row));
      const revisions = Object.fromEntries([...definition.steps, ...definition.triggers].map((s) => [s.id, row.revision + 1]));
      return show(context, deps, await saveWorkflow(context, row, { draft: definition, stepRevisions: revisions, revise: true }));
    },
  });

  const state = (name: string, title: string, description: string, from: readonly WorkflowRow['status'][], to: WorkflowRow['status'], refusal: string) =>
    workflowTool({
      name,
      title,
      description,
      input: z.object({ id: Id }),
      output: Workflow,
      scope: 'either',
      tables: ['workflows', 'workflow_enrollments', 'workflow_pauses'],
      actionClass: 'reversible',
      permission: { module: MODULE, action: 'edit' },
      includes: ['settings.get'],
      examples: [{ id: EXAMPLE_ID }],
      handler: async (input, context) => {
        const row = await workflowOr404(dbOf(context), scopeOf(context), input.id, { lock: true });
        if (row.status === to) return kept(context, await show(context, deps, row));
        if (!from.includes(row.status)) throw invalid('id', refusal.replace('{status}', row.status));
        const next = await saveWorkflow(context, row, { status: to });
        if (row.status === 'paused' && to === 'unpublished') {
          const held = await findEnrollments(dbOf(context), "e.account_id = $1 AND e.workflow_id = $2 AND e.status = 'active' FOR UPDATE OF e", [row.account_id, row.id]);
          await endEnrollments(context, held, UNPUBLISHED_REASON);
        }
        if (row.status === 'paused') context.activity.event({ type: 'workflows.loop.cleared', schemaVersion: 1, data: { workflowId: row.id, attentionResolved: loopKey(row.id) } });
        return show(context, deps, next);
      },
    });

  const pause = state(
    'workflows.pause',
    'Pause a workflow',
    'Pauses a published workflow: nothing new enrols, and Enrollments hold where they are until it is resumed.',
    ['published'],
    'paused',
    'Only a published workflow can be paused; this one is {status}.',
  );
  const resume = state('workflows.resume', 'Resume a workflow', 'Resumes a paused workflow: Enrollments carry on from where they held.', ['paused'], 'published', 'Only a paused workflow can be resumed; this one is {status}.');
  const unpublish = state(
    'workflows.unpublish',
    'Unpublish a workflow',
    'Stops a published workflow: nothing new enrols, and runs going on carry on to their end. A paused workflow\'s held runs end with the reason "workflow unpublished"; undoing the unpublish makes the workflow paused again and leaves those runs ended. Its versions stay in its history.',
    ['published', 'paused'],
    'unpublished',
    'Only a published workflow can be unpublished; this one is {status}.',
  );

  const remove = workflowTool({
    name: 'workflows.delete',
    title: 'Delete a workflow',
    description: 'Moves a workflow to the trash for 30 days. With active Enrollments it needs confirm, and they end with the reason "workflow deleted".',
    input: z.object({ id: Id, confirm: z.boolean().default(false) }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows', 'workflow_enrollments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID, confirm: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await deleteRow(context, db, scopeOf(context), input.id, input.confirm);
      return show(context, deps, row);
    },
  });

  const restore = workflowTool({
    name: 'workflows.restore',
    title: 'Restore a workflow',
    description: 'Brings a workflow back from the trash as a draft, with its version history.',
    input: z.object({ id: Id }),
    output: Workflow,
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    includes: ['settings.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await workflowOr404(dbOf(context), scopeOf(context), input.id, { lock: true, trash: true });
      if (row.deleted_at === null) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      return show(context, deps, await saveWorkflow(context, row, { deletedAt: null, status: 'draft', liveVersion: null }));
    },
  });

  return [create, get, update, validate, publish, discard, pause, resume, unpublish, remove, restore];
}

export async function deleteRow(context: ToolContext, db: ClientBase, scope: Scope, id: string, confirm: boolean): Promise<WorkflowRow> {
  const row = await workflowOr404(db, scope, id, { lock: true, trash: true });
  if (row.deleted_at !== null) {
    context.activity.keep();
    return row;
  }
  const active = await findEnrollments(db, "e.account_id = $1 AND e.workflow_id = $2 AND e.status = 'active' AND NOT e.test FOR UPDATE OF e", [row.account_id, row.id]);
  if (active.length && !confirm) {
    throw invalid('confirm', `This workflow has ${active.length} active Enrollment${active.length === 1 ? '' : 's'}; they end with the reason "workflow deleted". Send confirm to delete it.`);
  }
  await endEnrollments(context, active, 'workflow deleted');
  return saveWorkflow(context, row, { deletedAt: (await databaseNow(db)) });
}

export async function folderOr404(db: ClientBase, scope: Scope, id: string): Promise<void> {
  const { rows } = await db.query('SELECT 1 FROM workflow_folders WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND id = $3 AND deleted_at IS NULL', [scope.accountId, scope.subAccountId, id]);
  if (!rows.length) throw new ToolError({ code: 'not_found', message: 'Not found.' });
}

interface Patch {
  steps?: Record<string, unknown>[] | undefined;
  removeSteps?: string[] | undefined;
  triggers?: Record<string, unknown>[] | undefined;
  removeTriggers?: string[] | undefined;
  settings?: Record<string, unknown> | undefined;
}

function applyPatch(draft: Def, patch: Patch, basedOn: number | undefined, revisions: Record<string, number>, options: Parameters<typeof parseDefinition>[2]): Def {
  const parsed = parseDefinition({ steps: patch.steps ?? [], triggers: patch.triggers ?? [] }, 'patch', options);
  const conflicts: { path: string; message: string }[] = [];
  for (const item of [...parsed.steps, ...parsed.triggers]) {
    const theirs = [...draft.steps, ...draft.triggers].find((s) => s.id === item.id);
    if (theirs && basedOn !== undefined && (revisions[item.id] ?? 0) > basedOn && !same(theirs, item)) {
      const kind = parsed.steps.includes(item as Def['steps'][number]) ? 'steps' : 'triggers';
      conflicts.push({ path: `patch.${kind}.${item.id}`, message: `Someone changed ${item.id} since revision ${basedOn}; it now reads ${JSON.stringify(theirs)}. Read the draft again before changing it.` });
    }
  }
  if (conflicts.length) throw invalidFields(conflicts);
  const steps = draft.steps.filter((s) => !(patch.removeSteps ?? []).includes(s.id));
  for (const step of parsed.steps) {
    const at = steps.findIndex((s) => s.id === step.id);
    if (at >= 0) steps[at] = step;
    else steps.push(step);
  }
  const triggers = draft.triggers.filter((t) => !(patch.removeTriggers ?? []).includes(t.id));
  for (const trigger of parsed.triggers) {
    const at = triggers.findIndex((t) => t.id === trigger.id);
    if (at >= 0) triggers[at] = trigger;
    else triggers.push(trigger);
  }
  let settings = draft.settings;
  if (patch.settings !== undefined) {
    const merged = Settings.safeParse({ ...draft.settings, ...patch.settings });
    if (!merged.success) throw invalidFields(merged.error.issues.map((issue) => ({ path: ['patch', 'settings', ...issue.path.map(String)].join('.'), message: issue.message })));
    settings = merged.data;
  }
  return Definition.parse({ ...draft, steps, triggers, settings });
}

async function checkRescheduleCalendars(context: ToolContext, draft: Def, prefix: string, previous?: Def): Promise<void> {
  const previousCalendars = new Map(previous?.triggers.filter((t) => t.kind === 'appointment.rescheduled').map((t) => [t.id, t.options['calendarId']]));
  const refs = draft.triggers.flatMap((trigger, i) => {
    const id = trigger.options['calendarId'];
    if (trigger.kind !== 'appointment.rescheduled' || typeof id !== 'string' || !id.trim() || previousCalendars.get(trigger.id) === id) return [];
    return [{ path: `${prefix}.triggers.${i}.options.calendarId`, id, label: 'a Calendar', lookup: { tool: 'calendars.get' } }];
  });
  if (!refs.length) return;
  const problems = await unresolvedReferences(context, refs);
  if (problems.length) throw invalidFields(problems.map(({ reference, message }) => ({ path: reference.path, message })));
}

async function refuseChannelPairs(context: ToolContext, deps: WorkflowsDeps, definition: Def, prefix: string): Promise<void> {
  const unknown = await unknownSenders(context, definition, prefix);
  if (unknown.length) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: unknown.map((u) => ({ path: u.path, message: 'Not found.' })) });
  const problems = [...(await channelPairProblems(context, definition, prefix)), ...(await savedInputProblems(context, deps, definition, prefix))];
  if (problems.length) throw new ToolError({ code: 'invalid_input', message: problems.map((p) => p.message).join(' '), fields: problems });
}

async function requireBound(context: ToolContext, binding: StoredBinding, id: string, selfId: string, definition: Def): Promise<void> {
  const lookup = lookupOf(binding, definition);
  const found = binding.kind === 'workflow' && id === selfId ? [binding] : lookup ? await unresolvedReferences(context, [{ path: `bindings.${binding.key}`, id, label: binding.label, lookup }]) : [];
  if (found.length) throw new ToolError({ code: 'not_found', message: 'Not found.', fields: [{ path: `bindings.${binding.key}`, message: 'Not found.' }] });
}
