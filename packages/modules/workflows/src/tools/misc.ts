// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { secrets } from '@mados/db';
import { CUSTOM_VALUE_FIELD, EXAMPLE_ID, canSee, findRecords, loadFields, loadSmartList, tagsByIds, takeRecords, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, inputJsonSchema, kept, uuidv7, type AnyTool, type JsonSchema } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, type TemplateCard } from '@mados/shared/templates';
import { CATALOGUE_VERSION, STEP_BRANCH_IDS, STEP_SHARED, STEP_SUMMARIES, TRIGGER_CATALOGUE } from '../catalogue.ts';
import { mergeFields } from '../definition.ts';
import { RECIPES } from '../recipes.ts';
import { ApprovalRequest, DEFINITION_EXAMPLE, Definition, Id, Instant, Key, LocalTime, Money, Purpose, STEP_KINDS, STEP_OWN, SendWindow, StepShared, TriggerListed, Use, UseKind, listParam } from '../schemas.ts';
import { CodeStepError, runCodeStep } from '../code.ts';
import { dbOf, forbidden, invalid, json, notFound, saveWorkflow, scopeOf, versionOf, workflowOr404, type Scope, type WorkflowRow } from '../store.ts';
import { APP_ACTION_SIGNING, MODULE, closedToolReason, placeOf, workflowTool, type WorkflowsDeps } from './common.ts';
import { moveEnrollments } from '@mados/engine';
import { checkId } from '../program.ts';
import { enrolFirings } from './running.ts';
import { windowsOf, type WindowRow } from '../send-windows.ts';
import { APPROVAL_COLUMNS, approvalOut, logApproval, type ApprovalRow } from '../approvals.ts';

export const CREDENTIAL_KIND = 'workflow-credential';
export const SEND_WINDOW_KIND = 'workflow-send-window';
export { APPROVAL_KIND } from '../approvals.ts';
export const APP_KIND = 'workflow-app-steps';


const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function liveWorkflows(db: ClientBase, scope: Scope): Promise<WorkflowRow[]> {
  const { rows } = await db.query<WorkflowRow>(
    `SELECT account_id, sub_account_id, id, name, type, folder_id, status, live_version, revision, draft, step_revisions, bindings, notes, inbound, shared, version, created_at, deleted_at
       FROM workflows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL ORDER BY created_at, id`,
    [scope.accountId, scope.subAccountId],
  );
  return rows;
}

type UseOf = { workflowId: string; workflowName: string; stepId: string | null; triggerId: string | null; kind: z.output<typeof UseKind>; ref: string };

function usesOf(row: WorkflowRow): UseOf[] {
  const draft = Definition.parse(row.draft);
  const out: UseOf[] = [];
  const at = (stepId: string | null, triggerId: string | null, kind: UseOf['kind'], ref: string) => out.push({ workflowId: row.id, workflowName: row.name, stepId, triggerId, kind, ref });
  for (const t of draft.triggers) {
    const tag = t.options['tag'];
    if ((t.kind === 'tag.added' || t.kind === 'tag.removed') && typeof tag === 'string') at(null, t.id, 'tag', tag);
    for (const [option, kind] of [['formId', 'form'], ['calendarId', 'calendar'], ['templateId', 'template'], ['smartListId', 'smart-list'], ['field', 'field'], ['pipelineId', 'pipeline'], ['kind', 'record-kind'], ['fromKind', 'record-kind'], ['toKind', 'record-kind']] as const) {
      const value = t.options[option];
      if (typeof value === 'string' && value !== '') at(null, t.id, kind, value);
    }
  }
  for (const s of draft.steps) {
    if (s.kind === 'tags') for (const tag of s.tags) at(s.id, null, 'tag', tag);
    if (s.kind === 'goal' && s.condition.tag) at(s.id, null, 'tag', s.condition.tag);
    if (s.kind === 'send' && s.emailTemplateId) at(s.id, null, 'template', s.emailTemplateId);
    if (s.kind === 'send' && s.templateId) at(s.id, null, 'template', s.templateId);
    if (s.kind === 'update') for (const c of s.changes) at(s.id, null, 'field', c.field);
    if (s.kind === 'workflow') for (const id of s.workflowIds ?? []) at(s.id, null, 'workflow', id);
    if (s.kind === 'opportunity') at(s.id, null, 'pipeline', s.pipelineId);
    if (s.kind === 'find-opportunity' && s.pipelineId !== undefined) at(s.id, null, 'pipeline', s.pipelineId);
    if (s.kind === 'tool' && s.tool === 'calendars.links.create' && typeof s.input['calendarId'] === 'string' && s.input['calendarId'] !== '') at(s.id, null, 'calendar', s.input['calendarId']);
    if (s.kind === 'book-appointment') at(s.id, null, 'calendar', s.calendarId);
    if (s.kind === 'appointment-status' && s.calendarId !== undefined) at(s.id, null, 'calendar', s.calendarId);
    const from = (s as Record<string, unknown>)['channelAccountId'];
    if (typeof from === 'string') at(s.id, null, 'channel-account', from);
    if (s.kind === 'tool' && typeof s.input['connectionId'] === 'string') at(s.id, null, 'connection', s.input['connectionId']);
    for (const name of new Set(mergeFields(s))) if (name.toLowerCase().startsWith(CUSTOM_VALUE_FIELD)) at(s.id, null, 'custom-value', name.slice(CUSTOM_VALUE_FIELD.length).toLowerCase());
  }
  for (const id of new Set(Object.values(draft.settings.senders.channelAccountIds))) at(null, null, 'channel-account', id);
  return out;
}

