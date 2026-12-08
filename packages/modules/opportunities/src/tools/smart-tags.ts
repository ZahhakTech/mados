// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  checkFields,
  checkOperators,
  dbOf,
  filterEnv,
  filterFields,
  invalid,
  kept,
  lockKey,
  notFound,
  placeOf,
  queryRecords,
  recordTool,
  savedFilterEnv,
  type FilterEnv,
  type Place,
} from '@mados/record-core';
import { MoneyError, microsOfAmount } from '@mados/shared/money';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SmartTag } from '../schemas.ts';
import {
  SMART_TAG_COLOURS,
  SMART_TAG_FIELD,
  insertSmartTag,
  loadSmartTag,
  loadSmartTags,
  logSmartTag,
  smartTagState,
  writeSmartTag,
  type SmartTagRow,
  type SmartTagState,
} from '../smart-tags.ts';
import { KIND, MODULE, adminHere, loadPipeline, loadPipelines, seesPipeline, settingsOf, visiblePipeline } from '../store.ts';

const SETTINGS = { module: MODULE, action: 'manage-settings' } as const;
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Snapshots and Shared items do not carry smart tags yet.' } as const;

const MAX_CONDITIONS = 20;

const Name = z.string().trim().min(1).max(60);
const Description = z.string().trim().max(200);
const Colour = z.enum(SMART_TAG_COLOURS).describe('The chip\'s colour: blue, green, orange, teal, pink or sand.');
const Rule = Filter.describe(
  'The rule, as opportunities_list\'s filter: a condition { "field": "ownerId", "op": "empty" }, or a group { "all": [...] } or { "any": [...] }. Money is { "amount": 5000 }.',
);

const LARGE = 5_000_000_000;

const TEMPLATE_KEYS = ['large-value', 'just-added', 'no-owner', 'new-and-large'] as const;
type TemplateKey = (typeof TEMPLATE_KEYS)[number];

const TEMPLATES: Readonly<Record<TemplateKey, { name: string; description: string; color: (typeof SMART_TAG_COLOURS)[number]; filter: Filter }>> = {
  'large-value': { name: 'Large deal', description: 'Worth more than 5,000.', color: 'green', filter: { field: 'value', op: 'more_than', value: LARGE } },
  'just-added': { name: 'Just added', description: 'Added in the last 3 days.', color: 'blue', filter: { field: 'createdAt', op: 'in_last_days', value: 3 } },
  'no-owner': { name: 'Needs an owner', description: 'Nobody owns it yet.', color: 'orange', filter: { field: 'ownerId', op: 'empty' } },
  'new-and-large': {
    name: 'New and large',
    description: 'Added in the last 7 days and worth more than 5,000.',
    color: 'pink',
    filter: { all: [{ field: 'createdAt', op: 'in_last_days', value: 7 }, { field: 'value', op: 'more_than', value: LARGE }] },
  },
};

function smartTagOut(tag: SmartTagRow): z.input<typeof SmartTag> {
  return { id: tag.id, version: tag.version, name: tag.name, description: tag.description, color: tag.color, pipelineId: tag.pipelineId, filter: tag.filter, deletedAt: tag.deletedAt };
}

function micros(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item, i) => micros(item, `${path}.${i}`));
  if (value !== null && typeof value === 'object') {
    const money = value as { amountMicros?: unknown; amount?: unknown; currency?: unknown };
    if (typeof money.amountMicros === 'number') return money.amountMicros;
    if (typeof money.amount === 'number') {
      try {
        return microsOfAmount(money.amount, typeof money.currency === 'string' ? money.currency : null, path);
      } catch (error) {
        if (error instanceof MoneyError) throw invalid(path, error.message);
        throw error;
      }
    }
  }
  return value;
}

function asKept(env: FilterEnv, filter: Filter, path: string): Filter {
  if ('all' in filter) return { all: filter.all.map((f, i) => asKept(env, f, `${path}.all.${i}`)) };
  if ('any' in filter) return { any: filter.any.map((f, i) => asKept(env, f, `${path}.any.${i}`)) };
  if (filter.value === undefined || !(env.spec.moneyColumns ?? []).includes(filter.field)) return filter;
  return { ...filter, value: micros(filter.value, `${path}.value`) };
}

