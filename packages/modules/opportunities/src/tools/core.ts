// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CONFIGURATION,
  EXAMPLE_ID,
  Id,
  applyValues,
  checkRequired,
  dbOf,
  filterEnv,
  derivedId,
  ensureTags,
  invalid,
  json,
  lockOwnerChange,
  notFound,
  one,
  placeOf,
  recordLines,
  recordTool,
  requireStaff,
  rows,
  saveStates,
  stateOf,
  tagNames,
  requireRight,
} from '@mados/record-core';
import { actingUserOf, INTERNAL_AGENTS, kept, NeedsPerson, notByAPerson, queryBoolean, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import { smartTagsOf } from '../smart-tags.ts';
import * as z from 'zod';
import {
  addOpportunity,
  checkLinked,
  checkedFollowers,
  checkedLostReason,
  checkStage,
  checkedValue,
  fieldsFor,
  followersAdded,
  holdLinked,
  holdPipelines,
  openInTurn,
  logNewTag,
  moved,
  needsFor,
  refuseSecondOpen,
  saveOpportunity,
  today,
  wonRevenueEvent,
} from '../opportunity.ts';
import { callTool } from '../nested.ts';
import { AtRiskInput, LocalDate, NewContact, NewValues, Opportunity, OwnerSetting, Probability, SettingsOut, Source, Status, ValueInput, newContactInput } from '../schemas.ts';
import {
  KIND,
  MODULE,
  SETTINGS_KIND,
  lockContactsOpen,
  openFor,
  describeTyped,
  loadPipeline,
  loadRows,
  loadSettings,
  readOpportunity,
  settingsOf,
  typedOf,
  visibleOpportunity,
  visiblePipeline,
  type Settings,
  type NewTyped,
} from '../store.ts';
import { databaseNow } from '@mados/db';

const AGENT_DELETE_LIMIT = 100;

function stageName(p: { stages: { id: string; name: string }[] }, id: string): string {
  return p.stages.find((s) => s.id === id)?.name ?? 'a stage that was removed';
}

async function writeSettings(context: ToolContext, next: Omit<Settings, 'id' | 'version'>): Promise<Settings> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const current = await loadSettings(db, place, true);
  const id = current?.id ?? derivedId('opportunity-settings', place.subAccountId);
  const before = current
    ? {
        severalOpen: current.severalOpen,
        lostReasons: current.lostReasons,
        currency: current.currency,
        atRisk: current.atRisk,
        allowDifferentOwners: current.allowDifferentOwners,
        ownerFollowsContact: current.ownerFollowsContact,
        contactOwnerFollows: current.contactOwnerFollows,
      }
    : null;
  const after = {
    severalOpen: next.severalOpen,
    lostReasons: next.lostReasons,
    currency: next.currency,
    atRisk: next.atRisk,
    allowDifferentOwners: next.allowDifferentOwners,
    ownerFollowsContact: next.ownerFollowsContact,
    contactOwnerFollows: next.contactOwnerFollows,
  };
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO opportunity_settings (sub_account_id, account_id, id, several_open, lost_reasons, currency, at_risk, allow_different_owners, owner_follows_contact, contact_owner_follows)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (sub_account_id, account_id) DO UPDATE SET several_open = $4, lost_reasons = $5, currency = $6, at_risk = $7,
       allow_different_owners = $8, owner_follows_contact = $9, contact_owner_follows = $10, version = opportunity_settings.version + 1
     RETURNING version`,
    [place.subAccountId, place.accountId, id, after.severalOpen, after.lostReasons, after.currency, JSON.stringify(after.atRisk), after.allowDifferentOwners, after.ownerFollowsContact, after.contactOwnerFollows],
  );
  const version = Number(row?.version ?? 1);
  context.activity.change({ recordKind: SETTINGS_KIND, recordId: id, before: before === null ? null : json(before), after: json(after), versionBefore: current?.version ?? null, versionAfter: version });
  return { id, version, ...after };
}

function settingsAnswer(s: Pick<Settings, 'severalOpen' | 'atRisk' | 'allowDifferentOwners' | 'ownerFollowsContact' | 'contactOwnerFollows'>): z.infer<typeof SettingsOut> {
  return { severalOpen: s.severalOpen, atRisk: s.atRisk, allowDifferentOwners: s.allowDifferentOwners, ownerFollowsContact: s.ownerFollowsContact, contactOwnerFollows: s.contactOwnerFollows };
}

function definedOnly<T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

async function agentDeleteLimit(context: ToolContext, action: string, accountId: string): Promise<void> {
  const sponsor = actingUserOf(context.tenant.principal);
  if (!notByAPerson(context) || sponsor === null || context.approved === true) return;
  const [counted] = await rows<{ n: string }>(
    dbOf(context),
    `SELECT count(*) AS n FROM activity_log
     WHERE account_id = $1 AND action = $2 AND on_behalf_of = $3 AND principal_kind = ANY ($4::text[]) AND at > now() - interval '30 days' AND undo_of IS NULL`,
    [accountId, action, sponsor, [...INTERNAL_AGENTS]],
  );
  const done = Number(counted?.n ?? 0);
  if (done >= AGENT_DELETE_LIMIT) throw new NeedsPerson('bulk-delete', `Agents acting for this User deleted ${done} Opportunities in the last 30 days, more than ${AGENT_DELETE_LIMIT}, so a person must approve each further delete.`);
}

export function coreTools(): AnyTool[] {
  const create = recordTool({
    name: 'opportunities.create',
    title: 'Add an Opportunity',
    description:
      "Use this to add an Opportunity for a Contact or Company in a pipeline stage (ids from pipelines_list), with a value in the Sub-account's currency. For a person not yet in the CRM, give newContact instead of contactId: they are added as a Contact in the same step. It starts open unless status is won, lost (with a lost reason) or abandoned.",
    input: z.object({
      ...NewValues,
      newContact: NewContact.optional().describe('A person to add as a Contact and make the Opportunity for, instead of contactId; at least a name, email or phone.'),
      status: Status.optional(),
      lostReason: z.string().max(200).optional().describe('One of the lost reasons, when status is lost; ignored otherwise.'),
      severalOpen: z.boolean().optional().describe("For a workflow's Opportunity step that allows several: true adds it open even when the Contact has an open one in this pipeline and the Sub-account allows one per Contact. Taken only from a workflow."),
    }),
    output: Opportunity,
    tables: ['records', 'opportunities', 'record_state', 'record_followers', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    calls: ['contacts.create'],
    examples: [{ name: 'Ada website', pipelineId: EXAMPLE_ID, stageId: EXAMPLE_ID, contactId: EXAMPLE_ID, value: { amountMicros: 5_000_000_000 } }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdPipelines(db, place, [input.pipelineId]);
      const p = await visiblePipeline(context, place, input.pipelineId);
      await checkStage(db, place, p, input.stageId);
      if (input.newContact && input.contactId) throw invalid('newContact', 'Give contactId or newContact, not both.');
      const contactId = input.newContact ? (await callTool<{ id: string }>(context, 'contacts.create', newContactInput(input.newContact))).id : (input.contactId ?? null);
      const companyId = input.companyId ?? null;
      needsFor(contactId, companyId);
      await holdLinked(db, place, [input.newContact ? null : contactId, companyId]);
      if (contactId && !input.newContact) await checkLinked(context, place, contactId, 'contact');
      if (companyId) await checkLinked(context, place, companyId, 'company');
      const status = input.status ?? 'open';
      const given = input.lostReason?.trim();
      const lostReason = status === 'lost' && given ? await checkedLostReason(db, place, given) : null;
      if (status === 'open' && !(input.severalOpen === true && context.surface === 'workflow')) await refuseSecondOpen(context, place, contactId, p.id, null);
      const value = input.value === undefined ? { amountMicros: 0, currency: (await settingsOf(db, place)).currency } : await checkedValue(db, place, input.value);
      const at = new Date(context.now()).toISOString();
      const typed: NewTyped = {
        name: input.name,
        pipelineId: p.id,
        stageId: input.stageId,
        stageEnteredAt: at,
        stageHistory: [{ stageId: input.stageId, enteredAt: at }],
        status,
        lostReason,
        amountMicros: value.amountMicros,
        currency: value.currency,
        contactId,
        companyId,
        expectedCloseDate: input.expectedCloseDate ?? null,
        closedOn: status === 'won' || status === 'lost' ? today(context.now()) : null,
        source: input.source ?? null,
        probability: input.probability ?? null,
      };
      const id = await addOpportunity(context, db, place, typed, { ownerId: input.ownerId ?? null, followerIds: input.followerIds, tags: input.tags, fields: input.fields });
      return readOpportunity(db, place, id, context.visibility);
    },
  });

  const upsert = recordTool({
    name: 'opportunities.upsert',
    title: 'Add or update a Contact\'s Opportunity',
    description:
      "Finds the Contact's open Opportunity in the pipeline and updates it with the values given, or adds one when there is none. A new one needs a name (name, or nameIfNew: the name only a new one takes, so one found keeps its own); its stage is the pipeline's first unless given.",
    input: z.object({
      ...NewValues,
      name: z.string().trim().min(1).max(300).optional(),
      nameIfNew: z.string().trim().min(1).optional().describe('The name only a new Opportunity takes, when name is not given; one found keeps its own. At most 300 characters, checked when it names one.'),
      stageId: Id.optional(),
      contactId: Id,
    }),
    output: z.object({ result: z.enum(['created', 'updated']), opportunity: Opportunity }),
    tables: ['records', 'opportunities', 'record_state', 'record_followers', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ pipelineId: EXAMPLE_ID, contactId: EXAMPLE_ID, name: 'Ada website', value: { amountMicros: 7_500_000_000 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdPipelines(db, place, [input.pipelineId]);
      const p = await visiblePipeline(context, place, input.pipelineId);
      if (input.stageId !== undefined) await checkStage(db, place, p, input.stageId);
      await holdLinked(db, place, [input.contactId, input.companyId]);
      await checkLinked(context, place, input.contactId, 'contact');
      if (input.companyId) await checkLinked(context, place, input.companyId, 'company');
      const value = input.value === undefined ? undefined : await checkedValue(db, place, input.value);
      const [open] = await openInTurn(db, place, input.contactId, p.id);
      if (!open) {
        const name = input.name ?? input.nameIfNew;
        if (name === undefined) throw invalid('name', 'A new Opportunity needs a name.');
        if (name.length > 300) throw invalid('nameIfNew', `A new Opportunity's name is at most 300 characters; this has ${name.length}.`);
        const stageId = input.stageId ?? p.stages[0]?.id ?? '';
        const at = new Date(context.now()).toISOString();
        const typed: NewTyped = {
          name,
          pipelineId: p.id,
          stageId,
          stageEnteredAt: at,
          stageHistory: [{ stageId, enteredAt: at }],
          status: 'open',
          lostReason: null,
          amountMicros: value?.amountMicros ?? 0,
          currency: value?.currency ?? (await settingsOf(db, place)).currency,
          contactId: input.contactId,
          companyId: input.companyId ?? null,
          expectedCloseDate: input.expectedCloseDate ?? null,
          closedOn: null,
          source: input.source ?? null,
          probability: input.probability ?? null,
        };
        const id = await addOpportunity(context, db, place, typed, { ownerId: input.ownerId ?? null, followerIds: input.followerIds, tags: input.tags, fields: input.fields });
        return { result: 'created' as const, opportunity: await readOpportunity(db, place, id, context.visibility) };
      }
      await requireRight(context, place, MODULE, 'edit', 'updating the matching Opportunity');
      if (input.ownerId !== undefined) await lockOwnerChange(db, place, [open.id]);
      const current = await visibleOpportunity(context, place, open.id, { lock: true });
      let next = typedOf(current.row);
      if (input.name !== undefined) next.name = input.name;
      if (value) {
        next.amountMicros = value.amountMicros;
        next.currency = value.currency;
      }
      if (input.companyId !== undefined) next.companyId = input.companyId;
      if (input.expectedCloseDate !== undefined) next.expectedCloseDate = input.expectedCloseDate;
      if (input.source !== undefined) next.source = input.source;
      if (input.probability !== undefined) next.probability = input.probability;
      if (input.stageId !== undefined && input.stageId !== next.stageId) next = moved(next, p.id, input.stageId, new Date(context.now()).toISOString());
      const { defs, hidden } = await fieldsFor(context, db, place);
      const shared = stateOf(current.record);
      if (input.ownerId !== undefined) {
        await requireStaff(db, place, input.ownerId, 'ownerId');
        shared.ownerId = input.ownerId;
      }
      if (input.followerIds !== undefined) shared.followerIds = await checkedFollowers(db, place, input.followerIds, 'followerIds');
      if (input.fields !== undefined) {
        shared.fields = applyValues(defs, current.record.fields, input.fields, hidden);
        checkRequired(defs, shared.fields, 'fields', current.record.fields);
      }
      const names = tagNames(input.tags ?? []);
      if (names.length) {
        const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
        shared.tagIds = [...new Set([...shared.tagIds, ...tags.map((t) => t.id)])].sort();
      }
      const version = await saveOpportunity(context, db, place, current, next, shared, defs);
      if (version === null) return kept(context, { result: 'updated' as const, opportunity: await readOpportunity(db, place, open.id, context.visibility) });
      followersAdded(context, open.id, current.record.followerIds, shared.followerIds);
      context.activity.event({ type: 'opportunities.updated', schemaVersion: 1, recordKind: KIND, recordId: open.id, data: { opportunityId: open.id } });
      return { result: 'updated' as const, opportunity: await readOpportunity(db, place, open.id, context.visibility) };
    },
  });

  const get = recordTool({
    name: 'opportunities.get',
    title: 'Read an Opportunity',
    description:
      'Use this to read one Opportunity by its id (from opportunities_list): its pipeline and stage, status, value, owner, Contact or Company, tags and custom fields; with smartTags: true, the smart tags it carries now.',
    input: z.object({ id: Id, smartTags: queryBoolean().optional().describe('True adds the smart tags it carries now (those whose rule it matches).') }),
    output: Opportunity,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    mcp: { core: true },
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      const { record } = await visibleOpportunity(context, place, input.id);
      const out = await readOpportunity(db, place, input.id, context.visibility);
      if (input.smartTags !== true) return out;
      const carried = await smartTagsOf(db, place, await filterEnv(db, place, KIND, context), context.visibility, [out], record.deletedAt !== null);
      return { ...out, smartTags: carried.get(out.id) ?? [] };
    },
  });

  const update = recordTool({
    name: 'opportunities.update',
    title: 'Edit an Opportunity',
    description:
      "Use this to change an Opportunity's name, value, owner, expected close date, own win probability, Contact or Company, or custom fields. Its stage changes with opportunities_move and its status with opportunities_status_set.",
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the save.'),
      name: z.string().trim().min(1).max(300).optional(),
      value: ValueInput.optional(),
      ownerId: Id.nullable().optional(),
      contactId: Id.nullable().optional(),
      companyId: Id.nullable().optional(),
      expectedCloseDate: LocalDate.nullable().optional(),
      source: Source.nullable().optional(),
      probability: Probability.nullable().optional(),
      followerIds: z.array(Id).max(100).optional().describe('The Users who follow it, replacing those who do; each one added gets a Notification.'),
      fields: z.record(z.string(), z.unknown()).optional().describe('Custom field values by key; null clears one.'),
    }),
    output: Opportunity,
    tables: ['records', 'opportunities', 'record_state', 'record_followers', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, value: { amountMicros: 7_500_000_000 } }, { id: EXAMPLE_ID, name: 'Ada website redesign' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.ownerId !== undefined) await lockOwnerChange(db, place, [input.id]);
      await holdLinked(db, place, [input.contactId, input.companyId]);
      const current = await visibleOpportunity(context, place, input.id, { lock: true });
      const { record, row } = current;
      if (input.version !== undefined && input.version !== record.version) {
        throw invalid('version', `"${row.name}" was changed since version ${input.version}: it is now version ${record.version}, ${describeTyped(row)}. Read it again and save your change on top.`);
      }
      const next = typedOf(row);
      if (input.name !== undefined) next.name = input.name;
      if (input.value !== undefined) {
        const value = await checkedValue(db, place, input.value);
        next.amountMicros = value.amountMicros;
        next.currency = value.currency;
      }
      if (input.contactId !== undefined) {
        if (input.contactId !== null && input.contactId !== row.contactId) await checkLinked(context, place, input.contactId, 'contact');
        next.contactId = input.contactId;
      }
      if (input.companyId !== undefined) {
        if (input.companyId !== null && input.companyId !== row.companyId) await checkLinked(context, place, input.companyId, 'company');
        next.companyId = input.companyId;
      }
      needsFor(next.contactId, next.companyId);
      if (next.contactId !== row.contactId && next.status === 'open') await refuseSecondOpen(context, place, next.contactId, next.pipelineId, row.id);
      if (input.expectedCloseDate !== undefined) next.expectedCloseDate = input.expectedCloseDate;
      if (input.source !== undefined) next.source = input.source;
      if (input.probability !== undefined) next.probability = input.probability;
      const { defs, hidden } = await fieldsFor(context, db, place);
      const shared = stateOf(record);
      if (input.ownerId !== undefined) {
        if (input.ownerId !== null) await requireStaff(db, place, input.ownerId, 'ownerId');
        shared.ownerId = input.ownerId;
      }
      if (input.followerIds !== undefined) shared.followerIds = await checkedFollowers(db, place, input.followerIds, 'followerIds');
      if (input.fields !== undefined) {
        shared.fields = applyValues(defs, record.fields, input.fields, hidden);
        checkRequired(defs, shared.fields, 'fields', record.fields);
      }
      const version = await saveOpportunity(context, db, place, current, next, shared, defs);
      if (version === null) return kept(context, await readOpportunity(db, place, record.id, context.visibility));
      followersAdded(context, record.id, record.followerIds, shared.followerIds);
      context.activity.event({ type: 'opportunities.updated', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { opportunityId: record.id } });
      return readOpportunity(db, place, record.id, context.visibility);
    },
  });

  const remove = recordTool({
    name: 'opportunities.delete',
    title: 'Delete an Opportunity',
    description: 'Moves an Opportunity to the trash for 30 days, where it can be restored to its stage with its notes, Tasks and files. It leaves the board, lists and search at once.',
    input: z.object({ id: Id }),
    output: Opportunity,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: () => false },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { record, row } = await visibleOpportunity(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt !== null) return kept(context, await readOpportunity(db, place, record.id, context.visibility));
      await agentDeleteLimit(context, 'opportunities.delete', place.accountId);
      recordLines(context, await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: (await databaseNow(db)).toISOString() } }], () => Promise.resolve([])));
      context.activity.event({ type: 'opportunities.deleted', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { opportunityId: record.id } });
      wonRevenueEvent(context, record.id, { typed: row, deleted: false }, { typed: row, deleted: true }, record.ownerId);
      return readOpportunity(db, place, record.id, context.visibility);
    },
  });

  const restore = recordTool({
    name: 'opportunities.restore',
    title: 'Restore an Opportunity',
    description: 'Brings an Opportunity back from the trash, in the stage it was in, with its notes, Tasks and files.',
    input: z.object({ id: Id }),
    output: Opportunity,
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const likely = (await loadRows(db, place, [input.id])).get(input.id)?.pipelineId;
      await holdPipelines(db, place, [likely]);
      const { record, row } = await visibleOpportunity(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt === null) throw notFound();
      if (row.pipelineId !== likely) await holdPipelines(db, place, [row.pipelineId]);
      const p = await loadPipeline(db, place, row.pipelineId);
      if (!p || p.deletedAt !== null) throw invalid('id', `"${row.name}" is in the pipeline "${p?.name ?? row.pipelineId}", which is in the trash; restore the pipeline first.`);
      if (row.status === 'open') await refuseSecondOpen(context, place, row.contactId, row.pipelineId, row.id, 'id');
      recordLines(context, await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: null } }], () => Promise.resolve([])));
      await db.query('UPDATE opportunities SET trashed_with = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, record.id]);
      context.activity.event({ type: 'opportunities.restored', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { opportunityId: record.id } });
      wonRevenueEvent(context, record.id, { typed: row, deleted: true }, { typed: row, deleted: false }, record.ownerId);
      return readOpportunity(db, place, record.id, context.visibility);
    },
  });

  const move = recordTool({
    name: 'opportunities.move',
    title: 'Move an Opportunity',
    description:
      "Use this to move an Opportunity to another stage of its pipeline, or to another pipeline (ids from pipelines_list). Without stageId it goes to that pipeline's first stage.",
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the move.'),
      pipelineId: Id.optional(),
      stageId: Id.optional(),
    }),
    output: Opportunity,
    tables: ['records', 'opportunities'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, stageId: EXAMPLE_ID }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const likely = input.pipelineId ?? (await loadRows(db, place, [input.id])).get(input.id)?.pipelineId;
      await holdPipelines(db, place, [likely]);
      const current = await visibleOpportunity(context, place, input.id, { lock: true });
      const { record, row } = current;
      const from = await loadPipeline(db, place, row.pipelineId);
      if (input.version !== undefined && input.version !== record.version) {
        throw invalid('version', `"${row.name}" was changed since version ${input.version}: it is really in the stage "${from ? stageName(from, row.stageId) : row.stageId}" now (version ${record.version}).`);
      }
      const pipelineId = input.pipelineId ?? row.pipelineId;
      if (pipelineId !== likely) await holdPipelines(db, place, [pipelineId]);
      const p = await visiblePipeline(context, place, pipelineId);
      const stageId = input.stageId ?? (pipelineId === row.pipelineId ? row.stageId : (p.stages[0]?.id ?? row.stageId));
      await checkStage(db, place, p, stageId);
      if (pipelineId === row.pipelineId && stageId === row.stageId) return kept(context, await readOpportunity(db, place, record.id, context.visibility));
      if (pipelineId !== row.pipelineId && row.status === 'open') await refuseSecondOpen(context, place, row.contactId, pipelineId, row.id);
      const next = moved(row, pipelineId, stageId, new Date(context.now()).toISOString());
      await saveOpportunity(context, db, place, current, next, stateOf(record), []);
      context.activity.event({
        type: 'opportunities.stage-changed',
        schemaVersion: 1,
        recordKind: KIND,
        recordId: record.id,
        data: { opportunityId: record.id, fromPipelineId: row.pipelineId, fromStageId: row.stageId, pipelineId, stageId },
      });
      return readOpportunity(db, place, record.id, context.visibility);
    },
  });

  const status = recordTool({
    name: 'opportunities.status.set',
    title: 'Set an Opportunity\'s status',
    description:
      "Use this to mark an Opportunity open, won, lost or abandoned; lost takes one of the Sub-account's lost reasons. Won or lost sets the close date to today unless closedOn gives another.",
    input: z.object({ id: Id, status: Status, lostReason: z.string().max(200).optional(), closedOn: LocalDate.optional() }),
    output: Opportunity,
    tables: ['records', 'opportunities'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, status: 'won' }, { id: EXAMPLE_ID, status: 'lost', lostReason: 'Price' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await visibleOpportunity(context, place, input.id, { lock: true });
      const { record, row } = current;
      const next = typedOf(row);
      next.status = input.status;
      const closes = input.status === 'won' || input.status === 'lost';
      const given = input.lostReason?.trim();
      if (input.status === 'lost' && given) next.lostReason = await checkedLostReason(db, place, given);
      else if (input.status !== 'lost') next.lostReason = null;
      else next.lostReason = row.status === 'lost' ? row.lostReason : null;
      next.closedOn = closes ? (input.closedOn ?? (row.closedOn !== null && (row.status === 'won' || row.status === 'lost') ? row.closedOn : today(context.now()))) : null;
      if (row.status !== 'open' && input.status === 'open' && row.contactId !== null) await refuseSecondOpen(context, place, row.contactId, row.pipelineId, row.id);
      const version = await saveOpportunity(context, db, place, current, next, stateOf(record), []);
      if (version === null) return kept(context, await readOpportunity(db, place, record.id, context.visibility));
      context.activity.event({ type: 'opportunities.status-changed', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: json({ opportunityId: record.id, from: row.status, status: next.status, lostReason: next.lostReason, closedOn: next.closedOn }) });
      return readOpportunity(db, place, record.id, context.visibility);
    },
  });

  const lostReasons = recordTool({
    name: 'opportunities.lost-reasons.update',
    title: 'Change the lost reasons',
    description: 'Replaces the Sub-account\'s list of lost reasons with this one, in order. Opportunities already lost keep their reason.',
    input: z.object({ reasons: z.array(z.string().trim().min(1).max(200)).max(100) }),
    output: z.object({ reasons: z.array(z.string()) }),
    tables: ['opportunity_settings'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ reasons: ['Price', 'Timing', 'Chose a competitor'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const reasons: string[] = [];
      for (const reason of input.reasons) if (!reasons.some((r) => r.toLowerCase() === reason.toLowerCase())) reasons.push(reason);
      const current = await settingsOf(db, place);
      if (sameValue(current.lostReasons, reasons)) return kept(context, { reasons: current.lostReasons });
      const saved = await writeSettings(context, { ...current, lostReasons: reasons });
      return { reasons: saved.lostReasons };
    },
  });

  const lostReasonsList = recordTool({
    name: 'opportunities.lost-reasons.list',
    title: 'List the lost reasons',
    description: "The Sub-account's lost reasons, in order: the ones marking an Opportunity lost picks from.",
    input: z.object({}),
    output: z.object({ reasons: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => ({ reasons: (await settingsOf(dbOf(context), placeOf(context.tenant))).lostReasons }),
  });

  const settings = recordTool({
    name: 'opportunities.settings.update',
    title: 'Change the Opportunities settings',
    description:
      "Allows (severalOpen true) or refuses several open Opportunities for the same Contact in one pipeline (a new Sub-account allows one); sets when the forecast calls an open Opportunity at risk (atRisk): high once its close date moved later slipsHigh times (2 until changed) or it sat in its stage daysHigh days (14), medium at slipsMedium times (1) or daysMedium days (7), low when only its expected close date passed; and how an Opportunity's owner and its primary Contact's owner go together: allowDifferentOwners (true until changed; false keeps them in step, so setting either owner sets the other: the Contact's open Opportunities, or the Opportunity's primary Contact), ownerFollowsContact (an Opportunity's new owner starts following its primary Contact; false until changed) and contactOwnerFollows (a Contact's new owner starts following every Opportunity it is the primary Contact of; false until changed). Turning one off stops it from then on and takes no owner or follower off. Give any of them; the answer is every setting as it now holds.",
    input: z.object({
      severalOpen: z.boolean().optional(),
      atRisk: AtRiskInput.optional(),
      allowDifferentOwners: OwnerSetting.allowDifferentOwners.optional(),
      ownerFollowsContact: OwnerSetting.ownerFollowsContact.optional(),
      contactOwnerFollows: OwnerSetting.contactOwnerFollows.optional(),
    }),
    output: SettingsOut,
    tables: ['opportunity_settings'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ severalOpen: true }, { severalOpen: false }, { atRisk: { slipsHigh: 3, daysHigh: 21 } }, { allowDifferentOwners: false }, { ownerFollowsContact: true, contactOwnerFollows: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const owners = definedOnly({ allowDifferentOwners: input.allowDifferentOwners, ownerFollowsContact: input.ownerFollowsContact, contactOwnerFollows: input.contactOwnerFollows });
      if (input.severalOpen === undefined && input.atRisk === undefined && Object.keys(owners).length === 0) {
        throw invalid('severalOpen', 'Give at least one of severalOpen, atRisk, allowDifferentOwners, ownerFollowsContact and contactOwnerFollows.');
      }
      const current = await settingsOf(db, place);
      const atRisk = { ...current.atRisk, ...definedOnly(input.atRisk ?? {}) };
      if (atRisk.slipsMedium > atRisk.slipsHigh) throw invalid('atRisk.slipsMedium', `Medium risk needs no more slips than high risk: ${atRisk.slipsMedium} is more than ${atRisk.slipsHigh}.`);
      if (atRisk.daysMedium > atRisk.daysHigh) throw invalid('atRisk.daysMedium', `Medium risk needs no more days in a stage than high risk: ${atRisk.daysMedium} is more than ${atRisk.daysHigh}.`);
      const next = { ...current, severalOpen: input.severalOpen ?? current.severalOpen, atRisk, ...owners };
      if (sameValue(settingsAnswer(next), settingsAnswer(current))) return kept(context, settingsAnswer(current));
      return settingsAnswer(await writeSettings(context, next));
    },
  });

  const settingsGet = recordTool({
    name: 'opportunities.settings.get',
    title: 'Read the Opportunities settings',
    description:
      "The Sub-account's Opportunities settings: whether a Contact may have several open Opportunities in one pipeline, when the forecast calls an open Opportunity at risk (atRisk), and how an Opportunity's owner and its primary Contact's owner go together (allowDifferentOwners, ownerFollowsContact, contactOwnerFollows).",
    input: z.object({}),
    output: SettingsOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => settingsAnswer(await settingsOf(dbOf(context), placeOf(context.tenant))),
  });

  const batchHolders = recordTool({
    name: 'opportunities.upsert.holders',
    title: 'Hold the pipeline and find open Opportunities for a batch of upserts',
    description: "For adding prospects to the CRM. Holds the pipeline before any Record and finds the open Opportunities the batch may update. After the calling tool takes the Records, checks again under the Contacts' turns. Each upsert still checks its own rights.",
    input: z.object({ pipelineId: Id, contactIds: z.array(Id), hold: z.boolean() }),
    output: z.object({ ids: z.array(Id) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'create' },
    nestedIn: ['prospects.add-to-crm'],
    examples: [{ pipelineId: EXAMPLE_ID, contactIds: [], hold: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdPipelines(db, place, [input.pipelineId]);
      if (input.hold) await lockContactsOpen(db, place, input.contactIds);
      const open = await openFor(db, place, input.contactIds, input.pipelineId);
      return { ids: open.map((row) => row.id) };
    },
  });
  const moneyHeld = recordTool({
    name: 'opportunities.money-held.get',
    title: 'Check Opportunities for values',
    description:
      "Whether any of this Sub-account's Opportunities has a value in its currency, those in the trash too. Its currency can change only while none has (clients.update asks this as part of itself).",
    input: z.object({}),
    output: z.object({ held: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const held = await one<{ held: boolean }>(dbOf(context), 'SELECT EXISTS (SELECT 1 FROM opportunities WHERE sub_account_id = $1 AND account_id = $2 AND amount_micros > 0) AS held', [place.subAccountId, place.accountId]);
      return { held: held?.held === true };
    },
  });

  return [create, upsert, batchHolders, get, update, remove, restore, move, status, lostReasons, lostReasonsList, settings, settingsGet, moneyHeld];
}