const CREDENTIAL_PURPOSE = 'workflows.credential';

function windowState(row: WindowRow) {
  return { purpose: row.purpose, opens: row.opens, closes: row.closes, capPerDay: row.cap_per_day, locked: row.locked, deletedAt: row.deleted_at === null ? null : row.deleted_at.toISOString() };
}

export const sendWindowUndoTarget: RecordUndoTarget = {
  account: { module: 'workflows', action: 'manage-settings' },
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_send_windows WHERE account_id = $1 AND id = $2 FOR UPDATE', [place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as ReturnType<typeof windowState> | null;
    const { rows } = await db.query<{ version: string }>(
      s === null
        ? 'UPDATE workflow_send_windows SET deleted_at = now(), version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version'
        : 'UPDATE workflow_send_windows SET opens = $3, closes = $4, cap_per_day = $5, locked = $6, deleted_at = $7, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version',
      s === null ? [place.accountId, id] : [place.accountId, id, s.opens, s.closes, s.capPerDay, s.locked, s.deletedAt],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

export const credentialUndoTarget: RecordUndoTarget = {
  account: { module: 'workflows', action: 'edit' },
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_credentials WHERE account_id = $1 AND id = $2 FOR UPDATE', [place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const { rows } = await db.query<{ version: string }>(
      'UPDATE workflow_credentials SET deleted_at = CASE WHEN $3::boolean THEN coalesce(deleted_at, now()) ELSE NULL END, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING version',
      [place.accountId, id, state === null],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

function sentJsonSchema(schema: z.ZodType): JsonSchema {
  return inputJsonSchema({ input: schema } as AnyTool);
}

function withBranchIds(kind: string, fields: JsonSchema): JsonSchema {
  const ids: readonly string[] | undefined = (STEP_BRANCH_IDS as Readonly<Record<string, readonly string[]>>)[kind];
  const at = (value: unknown, key: string): Record<string, unknown> | undefined => {
    const next = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
    return next !== null && typeof next === 'object' && !Array.isArray(next) ? (next as Record<string, unknown>) : undefined;
  };
  const id = at(at(at(at(at(fields, 'properties'), 'branches'), 'items'), 'properties'), 'id');
  if (ids === undefined || id === undefined) return fields;
  const copy = structuredClone(fields);
  const listed = at(at(at(at(at(copy, 'properties'), 'branches'), 'items'), 'properties'), 'id');
  if (listed !== undefined) listed['enum'] = [...ids];
  return copy;
}

const NAMED_TOOLS_MOST = 20;

const NAMED_TRIGGERS_MOST = 20;

const ROTATED = 'workflows.inbound-webhook.rotated';

export function miscTools(deps: WorkflowsDeps) {
  const triggers = workflowTool({
    name: 'workflows.triggers.list',
    title: 'List trigger kinds',
    description:
      'Every trigger a workflow may start on, from one published catalogue. With no kinds it answers each kind and one line saying when it starts. With kinds (at most 20) it answers those kinds in full: the module whose events start it, the facts it hands steps as {{trigger.<fact>}}, its options, and whether it starts without a Record; a kind the catalogue does not have is left out.',
    input: z.object({
      kinds: listParam(z.string().min(1))
        .pipe(z.array(z.string()).max(NAMED_TRIGGERS_MOST))
        .optional()
        .describe('The trigger kinds to answer in full, with their facts and options. Left out: every kind, by name and one line.'),
    }),
    output: z.object({ catalogueVersion: z.string(), triggers: z.array(TriggerListed) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { kinds: ['contact.created', 'opportunity.stage-entered'] }],
    handler: (input) => {
      const asked = input.kinds === undefined ? null : new Set(input.kinds);
      const triggers =
        asked === null
          ? TRIGGER_CATALOGUE.map((t) => ({ kind: t.kind, description: t.description }))
          : TRIGGER_CATALOGUE.filter((t) => asked.has(t.kind)).map((t) => ({
              kind: t.kind,
              module: t.module,
              description: t.description,
              facts: t.facts.map(({ name, type }) => ({ name, type })),
              options: [...t.options],
              noRecord: t.noRecord,
            }));
      return Promise.resolve({ catalogueVersion: CATALOGUE_VERSION, triggers });
    },
  });

  const steps = workflowTool({
    name: 'workflows.steps.list',
    title: 'List step kinds',
    description:
      'Every kind of step a Workflow definition may hold. With no kinds it answers each kind\'s name and one line saying what it does. With kinds it answers those kinds with their fields as a JSON Schema, made from the schemas a definition is checked with, and one worked example where there is one. shared says once the fields every step has, which no kind\'s fields repeat.',
    input: z.object({
      kinds: listParam(z.enum(STEP_KINDS)).optional().describe('The step kinds to answer with their fields. Left out: every kind, by name and one line.'),
    }),
    output: z.object({
      shared: z.object({ description: z.string(), fields: z.unknown().optional() }),
      steps: z.array(z.object({ kind: z.string(), description: z.string(), fields: z.unknown().optional(), example: z.unknown().optional() })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { kinds: ['wait', 'tags'] }],
    handler: (input) => {
      const asked = input.kinds === undefined ? null : new Set<string>(input.kinds);
      const summaries: Readonly<Record<string, string>> = STEP_SUMMARIES;
      return Promise.resolve({
        shared: { description: STEP_SHARED, ...(asked === null ? {} : { fields: sentJsonSchema(StepShared) }) },
        steps: STEP_KINDS.filter((kind) => asked === null || asked.has(kind)).map((kind) => {
          const description = summaries[kind] ?? '';
          const own = STEP_OWN.get(kind);
          if (asked === null || own === undefined) return { kind, description };
          const example = DEFINITION_EXAMPLE.steps.find((step) => step.kind === kind);
          return { kind, description, fields: withBranchIds(kind, sentJsonSchema(own)), ...(example === undefined ? {} : { example }) };
        }),
      });
    },
  });

  const recipes = workflowTool({
    name: 'workflows.recipes.list',
    title: 'List ready-made workflows',
    description:
      'Ready-made workflows to start from (a missed call texted back, a new lead followed up, a review asked for after a visit, and more): each with its name, what it does, its type (Purpose) and its whole definition, which workflows.create takes as from with that type. The draft it makes is changed like any other before it is published. Also as template cards (cards: category is the type).',
    input: TemplateListInput,
    output: z.object({ recipes: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), type: z.string(), definition: Definition })) }).extend(TemplateCardsPage.shape),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: (input) => {
      const card = (r: (typeof RECIPES)[number]): TemplateCard => ({ id: r.id, type: 'workflow', name: r.name, description: r.description, category: r.type, tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } });
      const found = RECIPES.filter((r) => cardMatches(card(r), input));
      return Promise.resolve({ recipes: found.map((r) => ({ ...r, definition: Definition.parse(r.definition) })), cards: found.map(card), nextCursor: null });
    },
  });

  const tools = workflowTool({
    name: 'workflows.tools.list',
    title: 'List the tools a step may call',
    description:
      'The tools a workflow may call as steps; never one that erases data or is closed to workflows. With no names it answers each tool\'s name and one line saying what it does. With names (at most 20) it answers those tools with their full description and their input as a JSON Schema, which a tool step\'s input follows; a name a workflow may not call is left out. q matches the name, the line or the description.',
    input: z.object({
      q: z.string().optional(),
      names: listParam(z.string().min(1)).pipe(z.array(z.string()).max(NAMED_TOOLS_MOST)).optional().describe('The tools to answer in full, with their input. Left out: every tool, by name and one line.'),
    }),
    output: z.object({ tools: z.array(z.object({ name: z.string(), description: z.string(), input: z.unknown().optional() })) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ q: 'tag' }, { names: ['records.tags.add'] }],
    handler: (input) => {
      const all = deps.catalogue();
      const closed = closedToolReason(() => all);
      const q = input.q?.toLowerCase();
      const names = input.names === undefined ? null : new Set(input.names);
      const found = all
        .filter((t) => names === null || names.has(t.name))
        .filter((t) => t.principals.includes('workflow') && t.principals.includes('user') && closed(t.name) === null && t.ingress === undefined)
        .filter((t) => q === undefined || t.name.toLowerCase().includes(q) || t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name));
      return Promise.resolve({
        tools: found.map((t) => (names === null ? { name: t.name, description: t.title } : { name: t.name, description: t.description, input: inputJsonSchema(t) })),
      });
    },
  });

  const map = workflowTool({
    name: 'workflows.map.get',
    title: 'Read how workflows connect',
    description: 'Every workflow with its status and whether it is failing, the steps that add Records to other workflows, and what each uses (tags by name, the rest by id).',
    input: z.object({}),
    output: z.object({
      workflows: z.array(z.object({ id: Id, name: z.string(), status: z.enum(['draft', 'published', 'paused', 'unpublished']), failing: z.boolean() })),
      links: z.array(z.object({ fromId: Id, toId: Id, stepId: Key })),
      uses: z.array(Use.extend({ kind: UseKind, ref: z.string() })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const rows = await liveWorkflows(db, scopeOf(context));
      const { rows: failing } = await db.query<{ workflow_id: string }>(
        "SELECT DISTINCT workflow_id FROM workflow_enrollments WHERE account_id = $1 AND status = 'active' AND waiting_on->>'kind' = 'problem' AND deleted_at IS NULL AND tenancy.sub_account_live(account_id, sub_account_id)",
        [scopeOf(context).accountId],
      );
      const failingIds = new Set(failing.map((f) => f.workflow_id));
      const links = rows.flatMap((row) =>
        Definition.parse(row.draft).steps.flatMap((s) => (s.kind === 'workflow' && s.action === 'add' ? (s.workflowIds ?? []).map((toId) => ({ fromId: row.id, toId, stepId: s.id })) : [])),
      );
      return {
        workflows: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, failing: failingIds.has(r.id) })),
        links,
        uses: rows.flatMap(usesOf),
      };
    },
  });

  const usage = workflowTool({
    name: 'workflows.usage.find',
    title: 'Find where something is used',
    description: 'The workflows, and the exact steps and triggers, that use a tag (by name or id), form, Calendar, template, field, smart list, workflow, Channel account (a step sends from it, or it is a default sender), connection (a tool step acts through it, such as a Slack connection), custom value (a step inserts it), pipeline (a trigger watches it, or a step adds Opportunities to it) or kind of Record (a trigger starts on its Records: "contact", or a custom object\'s "custom:<object id>").',
    input: z.object({ kind: UseKind, ref: z.string() }),
    output: z.object({ uses: z.array(Use) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ kind: 'tag', ref: 'vip' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      let ref = input.ref;
      const place = scope.subAccountId === null ? null : placeOf(scope);
      if (input.kind === 'tag' && UUID.test(ref)) {
        const tag = place ? (await tagsByIds(db, place, [ref]))[0] : undefined;
        if (!tag) throw notFound();
        ref = tag.name;
      }
      if (input.kind === 'field' && place) {
        const fields = await loadFields(db, place, null);
        const field = fields.find((f) => f.id === ref || f.key === ref);
        if (!field && !['city', 'firstName', 'lastName', 'email', 'phone', 'dateOfBirth', 'companyName', 'source', 'timeZone', 'type'].includes(ref)) throw notFound();
        if (field) ref = field.key;
      }
      if (input.kind === 'smart-list' && (!UUID.test(ref) || !place || !(await loadSmartList(db, place, ref)))) throw notFound();
      if (input.kind === 'workflow' && (!UUID.test(ref) || !(await workflowOr404(db, scope, ref).catch(() => null)))) throw notFound();
      if (['form', 'calendar', 'template', 'channel-account', 'connection', 'custom-value', 'pipeline'].includes(input.kind) && !UUID.test(ref)) throw notFound();
      if (input.kind === 'custom-value') ref = ref.toLowerCase();
      const rows = await liveWorkflows(db, scope);
      const uses = rows.flatMap(usesOf).filter((u) => u.kind === input.kind && (input.kind === 'tag' ? u.ref.toLowerCase() === ref.toLowerCase() : u.ref === ref));
      return { uses: uses.map(({ workflowId, workflowName, stepId, triggerId }) => ({ workflowId, workflowName, stepId, triggerId })) };
    },
  });

  const rotate = workflowTool({
    name: 'workflows.inbound-webhooks.rotate',
    title: "Rotate an inbound webhook's address",
    description: "Gives an inbound webhook trigger a new address and, when it requires signatures, a new signing secret, shown once. The old address stops answering at once.",
    input: z.object({ workflowId: Id, triggerId: Key }),
    output: z.object({ url: z.string(), secret: z.string().nullable() }),
    shownOnce: ['secret'],
    endsAccess: { journaled: ROTATED },
    scope: 'either',
    tables: ['workflows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ workflowId: EXAMPLE_ID, triggerId: 'hook' }],
    handler: async (input, context) => {
      const row = await workflowOr404(dbOf(context), scopeOf(context), input.workflowId, { lock: true });
      const trigger = Definition.parse(row.draft).triggers.find((t) => t.id === input.triggerId);
      if (!trigger || trigger.kind !== 'inbound-webhook') throw invalid('triggerId', `${input.triggerId} is not an inbound webhook trigger of this workflow.`);
      const token = randomBytes(24).toString('base64url');
      const secret = trigger.options['requireSignature'] === true ? randomBytes(32).toString('base64url') : null;
      const next = await saveWorkflow(context, row, { inbound: { ...row.inbound, [trigger.id]: { token, secret } } });
      context.activity.event({
        type: ROTATED,
        schemaVersion: 1,
        data: {
          workflowId: row.id,
          triggerId: trigger.id,
          revokedConnectionId: row.inbound[trigger.id]?.connectionId ?? null,
          connectionId: next.inbound[trigger.id]?.connectionId ?? null,
          tokenHash: createHash('sha256').update(token).digest('hex'),
        },
      });
      return { url: `${deps.hookBase}/hooks/workflows/${token}`, secret };
    },
  });

  const credentials = workflowTool({
    name: 'workflows.credentials.create',
    title: 'Store a credential for webhook steps',
    description: 'Stores a secret a webhook step sends (a bearer token, basic sign-in, a header or OAuth 2). It is encrypted and never shown again, to anyone.',
    input: z.object({
      name: z.string(),
      kind: z.enum(['bearer', 'basic', 'header', 'oauth2']),
      secret: z.string().min(1),
      refresh: z.object({ url: z.string().url(), token: z.string().min(1) }).optional(),
      expiresAt: Instant.optional(),
    }),
    output: z.object({ id: Id, name: z.string(), kind: z.string(), createdAt: Instant }),
    scope: 'either',
    tables: ['workflow_credentials'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ name: 'Hooks token', kind: 'bearer', secret: 'example-token' }],
    handler: async (input, context) => {
      const scope = scopeOf(context);
      const name = input.name.trim();
      if (!name) throw invalid('name', 'A credential needs a name.');
      if (input.kind === 'oauth2' && !input.refresh) throw invalid('refresh', 'An OAuth 2 credential needs where to refresh it and its refresh token.');
      const db = dbOf(context);
      const secretId = await secrets.put(db, { purpose: CREDENTIAL_PURPOSE, value: input.secret });
      const refreshId = input.refresh ? await secrets.put(db, { purpose: CREDENTIAL_PURPOSE, value: input.refresh.token }) : null;
      const { rows } = await db.query<{ id: string; name: string; kind: string; created_at: Date; version: string }>(
        `INSERT INTO workflow_credentials (account_id, sub_account_id, id, name, kind, secret_id, refresh_url, refresh_token_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, name, kind, created_at, version`,
        [scope.accountId, scope.subAccountId, uuidv7(), name, input.kind, secretId, input.refresh?.url ?? null, refreshId, input.expiresAt ?? null],
      );
      const row = rows[0];
      if (!row) throw new Error('the credential was not stored');
      context.activity.change({
        recordKind: CREDENTIAL_KIND,
        recordId: row.id,
        subAccountId: scope.subAccountId,
        before: null,
        after: json({ name: row.name, kind: row.kind }),
        versionBefore: null,
        versionAfter: Number(row.version),
      });
      return { id: row.id, name: row.name, kind: row.kind, createdAt: row.created_at.toISOString() };
    },
  });

  const credentialsList = workflowTool({
    name: 'workflows.credentials.list',
    title: 'List credentials for webhook steps',
    description:
      "The credentials stored here for webhook steps, newest first: each one's id, name, kind (bearer, basic, header or OAuth 2), when it was stored and when it expires. Never a secret.",
    input: z.object({}),
    output: z.object({ credentials: z.array(z.object({ id: Id, name: z.string(), kind: z.string(), createdAt: Instant, expiresAt: Instant.nullable() })) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const scope = scopeOf(context);
      const { rows } = await dbOf(context).query<{ id: string; name: string; kind: string; created_at: Date; expires_at: Date | null }>(
        `SELECT id, name, kind, created_at, expires_at FROM workflow_credentials
          WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC`,
        [scope.accountId, scope.subAccountId],
      );
      return { credentials: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, createdAt: r.created_at.toISOString(), expiresAt: r.expires_at === null ? null : r.expires_at.toISOString() })) };
    },
  });

  const code = workflowTool({
    name: 'workflows.code.run',
    title: "Run a code step",
    description:
      "Runs a code step's function main(inputs, tools, secrets) in the customer code runtime, as the step's workflow, and meters it to the Wallet: one usage line per run. Only that workflow's principal runs it. The step is the one in `version` (the Enrollment's), else the live version's, else the draft's.",
    input: z.object({ workflowId: Id, stepId: Key, inputs: z.record(z.string(), z.unknown()), version: z.number().int().positive().optional() }),
    output: z.object({ outputs: z.record(z.string(), z.unknown()).nullable(), error: z.string().nullable(), cost: Money.nullable(), printed: z.array(z.string()) }),
    tables: ['workflow_enrollments'],
    actionClass: 'irreversible',
    principals: ['workflow'],
    permission: { module: MODULE, action: 'edit' },
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: 'A code step run, metered by processor time and wall time' }) },
    examples: [{ workflowId: EXAMPLE_ID, stepId: 'code1', inputs: { n: 21 } }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'workflow' || !context.tenant.principal.id.startsWith(input.workflowId)) throw forbidden('Only the workflow a code step belongs to runs it.');
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      const number = input.version ?? row.live_version;
      const version = number === null ? null : await versionOf(db, row, number);
      if (input.version !== undefined && !version) throw invalid('version', `This workflow has no version ${input.version}.`);
      const step = Definition.parse(version?.definition ?? row.draft).steps.find((s) => s.id === input.stepId);
      if (!step || step.kind !== 'code') throw invalid('stepId', `${input.stepId} is not a code step of this workflow.`);
      try {
        const { run, cost } = await runCodeStep(context, deps, { accountId: row.account_id, subAccountId: row.sub_account_id }, step, input.inputs);
        return { outputs: run.ok ? run.outputs : null, error: run.error, cost, printed: run.printed };
      } catch (error) {
        if (!(error instanceof CodeStepError)) throw error;
        if (!deps.codeRuntime) throw new ToolError({ code: 'internal', message: error.message });
        return { outputs: null, error: error.message, cost: { amountMicros: 0, currency: 'USD' }, printed: [] };
      }
    },
  });

  const appSteps = workflowTool({
    name: 'apps.workflow-steps.register',
    title: "Register an App's workflow steps",
    description: "An App registers its own triggers and actions for workflows, or reports one of its trigger events for a Record.",
    input: z.object({
      triggers: z.array(z.object({ key: z.string(), name: z.string(), facts: z.array(z.string()) })).default([]),
      actions: z.array(z.object({ key: z.string(), name: z.string(), url: z.string().url(), fields: z.array(z.string()) })).default([]),
      event: z.object({ key: z.string(), recordId: Id, facts: z.record(z.string(), z.unknown()) }).optional(),
    }),
    output: z.object({
      appId: Id,
      triggers: z.array(z.string()),
      actions: z.array(z.string()),
      enrolled: z.array(Id),
      signingSecret: z.string().optional(),
    }),
    shownOnce: ['signingSecret'],
    tables: ['workflow_app_steps'],
    actionClass: 'reversible',
    principals: ['app'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ triggers: [{ key: 'signup', name: 'New signup', facts: ['plan'] }] }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'app') throw forbidden('Only an App registers workflow steps.');
      const scope = scopeOf(context);
      const db = dbOf(context);
      const appId = context.tenant.principal.id;
      const { rows: old } = await db.query<{ triggers: unknown; actions: unknown; version: string; signing_secret_id: string | null }>('SELECT triggers, actions, version, signing_secret_id FROM workflow_app_steps WHERE sub_account_id = $1 AND account_id = $2 AND app_id = $3 FOR UPDATE', [
        scope.subAccountId,
        scope.accountId,
        appId,
      ]);
      let signingSecret: string | undefined;
      let secretId: string | null = null;
      if (input.actions.length > 0 && !old[0]?.signing_secret_id) {
        signingSecret = randomBytes(32).toString('base64url');
        secretId = await secrets.put(db, { purpose: APP_ACTION_SIGNING, value: signingSecret });
      }
      const { rows } = await db.query<{ version: string }>('SELECT workflows_app_steps_put($1::jsonb, $2::jsonb, $3::uuid)::text AS version', [
        JSON.stringify(input.triggers),
        JSON.stringify(input.actions),
        secretId,
      ]);
      context.activity.change({
        recordKind: APP_KIND,
        recordId: appId,
        before: old[0] ? json({ triggers: old[0].triggers, actions: old[0].actions } as unknown as Record<string, never>) : null,
        after: json({ triggers: input.triggers, actions: input.actions }),
        versionBefore: old[0] ? Number(old[0].version) : null,
        versionAfter: Number(rows[0]?.version ?? 1),
      });
      let enrolled: string[] = [];
      if (input.event !== undefined) {
        const { event } = input;
        const before = Array.isArray(old[0]?.triggers) ? (old[0].triggers as { key?: unknown }[]) : [];
        if (![...input.triggers, ...before].some((t) => t.key === event.key)) throw invalid('event.key', `This App registers no trigger "${event.key}".`);
        await takeRecords(db, placeOf(scope), [event.recordId]);
        const record = (await findRecords(db, placeOf(scope), [event.recordId])).get(event.recordId);
        if (!record || record.deletedAt !== null || !canSee(context, record)) throw notFound();
        const fired = await enrolFirings(context, { eventId: uuidv7(), type: 'app.event', recordId: record.id }, [{ kind: 'app.event', recordKind: record.kind, recordId: record.id, facts: { ...event.facts, appId, key: event.key } }]);
        enrolled = fired.map((e) => e.enrollmentId);
      }
      return { appId, triggers: input.triggers.map((t) => t.key), actions: input.actions.map((a) => a.key), enrolled, ...(signingSecret === undefined ? {} : { signingSecret }) };
    },
  });

  const appStepsList = workflowTool({
    name: 'workflows.app-steps.list',
    title: "List Apps' workflow triggers and actions",
    description:
      "The triggers and actions each App installed in this Sub-account registered for workflows (the builder's Apps tab): each App's id and name, its triggers (key, name and the facts they hand a workflow) and its actions (key, name and the fields they take). An App step names the App's id and the action's key.",
    input: z.object({}),
    output: z.object({
      apps: z.array(
        z.object({
          appId: z.string(),
          name: z.string(),
          triggers: z.array(z.object({ key: z.string(), name: z.string(), facts: z.array(z.string()) })),
          actions: z.array(z.object({ key: z.string(), name: z.string(), fields: z.array(z.string()) })),
        }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['apps.list'],
    examples: [{}],
    handler: async (_input, context) => {
      const scope = scopeOf(context);
      const { rows } = await dbOf(context).query<{ app_id: string; triggers: unknown; actions: unknown }>(
        'SELECT app_id, triggers, actions FROM workflow_app_steps WHERE sub_account_id = $1 AND account_id = $2 ORDER BY app_id',
        [scope.subAccountId, scope.accountId],
      );
      if (rows.length === 0) return { apps: [] };
      const installed = await context.tools.call('apps.list', {});
      if (!installed.ok && installed.error.code === 'unknown_tool') return { apps: [] };
      if (!installed.ok) throw new ToolError(installed.error);
      const names = new Map((installed.data as { apps: { id: string; name: string; status: string }[] }).apps.filter((a) => a.status === 'active').map((a) => [a.id, a.name]));
      const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object') : []);
      const text = (value: unknown): string => (typeof value === 'string' ? value : '');
      const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
      return {
        apps: rows.flatMap((row) => {
          const name = names.get(row.app_id);
          if (name === undefined) return [];
          return [
            {
              appId: row.app_id,
              name,
              triggers: list(row.triggers).map((t) => ({ key: text(t['key']), name: text(t['name']), facts: texts(t['facts']) })),
              actions: list(row.actions).map((a) => ({ key: text(a['key']), name: text(a['name']), fields: texts(a['fields']) })),
            },
          ];
        }),
      };
    },
  });

  const approvalRequest = workflowTool({
    name: 'workflows.approvals.request',
    title: "File an approval step's request",
    description: "Files an approval step's request to its named approvers, for the Enrollment that reached it. Only that workflow's principal files it.",
    input: z.object({ enrollmentId: Id, stepId: Key }),
    output: ApprovalRequest,
    tables: ['workflow_approval_requests'],
    actionClass: 'reversible',
    principals: ['workflow'],
    permission: { module: MODULE, action: 'edit' },
    examples: [{ enrollmentId: EXAMPLE_ID, stepId: 'approve1' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const { rows: found } = await db.query<{ workflow_id: string; version: number }>('SELECT workflow_id, version FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        scope.subAccountId,
        scope.accountId,
        input.enrollmentId,
      ]);
      const enrollment = found[0];
      if (!enrollment || !context.tenant.principal.id.startsWith(enrollment.workflow_id)) throw forbidden('Only the workflow of that step files its approval request.');
      const { rows: versions } = await db.query<{ definition: unknown }>('SELECT definition FROM workflow_versions WHERE account_id = $1 AND workflow_id = $2 AND number = $3', [scope.accountId, enrollment.workflow_id, enrollment.version]);
      const step = Definition.parse(versions[0]?.definition ?? {}).steps.find((s) => s.id === input.stepId);
      if (!step || step.kind !== 'approval') throw invalid('stepId', `${input.stepId} is not an approval step of this workflow.`);
      const id = uuidv7();
      const { rows } = await db.query<ApprovalRow>(
        `INSERT INTO workflow_approval_requests (sub_account_id, account_id, id, workflow_id, enrollment_id, step_id, status, approver_ids, subject, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'waiting', $7, $8, $9) RETURNING ${APPROVAL_COLUMNS}`,
        [scope.subAccountId, scope.accountId, id, enrollment.workflow_id, input.enrollmentId, step.id, step.approverIds, step.subject, new Date(context.now() + step.waitHours * 3_600_000)],
      );
      const row = rows[0] as ApprovalRow;
      logApproval(context, null, row);
      return approvalOut(row);
    },
  });

  const approvalDecide = workflowTool({
    name: 'workflows.approvals.decide',
    title: 'Approve or reject an approval step',
    description: "A named approver approves or rejects an approval step's request, with an optional comment the workflow's later steps can read. Assistants can never decide one.",
    input: z.object({ id: Id, decision: z.enum(['approve', 'reject']), comment: z.string().optional() }),
    output: ApprovalRequest,
    tables: ['workflow_approval_requests'],
    actionClass: 'irreversible',
    principals: ['user'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, decision: 'approve' }],
    handler: async (input, context) => {
      if (context.tenant.principal.kind !== 'user' || context.tenant.principal.onBehalfOf !== undefined) throw forbidden('Only a named approver decides an approval step; assistants never can.');
      const db = dbOf(context);
      const scope = scopeOf(context);
      const { rows } = await db.query<ApprovalRow>(`SELECT ${APPROVAL_COLUMNS} FROM workflow_approval_requests WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`, [
        scope.subAccountId,
        scope.accountId,
        input.id,
      ]);
      const row = rows[0];
      if (!row) throw notFound();
      if (!row.approver_ids.includes(context.tenant.principal.id)) throw forbidden('You are not one of the approvers this step names.');
      if (row.status === (input.decision === 'approve' ? 'approved' : 'rejected')) return kept(context, approvalOut(row));
      if (row.status !== 'waiting' || (row.expires_at !== null && row.expires_at.getTime() < context.now())) throw invalid('id', `This request is already ${row.status === 'waiting' ? 'expired' : row.status}.`);
      const { rows: updated } = await db.query<ApprovalRow>(
        `UPDATE workflow_approval_requests SET status = $4, decided_by = $5, comment = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${APPROVAL_COLUMNS}`,
        [scope.subAccountId, scope.accountId, row.id, input.decision === 'approve' ? 'approved' : 'rejected', JSON.stringify({ kind: 'user', id: context.tenant.principal.id }), input.comment ?? null],
      );
      const next = updated[0] as ApprovalRow;
      logApproval(context, row, next);
      await moveEnrollments(db, [next.enrollment_id], checkId(next.step_id));
      return approvalOut(next);
    },
  });

  const windowsGet = workflowTool({
    name: 'workflows.send-windows.get',
    title: 'Read send windows',
    description: 'The recipient-local hours each Purpose sends in and its messages a day per Contact, and whether the Account locked them.',
    input: z.object({}),
    output: z.object({ windows: z.array(SendWindow) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => ({ windows: await windowsOf(dbOf(context), scopeOf(context)) }),
  });

  const windowsUpdate = workflowTool({
    name: 'workflows.send-windows.update',
    title: 'Set a send window',
    description: "Sets the hours a Purpose's messages send in (recipient-local) and a cap per Contact a day. At Account scope it sets the Account's and may lock it so Sub-accounts cannot change it.",
    input: z.object({
      purpose: Purpose,
      window: z.object({ opens: LocalTime, closes: LocalTime }).nullable().optional(),
      capPerDay: z.number().int().positive().nullable().optional(),
      lock: z.boolean().optional(),
    }),
    output: z.object({ windows: z.array(SendWindow) }),
    scope: 'either',
    tables: ['workflow_send_windows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ purpose: 'marketing', window: { opens: '09:00', closes: '20:00' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.window && input.window.closes <= input.window.opens) {
        throw new ToolError({
          code: 'invalid_input',
          message: `The window closes at ${input.window.closes}, before it opens at ${input.window.opens}.`,
          fields: [
            { path: 'window.closes', message: 'It closes before it opens.' },
            { path: 'window.opens', message: 'It opens after it closes.' },
          ],
        });
      }
      if (input.lock === true && scope.subAccountId !== null) throw invalid('lock', 'Only the Account locks a send window, at Account scope.');
      if (scope.subAccountId !== null) {
        const { rows: account } = await db.query<{ locked: boolean }>('SELECT locked FROM workflow_send_windows WHERE account_id = $1 AND sub_account_id IS NULL AND purpose = $2 AND deleted_at IS NULL', [scope.accountId, input.purpose]);
        if (account[0]?.locked) throw forbidden(`The Account set the ${input.purpose} send window and does not allow Sub-accounts to change it.`);
      }
      const { rows: found } = await db.query<WindowRow>(
        'SELECT id, sub_account_id, purpose, opens, closes, cap_per_day, locked, version, deleted_at FROM workflow_send_windows WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND purpose = $3 FOR UPDATE',
        [scope.accountId, scope.subAccountId, input.purpose],
      );
      const old = found[0];
      const live = old && old.deleted_at === null ? old : undefined;
      const opens = input.window === undefined ? (live?.opens ?? null) : (input.window?.opens ?? null);
      const closes = input.window === undefined ? (live?.closes ?? null) : (input.window?.closes ?? null);
      const cap = input.capPerDay === undefined ? (live?.cap_per_day ?? null) : input.capPerDay;
      const locked = input.lock ?? live?.locked ?? false;
      if (live && live.opens === opens && live.closes === closes && live.cap_per_day === cap && live.locked === locked) return kept(context, { windows: await windowsOf(db, scope) });
      const { rows } = await db.query<WindowRow>(
        old
          ? 'UPDATE workflow_send_windows SET opens = $3, closes = $4, cap_per_day = $5, locked = $6, deleted_at = NULL, version = version + 1 WHERE account_id = $1 AND id = $2 RETURNING id, sub_account_id, purpose, opens, closes, cap_per_day, locked, version, deleted_at'
          : 'INSERT INTO workflow_send_windows (account_id, id, sub_account_id, purpose, opens, closes, cap_per_day, locked) VALUES ($1, $2, $8, $3, $4, $5, $6, $7) RETURNING id, sub_account_id, purpose, opens, closes, cap_per_day, locked, version, deleted_at',
        old ? [scope.accountId, old.id, opens, closes, cap, locked] : [scope.accountId, uuidv7(), input.purpose, opens, closes, cap, locked, scope.subAccountId],
      );
      const next = rows[0] as WindowRow;
      context.activity.change({
        recordKind: SEND_WINDOW_KIND,
        recordId: next.id,
        subAccountId: scope.subAccountId,
        before: live ? json(windowState(live)) : null,
        after: json(windowState(next)),
        versionBefore: old ? Number(old.version) : null,
        versionAfter: Number(next.version),
      });
      return { windows: await windowsOf(db, scope) };
    },
  });

  return [triggers, steps, recipes, tools, map, usage, rotate, credentials, credentialsList, code, appSteps, appStepsList, approvalRequest, approvalDecide, windowsGet, windowsUpdate];
}

export const approvalUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_approval_requests WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as z.output<typeof ApprovalRequest> | null;
    const { rows } = await db.query<{ version: string }>(
      'UPDATE workflow_approval_requests SET status = $4, decided_by = $5, comment = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      [place.subAccountId, place.accountId, id, s === null ? 'expired' : s.status, s?.decidedBy ? JSON.stringify(s.decidedBy) : null, s?.comment ?? null],
    );
    return { version: Number(rows[0]?.version ?? 0) };
  },
};

export const appStepsUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM workflow_app_steps WHERE sub_account_id = $1 AND account_id = $2 AND app_id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows[0] ? Number(rows[0].version) : null;
  },
  async restore(db, _place, id, state) {
    const s = state as { triggers?: unknown; actions?: unknown } | null;
    const { rows } = await db.query<{ version: string | null }>('SELECT workflows_app_steps_restore($1, $2::jsonb, $3::jsonb)::text AS version', [
      id,
      JSON.stringify(s?.triggers ?? []),
      JSON.stringify(s?.actions ?? []),
    ]);
    return { version: Number(rows[0]?.version ?? 0) };
  },
};
