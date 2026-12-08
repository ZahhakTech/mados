// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { callerHere, callerIn, copyTarget, refusalOf, setupKind } from '@mados/copying';
import { invalid, json, kept, notFound, one, placeOf, rows, dbOf, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Gateway } from '../gateway.ts';
import { MODULE, SETTINGS_PRINCIPALS, aiTool } from '../tools/shapes.ts';
import {
  AgentNeed,
  DefinitionInput,
  Id,
  Instant,
  LiveAgent,
  LIVE_AGENT_TOOLS,
  STANDARD_FIELDS,
  applyChange,
  compare,
  emptyDefinition,
  flowProblems,
  isRecordField,
  ownProblems,
  recordField,
  type Definition,
  type FieldProblem,
} from './definition.ts';
import { AGENT_KIND, agentOut, agentUndoTarget, answering, loadAgent, saveAgent, versionOf, type Agent } from './store.ts';

const EXAMPLE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

const AGENT_COPY = { snapshots: 'copy', sharedItems: 'link' } as const;

const REFERENCE_READS = ['calendars.get', 'workflows.get', 'users.get', 'custom-fields.list', 'custom-objects.get'] as const;

const notFoundHere = 'Not found in this Sub-account.';

export function approvedModels(gateway: Gateway): string[] {
  const own = Object.values(gateway.options.ownModels).flatMap((m) => (m.text === undefined ? [] : [m.text]));
  return [...new Set([gateway.options.models.text, ...own])];
}

function refuse(problems: readonly FieldProblem[]): never {
  const first = problems[0];
  throw new ToolError({ code: 'invalid_input', message: first?.message ?? 'The definition is not valid.', fields: problems.map((p) => ({ path: p.path, message: p.message })) });
}

async function existing(context: ToolContext, tool: string, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const id of ids) {
    const found = await context.tools.call(tool, { id });
    if (found.ok) out.add(id);
  }
  return out;
}

export async function liveKnowledgeBases(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const found = await rows<{ id: string; name: string }>(db, 'SELECT id, name FROM ai_knowledge_bases WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL', [
    place.subAccountId,
    place.accountId,
    ids,
  ]);
  return new Map(found.map((r) => [r.id, r.name]));
}

async function objectFieldKeys(context: ToolContext, key: string): Promise<Set<string> | null> {
  const found = await context.tools.call('custom-objects.get', { key });
  if (!found.ok) return null;
  return new Set((found.data as { fields: { key: string }[] }).fields.map((f) => f.key));
}

async function contactFieldKeys(context: ToolContext): Promise<Set<string> | null> {
  const listed = await context.tools.call('custom-fields.list', { kind: 'contact' });
  if (!listed.ok) return null;
  const fields = (listed.data as { fields: { key: string }[] }).fields;
  return new Set<string>([...STANDARD_FIELDS, ...fields.map((f) => f.key)]);
}