async function checkedRule(context: ToolContext, db: ClientBase, place: Place, filter: Filter, ours = false): Promise<Filter> {
  const named = filterFields(filter);
  if (named.length === 0) throw invalid('filter', 'A smart tag needs a rule with at least one condition, such as { "field": "ownerId", "op": "empty" }.');
  if (named.length > MAX_CONDITIONS) throw invalid('filter', `A rule holds at most ${MAX_CONDITIONS} conditions; this one has ${named.length}.`);
  if (named.includes(SMART_TAG_FIELD)) throw invalid('filter', "A smart tag's rule cannot name a smart tag. Give the conditions that one stands for instead.");
  const reader = await filterEnv(db, place, KIND, context);
  const env = ours ? savedFilterEnv(reader) : reader;
  const broken = checkFields(env, filter, [], []);
  if (broken.length) throw invalid('filter', `These fields were deleted: ${broken.join(', ')}. Use fields that exist (custom-fields_list lists the custom ones).`);
  checkOperators(env, filter);
  const rule = asKept(env, filter, 'filter');
  await queryRecords(db, savedFilterEnv(env), context.visibility, { filter: rule, limit: 1, uncounted: true });
  return rule;
}

async function checkedPipeline(context: ToolContext, db: ClientBase, place: Place, pipelineId: string | null): Promise<string | null> {
  if (pipelineId === null) return null;
  const p = await loadPipeline(db, place, pipelineId);
  if (!p || p.deletedAt !== null || !seesPipeline(p, context.visibility.viewerId, await adminHere(context, place))) {
    throw invalid('pipelineId', `There is no pipeline ${pipelineId}. List the pipelines with pipelines_list, or give null for every pipeline.`);
  }
  return p.id;
}

function nameFree(live: readonly SmartTagRow[], name: string, except: string | null): void {
  const taken = live.find((tag) => tag.id !== except && tag.name.toLowerCase() === name.toLowerCase());
  if (taken) throw invalid('name', `There is already a smart tag named "${taken.name}". Choose another name, or change that one with opportunities_smart-tags_update.`);
}

async function lockSmartTags(db: ClientBase, place: Place): Promise<void> {
  await lockKey(db, 'opportunity-smart-tags', place.subAccountId);
}