async function checkReferences(context: ToolContext, db: ClientBase, place: Place, def: Definition, changed: ReadonlySet<string>, selfId: string | null): Promise<FieldProblem[]> {
  const problems: FieldProblem[] = [];
  if (changed.has('calendarIds')) {
    const seen = await existing(context, 'calendars.get', def.calendarIds);
    def.calendarIds.forEach((id, n) => !seen.has(id) && problems.push({ path: `calendarIds.${n}`, message: notFoundHere }));
  }
  if (changed.has('workflowIds')) {
    const seen = await existing(context, 'workflows.get', def.workflowIds);
    def.workflowIds.forEach((id, n) => !seen.has(id) && problems.push({ path: `workflowIds.${n}`, message: notFoundHere }));
  }
  if (changed.has('knowledgeBaseIds')) {
    const seen = await liveKnowledgeBases(db, place, def.knowledgeBaseIds);
    def.knowledgeBaseIds.forEach((id, n) => !seen.has(id) && problems.push({ path: `knowledgeBaseIds.${n}`, message: notFoundHere }));
  }
  if (changed.has('handoff')) {
    if (def.handoff.agentIds.length > 0) {
      const found = await rows<{ id: string }>(db, 'SELECT id FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL', [
        place.subAccountId,
        place.accountId,
        def.handoff.agentIds,
      ]);
      const seen = new Set(found.map((r) => r.id));
      def.handoff.agentIds.forEach((id, n) => {
        if (!seen.has(id)) problems.push({ path: `handoff.agentIds.${n}`, message: notFoundHere });
        else if (id === selfId) problems.push({ path: `handoff.agentIds.${n}`, message: 'An agent cannot hand off to itself.' });
      });
    }
    if (def.handoff.userId !== null && !(await existing(context, 'users.get', [def.handoff.userId])).has(def.handoff.userId)) {
      problems.push({ path: 'handoff.userId', message: notFoundHere });
    }
    const ticketAssignee = def.handoff.ticket?.assigneeId ?? null;
    if (ticketAssignee !== null && !(await existing(context, 'users.get', [ticketAssignee])).has(ticketAssignee)) {
      problems.push({ path: 'handoff.ticket.assigneeId', message: notFoundHere });
    }
  }
  if (changed.has('settableFields') || changed.has('visibleFields')) {
    const keys = await contactFieldKeys(context);
    if (keys !== null) {
      def.settableFields.forEach((key, n) => !keys.has(key) && problems.push({ path: `settableFields.${n}`, message: `${key} is not a field of this Sub-account's Contacts.` }));
      def.visibleFields.forEach((key, n) => !isRecordField(key) && !keys.has(key) && problems.push({ path: `visibleFields.${n}`, message: `${key} is not a field of this Sub-account's Contacts.` }));
    }
    const objects = new Map<string, Set<string> | null>();
    for (const [n, key] of def.visibleFields.entries()) {
      const field = recordField(key);
      if (field === null) continue;
      if (!objects.has(field.objectKey)) objects.set(field.objectKey, await objectFieldKeys(context, field.objectKey));
      const fields = objects.get(field.objectKey);
      if (fields === null || fields === undefined) problems.push({ path: `visibleFields.${n}`, message: `${field.objectKey} is not a custom object of this Sub-account.` });
      else if (!fields.has(field.fieldKey)) problems.push({ path: `visibleFields.${n}`, message: `${field.fieldKey} is not a field of ${field.objectKey}.` });
    }
  }
  return problems;
}

function partsOf(change: Record<string, unknown>): Set<string> {
  return new Set(Object.keys(change).filter((k) => change[k] !== undefined && k !== 'id' && k !== 'name'));
}

export async function needsOf(context: ToolContext, db: ClientBase, place: Place, def: Definition): Promise<z.input<typeof AgentNeed>[]> {
  const needs: z.input<typeof AgentNeed>[] = [];
  const calendars = await existing(context, 'calendars.get', def.calendarIds);
  for (const id of def.calendarIds) if (!calendars.has(id)) needs.push({ kind: 'calendar', name: id, detail: 'Choose which Calendar this agent books into here.' });
  const workflows = await existing(context, 'workflows.get', def.workflowIds);
  for (const id of def.workflowIds) if (!workflows.has(id)) needs.push({ kind: 'workflow', name: id, detail: 'Choose which workflow this agent enrols Contacts in here.' });
  const bases = await liveKnowledgeBases(db, place, def.knowledgeBaseIds);
  for (const id of def.knowledgeBaseIds) if (!bases.has(id)) needs.push({ kind: 'knowledge-base', name: id, detail: 'Choose which knowledge base this agent answers from here.' });
  return needs;
}

export interface AgentTools {
  tools: AnyTool[];
  undoTargets: Record<string, RecordUndoTarget>;
}

export function agentTools(gateway: Gateway): AgentTools {
  const model = () => gateway.options.models.text;

  const create = aiTool({
    name: 'live-ai-agents.create',
    title: 'Create an AI agent',
    description:
      'Makes an AI agent as a draft that answers nobody: its name, instructions (a prompt, a flow, goals), model, knowledge bases, a short list of tools from what AI agents may ever use, what those tools reach (Calendars, workflows, fields and tags it may set, fields customers may hear about, HTTP actions with a fixed address, text actions: messages it texts the Contact it talks to), hand-off rules, working hours and follow-ups. Publish it, then put it on Channel accounts, for it to answer customers.',
    input: z.object({
      name: z.string().max(200),
      ...DefinitionInput,
      needs: z.array(AgentNeed).max(40).optional(),
    }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'create' },
    copy: AGENT_COPY,
    includes: [...REFERENCE_READS],
    examples: [{ name: 'Front desk', instructions: { prompt: 'Answer questions about cleaning visits and book them.' }, tools: ['conversations.send', 'calendars.bookings.create'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = input.name.trim();
      if (name === '') refuse([{ path: 'name', message: 'A name is needed for the agent.' }]);
      const problems: FieldProblem[] = [];
      const def = applyChange(emptyDefinition(model()), input, problems);
      for (const entry of ownProblems(def, approvedModels(gateway))) problems.push(entry);
      for (const entry of (await checkReferences(context, db, place, def, partsOf(input), null))) problems.push(entry);
      if (problems.length) refuse(problems);
      const agent = await saveAgent(context, db, place, null, {
        id: uuidv7(),
        name,
        draft: def,
        channelAccountIds: [],
        status: 'draft',
        liveVersion: null,
        latestVersion: null,
        needs: input.needs ?? [],
        sharedItemId: null,
        deletedAt: null,
      });
      return agentOut(db, place, agent);
    },
  });

  const update = aiTool({
    name: 'live-ai-agents.update',
    title: 'Change an AI agent',
    description:
      "Changes an AI agent's draft: any part of its definition, or its name. The live version keeps answering, unchanged, until the draft is published. Tools AI agents may never have, models off the approved list and HTTP actions to anything but a public https address are refused.",
    input: z.object({ id: Id, name: z.string().max(200).optional(), ...DefinitionInput }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    copy: AGENT_COPY,
    includes: [...REFERENCE_READS],
    examples: [{ id: EXAMPLE, greeting: 'Hi, this is the front desk. How can I help?' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true });
      const name = input.name === undefined ? before.name : input.name.trim();
      if (name === '') refuse([{ path: 'name', message: 'A name is needed for the agent.' }]);
      const problems: FieldProblem[] = [];
      const def = applyChange(before.draft, input, problems);
      for (const entry of ownProblems(def, approvedModels(gateway))) problems.push(entry);
      for (const entry of (await checkReferences(context, db, place, def, partsOf(input), before.id))) problems.push(entry);
      if (problems.length) refuse(problems);
      const needs = before.needs.length === 0 ? [] : await needsOf(context, db, place, def);
      const unchanged = name === before.name && JSON.stringify(def) === JSON.stringify(before.draft) && needs.length === before.needs.length;
      if (unchanged) return kept(context, await agentOut(db, place, before));
      const agent = await saveAgent(context, db, place, before, { ...before, name, draft: def, needs });
      return agentOut(db, place, agent);
    },
  });

  const get = aiTool({
    name: 'live-ai-agents.get',
    title: 'Read an AI agent',
    description: 'An AI agent with its draft definition, its live and newest versions, its Channel accounts and what a copy still needs chosen. One in the trash or in another Sub-account is not found.',
    input: z.object({ id: Id }),
    output: LiveAgent,
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return agentOut(db, place, await loadAgent(db, place, input.id, model()));
    },
  });

  const options = aiTool({
    name: 'live-ai-agents.options',
    title: 'List what an AI agent may be given',
    description:
      "What an author can pick for an AI agent here: the tools AI agents may ever be given (anything else is refused), the Contact's standard fields it may set or tell customers about (beside the Sub-account's custom fields), and the models it may use: ours, and those an own key can serve.",
    input: z.object({}),
    output: z.object({ tools: z.array(z.string()), standardFields: z.array(z.string()), models: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: () => Promise.resolve({ tools: [...LIVE_AGENT_TOOLS], standardFields: [...STANDARD_FIELDS], models: approvedModels(gateway) }),
  });

  const list = aiTool({
    name: 'live-ai-agents.list',
    title: 'List AI agents',
    description: "The Sub-account's AI agents, oldest first; with trash, the ones in the trash instead.",
    input: z.object({ cursor: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), trash: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional() }),
    output: z.object({ agents: z.array(LiveAgent), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { trash: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Math.max(0, Number.parseInt(input.cursor, 10) || 0);
      const found = await rows<{ id: string }>(
        db,
        `SELECT id FROM ai_agents WHERE sub_account_id = $1 AND account_id = $2 AND (deleted_at IS NOT NULL) = $3 ORDER BY created_at, id LIMIT $4 OFFSET $5`,
        [place.subAccountId, place.accountId, input.trash === true, limit + 1, offset],
      );
      const agents = [];
      for (const row of found.slice(0, limit)) agents.push(await agentOut(db, place, await loadAgent(db, place, row.id, model(), { trash: true })));
      return { agents, cursor: found.length > limit ? String(offset + limit) : null };
    },
  });

  const publish = aiTool({
    name: 'live-ai-agents.publish',
    title: 'Publish an AI agent',
    description:
      'Publishes the draft as the next version, which cannot change, and makes it the one that answers customers from their next message or call; a call in progress finishes on its version. With `version`, publishes that older version again to roll back. Refused, naming the problem, when a flow step leads to a step that does not exist, a knowledge base it uses was deleted, or a copy still needs a choice.',
    input: z.object({ id: Id, version: z.number().int().min(1).optional() }),
    output: z.object({ agent: LiveAgent, version: z.number().int() }),
    tables: ['ai_agents', 'ai_agent_versions'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    copy: AGENT_COPY,
    examples: [{ id: EXAMPLE }, { id: EXAMPLE, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true });
      if (input.version !== undefined) {
        const old = await versionOf(db, place, before.id, input.version, model());
        if (old === null) refuse([{ path: 'version', message: `${before.name} has no version ${input.version}.` }]);
        const missing = await deletedBases(db, place, old);
        if (missing.length) refuse(missing);
        if (before.liveVersion === input.version && before.status === 'live') return kept(context, { agent: await agentOut(db, place, before), version: input.version });
        const agent = await saveAgent(context, db, place, before, { ...before, status: 'live', liveVersion: input.version });
        return { agent: await agentOut(db, place, agent), version: input.version };
      }
      const problems = [...flowProblems(before.draft), ...(await deletedBases(db, place, before.draft))];
      if (before.needs.length) {
        for (const entry of before.needs.map((n) => ({ path: 'needs', message: `This copy still needs a choice: ${n.detail} (${n.name})` }))) problems.push(entry);
      }
      if (problems.length) refuse(problems);
      const top = await one<{ n: number | null }>(db, 'SELECT max(version) AS n FROM ai_agent_versions WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3', [place.subAccountId, place.accountId, before.id]);
      const version = (top?.n ?? 0) + 1;
      const { principal } = context.tenant;
      await db.query(
        `INSERT INTO ai_agent_versions (sub_account_id, account_id, agent_id, version, definition, published_at, published_by_kind, published_by_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, to_timestamp($6 / 1000.0), $7, $8)`,
        [place.subAccountId, place.accountId, before.id, version, JSON.stringify(before.draft), context.now(), principal.kind, principal.id],
      );
      const agent = await saveAgent(context, db, place, before, { ...before, status: 'live', liveVersion: version, latestVersion: version });
      return { agent: await agentOut(db, place, agent), version };
    },
  });

  const unpublish = aiTool({
    name: 'live-ai-agents.unpublish',
    title: 'Unpublish an AI agent',
    description: 'Stops an AI agent at once: no version answers, and new messages on its Channel accounts wait for a person. Its versions stay, to publish again.',
    input: z.object({ id: Id }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    copy: AGENT_COPY,
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true });
      if (before.liveVersion === null) return kept(context, await agentOut(db, place, before));
      const agent = await saveAgent(context, db, place, before, { ...before, status: 'unpublished', liveVersion: null });
      return agentOut(db, place, agent);
    },
  });

  const versions = aiTool({
    name: 'live-ai-agents.versions.list',
    title: "List an AI agent's versions",
    description: "An AI agent's published versions, newest first, each with who published it and its definition; with `compare`, what changed between two of them, part by part.",
    input: z.object({ id: Id, compare: z.preprocess((v) => (typeof v === 'string' ? safeJson(v) : v), z.object({ from: z.coerce.number().int(), to: z.coerce.number().int() })).optional() }),
    output: z.object({
      versions: z.array(z.object({ version: z.number().int(), publishedAt: Instant, publishedBy: z.object({ kind: z.string(), id: z.string() }), definition: z.record(z.string(), z.unknown()) })),
      changes: z.array(z.object({ path: z.string(), before: z.unknown(), after: z.unknown() })),
    }),
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE }, { id: EXAMPLE, compare: { from: 1, to: 2 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const agent = await loadAgent(db, place, input.id, model(), { trash: true });
      const found = await rows<{ version: number; definition: Record<string, unknown>; published_at: Date; published_by_kind: string; published_by_id: string }>(
        db,
        'SELECT version, definition, published_at, published_by_kind, published_by_id FROM ai_agent_versions WHERE sub_account_id = $1 AND account_id = $2 AND agent_id = $3 ORDER BY version DESC',
        [place.subAccountId, place.accountId, agent.id],
      );
      let changes: { path: string; before: unknown; after: unknown }[] = [];
      if (input.compare !== undefined) {
        const from = found.find((v) => v.version === input.compare?.from);
        const to = found.find((v) => v.version === input.compare?.to);
        if (!from) throw invalid('compare.from', `${agent.name} has no version ${input.compare.from}.`);
        if (!to) throw invalid('compare.to', `${agent.name} has no version ${input.compare.to}.`);
        changes = compare(from.definition, to.definition);
      }
      return {
        versions: found.map((v) => ({ version: v.version, publishedAt: v.published_at.toISOString(), publishedBy: { kind: v.published_by_kind, id: v.published_by_id }, definition: v.definition })),
        changes,
      };
    },
  });

  const remove = aiTool({
    name: 'live-ai-agents.delete',
    title: 'Delete an AI agent',
    description: 'Moves an AI agent to the trash for 30 days with its versions and log. It stops answering at once and leaves its Channel accounts; restore brings it back unpublished.',
    input: z.object({ id: Id }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'delete' },
    copy: AGENT_COPY,
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true, trash: true });
      if (before.deletedAt !== null) return kept(context, await agentOut(db, place, before));
      const agent = await saveAgent(context, db, place, before, { ...before, channelAccountIds: [], liveVersion: null, deletedAt: new Date(context.now()) });
      return agentOut(db, place, agent);
    },
  });

  const restore = aiTool({
    name: 'live-ai-agents.restore',
    title: 'Restore an AI agent',
    description: 'Brings an AI agent back from the trash, unpublished, with its versions and log. Put it on Channel accounts again once it is published.',
    input: z.object({ id: Id }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'delete' },
    copy: AGENT_COPY,
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true, trash: true });
      if (before.deletedAt === null) throw invalid('id', `${before.name} is not in the trash.`);
      const agent = await saveAgent(context, db, place, before, { ...before, status: before.latestVersion === null ? 'draft' : 'unpublished', liveVersion: null, deletedAt: null });
      return agentOut(db, place, agent);
    },
  });

  const channels = aiTool({
    name: 'live-ai-agents.channels.set',
    title: 'Put an AI agent on Channel accounts',
    description:
      "Sets the Channel accounts an AI agent answers (numbers, inboxes, pages and live chat), replacing the list. One agent answers a Channel account at a time: one another agent answers is refused, naming that agent. It answers only once published.",
    input: z.object({ id: Id, channelAccountIds: z.array(Id).max(50) }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'manage-settings' },
    copy: AGENT_COPY,
    includes: ['channel-accounts.get'],
    examples: [{ id: EXAMPLE, channelAccountIds: [EXAMPLE] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadAgent(db, place, input.id, model(), { lock: true });
      const wanted = [...new Set(input.channelAccountIds)];
      const problems: FieldProblem[] = [];
      const taken = await answering(db, place, wanted, before.id);
      for (const [n, id] of wanted.entries()) {
        const other = taken.find((a) => a.channel_account_ids.includes(id));
        if (other) {
          problems.push({ path: `channelAccountIds.${n}`, message: `${other.name} already answers this Channel account; take it off ${other.name} first.` });
          continue;
        }
        if (before.channelAccountIds.includes(id)) continue;
        const found = await context.tools.call('channel-accounts.get', { id });
        if (!found.ok) problems.push({ path: `channelAccountIds.${n}`, message: notFoundHere });
      }
      if (problems.length) refuse(problems);
      if (JSON.stringify([...wanted].sort()) === JSON.stringify([...before.channelAccountIds].sort())) return kept(context, await agentOut(db, place, before));
      const agent = await saveAgent(context, db, place, before, { ...before, channelAccountIds: wanted });
      return agentOut(db, place, agent);
    },
  });

  const contactSwitch = aiTool({
    name: 'live-ai-agents.contact-switch.set',
    title: 'Switch AI replies off for a Contact',
    description: "Switches AI replies off (or back on) for one Contact, for every AI agent: their messages wait for a person. Other Contacts' messages are answered as before.",
    input: z.object({ contactId: Id, on: z.boolean() }),
    output: z.object({ contactId: Id, on: z.boolean() }),
    tables: ['ai_agent_contacts_off'],
    actionClass: 'reversible',
    principals: ['workflow', ...SETTINGS_PRINCIPALS],
    permission: { module: 'conversations', action: 'edit' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A Contact\'s own setting, not setup.' },
    includes: ['contacts.get'],
    examples: [{ contactId: EXAMPLE, on: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contact = await context.tools.call('contacts.get', { id: input.contactId });
      if (!contact.ok) throw notFound();
      const row = await one<{ off: boolean; version: string }>(
        db,
        'SELECT off, version::text FROM ai_agent_contacts_off WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, input.contactId],
      );
      const wasOn = row === undefined || !row.off;
      if (wasOn === input.on) return kept(context, { contactId: input.contactId, on: input.on });
      const version = Number(row?.version ?? 0) + 1;
      await db.query(
        `INSERT INTO ai_agent_contacts_off (sub_account_id, account_id, contact_id, off, version) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sub_account_id, account_id, contact_id) DO UPDATE SET off = EXCLUDED.off, version = EXCLUDED.version`,
        [place.subAccountId, place.accountId, input.contactId, !input.on, version],
      );
      context.activity.change({
        recordKind: CONTACT_SWITCH_KIND,
        recordId: input.contactId,
        before: row === undefined ? null : json({ on: wasOn }),
        after: json({ on: input.on }),
        versionBefore: row === undefined ? null : Number(row.version),
        versionAfter: version,
      });
      return { contactId: input.contactId, on: input.on };
    },
  });

  const handback = aiTool({
    name: 'conversations.handback',
    title: 'Hand a conversation back to its AI agent',
    description: "Hands a conversation a person took over (by replying, or by a hand-off) back to the AI agent that answers its Channel account, which answers the Contact's next message; with no agent on it yet, the agent put on it later does.",
    input: z.object({ id: Id }),
    output: z.object({ conversationId: Id, agentId: Id.nullable() }),
    tables: ['ai_agent_threads'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: 'conversations', action: 'edit' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A conversation, not setup.' },
    includes: ['conversations.get'],
    examples: [{ id: EXAMPLE }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await context.tools.call('conversations.get', { id: input.id, markRead: false });
      if (!found.ok) throw new ToolError(found.error);
      const conversation = found.data as { id: string; contactId: string; channelAccountId: string | null };
      const agents = conversation.channelAccountId === null ? [] : await answering(db, place, [conversation.channelAccountId], null);
      const agentId = agents[0]?.id ?? null;
      const row = await one<{ state: string; agent_id: string | null; handed_to: string | null; version: string }>(
        db,
        'SELECT state, agent_id, handed_to, version::text FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, conversation.id],
      );
      if (row === undefined || (row.state === 'agent' && row.handed_to === null && (row.agent_id === agentId || agentId === null))) {
        return kept(context, { conversationId: conversation.id, agentId: row?.agent_id ?? agentId });
      }
      const version = Number(row?.version ?? 0) + 1;
      await db.query(
        `INSERT INTO ai_agent_threads (sub_account_id, account_id, conversation_id, contact_id, channel_account_id, agent_id, state, handed_back_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, 'agent', to_timestamp($7 / 1000.0), $8)
         ON CONFLICT (sub_account_id, account_id, conversation_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, state = 'agent', handed_back_at = EXCLUDED.handed_back_at, handed_to = NULL, version = EXCLUDED.version`,
        [place.subAccountId, place.accountId, conversation.id, conversation.contactId, conversation.channelAccountId, agentId, context.now(), version],
      );
      context.activity.change({
        recordKind: THREAD_KIND,
        recordId: conversation.id,
        before: row === undefined ? null : json({ state: row.state, agentId: row.agent_id }),
        after: json({ state: 'agent', agentId }),
        versionBefore: row === undefined ? null : Number(row.version),
        versionAfter: version,
      });
      return { conversationId: conversation.id, agentId };
    },
  });

  async function agentIn(db: ClientBase, subAccountId: string, id: string): Promise<{ id: string; name: string; deleted_at: Date | null }> {
    const row = await one<{ id: string; name: string; deleted_at: Date | null }>(db, 'SELECT id, name, deleted_at FROM ai_agents WHERE sub_account_id = $1 AND id = $2 AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])', [subAccountId, id]);
    if (!row) throw notFound();
    return row;
  }

  async function requireReach(db: ClientBase, subAccountIds: readonly string[]): Promise<void> {
    const reach = await one<{ ids: string[] }>(db, 'SELECT tenancy.sub_account_ids()::text[] AS ids');
    const mine = new Set(reach?.ids ?? []);
    if (subAccountIds.some((id) => !mine.has(id))) throw notFound();
  }

  const share = aiTool({
    name: 'live-ai-agents.share',
    title: 'Share an AI agent with Sub-accounts',
    description:
      "At Account scope: makes a Shared item of a Sub-account's AI agent and links it to chosen Sub-accounts in your reach. Each gets its own copy with the agent's instructions, flow, tools and knowledge bases, never its Channel accounts, keys or log, and follows the item's updates in every part it has not changed itself.",
    input: z.object({ id: Id, fromSubAccountId: Id, subAccountIds: z.array(Id).min(1).max(500) }),
    output: z.object({ sharedItemId: Id, copies: z.array(z.object({ subAccountId: Id, agentId: Id })) }),
    tables: ['shared_items', 'shared_item_copies'],
    actionClass: 'reversible',
    scope: 'account',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: 'shared-items', action: 'create' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It makes a Shared item; the item itself is linked.' },
    calls: 'any',
    examples: [{ id: EXAMPLE, fromSubAccountId: EXAMPLE, subAccountIds: [EXAMPLE] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const targets = [...new Set(input.subAccountIds)];
      await requireReach(db, [input.fromSubAccountId, ...targets]);
      const agent = await agentIn(db, input.fromSubAccountId, input.id);
      if (agent.deleted_at !== null) throw invalid('id', `${agent.name} is in the trash; restore it before sharing it.`);
      if (!setupKind('live-ai-agent')) throw new ToolError({ code: 'internal', message: 'Live AI agents cannot be shared on this server.' });
      const here = callerHere(context);
      const item = await here.call<{ id: string }>('shared-items.create', { kind: 'live-ai-agent', name: agent.name, from: { subAccountId: input.fromSubAccountId, objectId: agent.id } }, 'item');
      const linked = await here.call<{ results: { subAccountId: string; ok: boolean; copy: { objectId: string } | null; error: { message: string } | null }[] }>('shared-items.link', { id: item.id, subAccountIds: targets }, 'link');
      const failed = linked.results.find((r) => !r.ok);
      if (failed) throw invalid('subAccountIds', `It could not be linked: ${failed.error?.message ?? 'the copy failed'}.`);
      return { sharedItemId: item.id, copies: linked.results.flatMap((r) => (r.copy ? [{ subAccountId: r.subAccountId, agentId: r.copy.objectId }] : [])) };
    },
  });

  const copy = aiTool({
    name: 'live-ai-agents.copy',
    title: 'Copy an AI agent',
    description:
      'Makes a one-off copy of an AI agent, with its instructions, tools and knowledge bases, as a draft; it does not follow the original. In its own Sub-account, or, at Account scope (without a Sub-account), in another Sub-account you reach (toSubAccountId).',
    input: z.object({ id: Id, toSubAccountId: Id.optional(), name: z.string().trim().min(1).max(200).optional() }),
    output: LiveAgent,
    tables: ['ai_agents'],
    actionClass: 'reversible',
    scope: 'either',
    principals: SETTINGS_PRINCIPALS,
    permission: { module: MODULE, action: 'create' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A one-off copy.' },
    calls: 'any',
    examples: [{ id: EXAMPLE, name: 'Front desk (copy)' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { accountId, subAccountId } = context.tenant;
      const from =
        subAccountId ??
        (await one<{ sub_account_id: string }>(db, 'SELECT sub_account_id FROM ai_agents WHERE account_id = $1 AND id = $2 AND sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])', [accountId, input.id]))
          ?.sub_account_id;
      if (from === undefined) throw notFound();
      const agent = await loadAgent(db, { accountId, subAccountId: from }, input.id, model());
      const to = await copyTarget(context, { to: input.toSubAccountId, from, path: 'toSubAccountId' });
      const kind = setupKind('live-ai-agent');
      if (!kind) throw new ToolError({ code: 'internal', message: 'Live AI agents cannot be copied on this server.' });
      let made: { id: string };
      try {
        const exported = await kind.export(callerIn(context, from), agent.id);
        made = await kind.create(callerIn(context, to), input.name ?? `${agent.name} (copy)`, { ...exported.definition, publish: false }, { ids: new Map(), bound: {}, parts: {} });
      } catch (error) {
        throw refusalOf(error);
      }
      const read = await context.tools.call('live-ai-agents.get', { id: made.id }, to === subAccountId ? {} : { subAccountId: to });
      if (!read.ok) throw new ToolError(read.error);
      return read.data as z.input<typeof LiveAgent>;
    },
  });

  return {
    tools: [create, update, get, list, options, publish, unpublish, versions, remove, restore, channels, contactSwitch, handback, share, copy],
    undoTargets: { [AGENT_KIND]: agentUndoTarget(), [CONTACT_SWITCH_KIND]: contactSwitchUndo(), [THREAD_KIND]: threadUndo() },
  };
}

export const CONTACT_SWITCH_KIND = 'ai-contact-switch';
export const THREAD_KIND = 'ai-agent-thread';

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function deletedBases(db: ClientBase, place: Place, def: Definition): Promise<FieldProblem[]> {
  if (def.knowledgeBaseIds.length === 0) return [];
  const found = await rows<{ id: string; name: string; deleted_at: Date | null }>(db, 'SELECT id, name, deleted_at FROM ai_knowledge_bases WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [
    place.subAccountId,
    place.accountId,
    def.knowledgeBaseIds,
  ]);
  const problems: FieldProblem[] = [];
  def.knowledgeBaseIds.forEach((id, n) => {
    const kb = found.find((f) => f.id === id);
    if (!kb) problems.push({ path: `knowledgeBaseIds.${n}`, message: 'A knowledge base it answers from no longer exists.' });
    else if (kb.deleted_at !== null) problems.push({ path: `knowledgeBaseIds.${n}`, message: `The knowledge base '${kb.name}' was deleted; remove it from the agent or restore it.` });
  });
  return problems;
}

function contactSwitchUndo(): RecordUndoTarget {
  return {
    async lockVersion(db, place, contactId) {
      const row = await one<{ version: string }>(db, 'SELECT version::text FROM ai_agent_contacts_off WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        contactId,
      ]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, contactId, state) {
      const on = (state as { on?: boolean } | null)?.on ?? true;
      const row = await one<{ version: string }>(
        db,
        'UPDATE ai_agent_contacts_off SET off = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 RETURNING version::text',
        [place.subAccountId, place.accountId, contactId, !on],
      );
      return { version: Number(row?.version ?? 1) };
    },
  };
}

function threadUndo(): RecordUndoTarget {
  return {
    async lockVersion(db, place, conversationId) {
      const row = await one<{ version: string }>(db, 'SELECT version::text FROM ai_agent_threads WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        conversationId,
      ]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, conversationId, state) {
      const s = (state ?? { state: 'person', agentId: null }) as { state?: string; agentId?: string | null };
      const row = await one<{ version: string }>(
        db,
        'UPDATE ai_agent_threads SET state = $4, agent_id = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 RETURNING version::text',
        [place.subAccountId, place.accountId, conversationId, s.state ?? 'person', s.agentId ?? null],
      );
      return { version: Number(row?.version ?? 1) };
    },
  };
}

export type { Agent };