export function smartTagTools(): AnyTool[] {
  const list = recordTool({
    name: 'opportunities.smart-tags.list',
    title: 'List smart tags',
    description:
      'Use this to see the smart tags: labels Opportunities carry by themselves while they match a rule, never set by hand. Each has its id, name, description, colour, rule and the pipeline it is for (null for every pipeline). With pipelineId, those that apply in that pipeline. Read which Opportunities carry one with opportunities_list: the column smartTags, or the filter { "field": "smartTag", "op": "is", "value": "<id>" }.',
    input: z.object({ pipelineId: Id.optional().describe('Only the smart tags that apply in this pipeline: its own and those for every pipeline.') }),
    output: z.object({ smartTags: z.array(SmartTag) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { pipelineId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.pipelineId !== undefined) await visiblePipeline(context, place, input.pipelineId);
      const admin = await adminHere(context, place);
      const pipelines = new Map((await loadPipelines(db, place, null)).map((p) => [p.id, p]));
      const shown = (await loadSmartTags(db, place)).filter((tag) => {
        if (tag.pipelineId === null) return true;
        if (input.pipelineId !== undefined && tag.pipelineId !== input.pipelineId) return false;
        const p = pipelines.get(tag.pipelineId);
        return p !== undefined && p.deletedAt === null && seesPipeline(p, context.visibility.viewerId, admin);
      });
      return { smartTags: shown.map(smartTagOut) };
    },
  });

  const templates = recordTool({
    name: 'opportunities.smart-tags.templates.list',
    title: 'List ready-made smart tags',
    description:
      "Use this to see the ready-made smart tags to start from: a large value, just added, no owner, and new with a large value. Add one with opportunities_smart-tags_create and its key as template; anything given beside it (a name, another rule, a pipeline) replaces the template's. Amounts are in millionths of the Sub-account's currency (currency), as rules are kept.",
    input: z.object({}),
    output: z.object({
      currency: z.string(),
      templates: z.array(z.object({ key: z.enum(TEMPLATE_KEYS), name: z.string(), description: z.string(), color: z.string(), filter: Filter })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const { currency } = await settingsOf(dbOf(context), placeOf(context.tenant));
      return { currency, templates: TEMPLATE_KEYS.map((key) => ({ key, ...TEMPLATES[key] })) };
    },
  });

  const create = recordTool({
    name: 'opportunities.smart-tags.create',
    title: 'Add a smart tag',
    description:
      'Use this to add a smart tag: a label every Opportunity matching its rule carries by itself, for one pipeline (pipelineId) or every pipeline. Give a name and a rule (filter), or a template key from opportunities_smart-tags_templates_list to start from a ready-made one. Nothing is set on any Opportunity: each carries it while it matches.',
    input: z.object({
      template: z.enum(TEMPLATE_KEYS).optional().describe('A ready-made smart tag to start from; what is given beside it replaces its name, description, colour or rule.'),
      name: Name.optional().describe('Its name, up to 60 characters; needed without a template.'),
      description: Description.optional().describe('What it marks, up to 200 characters.'),
      color: Colour.optional(),
      pipelineId: Id.nullable().optional().describe('The one pipeline it applies to (from pipelines_list); null or left out for every pipeline.'),
      filter: Rule.optional(),
    }),
    output: SmartTag,
    tables: ['opportunity_smart_tags'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: NOT_COPIED,
    examples: [{ template: 'no-owner' }, { name: 'Closing soon', color: 'teal', filter: { all: [{ field: 'status', op: 'is', value: 'open' }, { field: 'expectedCloseDate', op: 'not_empty' }] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const from = input.template === undefined ? null : TEMPLATES[input.template];
      const name = input.name ?? from?.name;
      if (name === undefined) throw invalid('name', 'A smart tag needs a name, or a template to take one from (opportunities_smart-tags_templates_list).');
      const given = input.filter ?? null;
      if (given === null && from === null) throw invalid('filter', 'A smart tag needs a rule (filter), or a template to take one from (opportunities_smart-tags_templates_list).');
      const filter = given === null ? await checkedRule(context, db, place, (from as { filter: Filter }).filter, true) : await checkedRule(context, db, place, given);
      const pipelineId = await checkedPipeline(context, db, place, input.pipelineId ?? null);
      await lockSmartTags(db, place);
      const live = await loadSmartTags(db, place);
      const state: SmartTagState = { name, description: input.description ?? from?.description ?? '', color: input.color ?? from?.color ?? 'blue', pipelineId, filter, deletedAt: null };
      const held = live.find((tag) => sameValue(smartTagState(tag), state));
      if (held) return kept(context, smartTagOut(held));
      nameFree(live, name, null);
      const id = uuidv7();
      const version = await insertSmartTag(db, place, id, state);
      logSmartTag(context, id, null, { state, version });
      return smartTagOut({ id, version, ...state });
    },
  });

  const update = recordTool({
    name: 'opportunities.smart-tags.update',
    title: 'Change a smart tag',
    description:
      'Use this to change a smart tag\'s name, description, colour, rule (filter) or the pipeline it is for (pipelineId; null for every pipeline). What is left out stays. Opportunities carry it by the new rule from the next read.',
    input: z.object({
      id: Id,
      version: z.number().int().optional().describe('The version you saw; a newer stored version refuses the save.'),
      name: Name.optional(),
      description: Description.optional(),
      color: Colour.optional(),
      pipelineId: Id.nullable().optional(),
      filter: Rule.optional(),
    }),
    output: SmartTag,
    tables: ['opportunity_smart_tags'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID, name: 'Large deal', filter: { field: 'value', op: 'more_than', value: { amount: 10000 } } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await lockSmartTags(db, place);
      const tag = await loadSmartTag(db, place, input.id, true);
      if (!tag || tag.deletedAt !== null) throw notFound();
      if (input.version !== undefined && input.version !== tag.version) {
        throw invalid('version', `"${tag.name}" was changed since version ${input.version}: it is now version ${tag.version}. Read it again with opportunities_smart-tags_list.`);
      }
      const next = smartTagState(tag);
      if (input.name !== undefined) next.name = input.name;
      if (input.description !== undefined) next.description = input.description;
      if (input.color !== undefined) next.color = input.color;
      if (input.filter !== undefined && !sameValue(input.filter, tag.filter)) next.filter = await checkedRule(context, db, place, input.filter);
      if (input.pipelineId !== undefined && input.pipelineId !== tag.pipelineId) next.pipelineId = await checkedPipeline(context, db, place, input.pipelineId);
      if (sameValue(next, smartTagState(tag))) return kept(context, smartTagOut(tag));
      if (next.name !== tag.name) nameFree(await loadSmartTags(db, place), next.name, tag.id);
      const version = await writeSmartTag(db, place, tag.id, next);
      logSmartTag(context, tag.id, { state: smartTagState(tag), version: tag.version }, { state: next, version });
      return smartTagOut({ id: tag.id, version, ...next });
    },
  });

  const remove = recordTool({
    name: 'opportunities.smart-tags.delete',
    title: 'Delete a smart tag',
    description:
      'Use this to delete a smart tag: no Opportunity carries it any more, and nothing about the Opportunities changes. A filter or smart list naming it then matches nothing until its condition is taken out. Undo brings it back.',
    input: z.object({ id: Id }),
    output: SmartTag,
    tables: ['opportunity_smart_tags'],
    actionClass: 'reversible',
    permission: SETTINGS,
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const tag = await loadSmartTag(db, place, input.id, true);
      if (!tag || tag.deletedAt !== null) throw notFound();
      const next = { ...smartTagState(tag), deletedAt: new Date(context.now()).toISOString() };
      const version = await writeSmartTag(db, place, tag.id, next);
      logSmartTag(context, tag.id, { state: smartTagState(tag), version: tag.version }, { state: next, version });
      return smartTagOut({ id: tag.id, version, ...next });
    },
  });

  return [list, templates, create, update, remove];
}
