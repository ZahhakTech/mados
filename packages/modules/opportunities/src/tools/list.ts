// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CONFIGURATION,
  EXAMPLE_ID,
  Filter,
  Id,
  ListCount,
  SHARED_FIELDS,
  Sort,
  actingUser,
  checkFields,
  checkOperators,
  dbOf,
  derivedId,
  filterEnv,
  forbidden,
  hiddenKeys,
  invalid,
  json,
  jsonParam,
  listParam,
  loadFields,
  notFound,
  one,
  placeOf,
  aggregateRecords,
  queryRecords,
  recordTool,
  listViewer,
  resolveSmartList,
  rows,
  recordValues,
  standardFields,
  kept,
  listCounting,
  listKey,
  readPosition,
  writePosition,
  type FieldDef,
  type Place,
  linkedColumns,
  type FilterEnv,
} from '@mados/record-core';
import { queryBoolean, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { AddPanel, AtRisk, ForecastMonth, MoneyTotal, Opportunity, RiskTier, StageTotal, type Status as StatusEnum, StatusTotal } from '../schemas.ts';
import { callTool } from '../nested.ts';
import {
  CARDS_KIND,
  KIND,
  MODULE,
  PIPELINE_KIND,
  adminHere,
  loadPipelines,
  loadRows,
  logPipeline,
  pipelineState,
  readOpportunities,
  seesPipeline,
  settingsOf,
  visiblePipeline,
  writePipeline,
  type PipelineRow,
  type RiskThresholds,
} from '../store.ts';
import { today } from '../opportunity.ts';
import { SMART_TAG_COLUMN, smartTagsOf } from '../smart-tags.ts';
import { BoundedLocalDate } from '@mados/shared/local-time';

const DEFAULT_LIMIT = 50;

const RISK_SHOWN = 5;

const DAY = 86_400_000;

const METRICS_QUERY = 'metrics.query';
const METRICS_RECORDS = 'metrics.records';

const EVER = { from: '1970-01-01T00:00:00.000Z', to: '2999-12-31T00:00:00.000Z' };

type Status = z.infer<typeof StatusEnum>;

interface Figure {
  value: number | null;
  currency: string | null;
  byCurrency: { amountMicros: number; currency: string }[];
}

interface MetricAnswer {
  total: Figure;
  rows: (Figure & { key: Record<string, string | null> })[];
}

async function metric(context: ToolContext, key: string, period: { from: string; to: string }, filter: Filter, breakdowns: readonly string[] = []): Promise<MetricAnswer> {
  return callTool<MetricAnswer>(context, METRICS_QUERY, { metric: key, period, timeZone: 'UTC', filter, ...(breakdowns.length ? { breakdowns: [...breakdowns] } : {}) });
}

function amountOfRow(f: Figure): bigint {
  if (f.byCurrency.length > 1 || (f.value === null && f.byCurrency.length > 0)) return f.byCurrency.reduce((n, c) => n + BigInt(c.amountMicros), 0n);
  const exact = f.byCurrency[0];
  if (exact !== undefined && exact.amountMicros === f.value) return BigInt(exact.amountMicros);
  return f.value === null ? 0n : BigInt(Math.round(f.value));
}

function rowIs(row: { key: Record<string, string | null> }, key: Readonly<Record<string, string | null>>): boolean {
  return Object.entries(key).every(([k, v]) => (row.key[k] ?? null) === v);
}

function amountOf(answer: MetricAnswer, key: Readonly<Record<string, string | null>>): bigint {
  return answer.rows.filter((r) => rowIs(r, key)).reduce((n, r) => n + amountOfRow(r), 0n);
}

function countOf(answer: MetricAnswer, key: Readonly<Record<string, string | null>>): number {
  return answer.rows.filter((r) => rowIs(r, key)).reduce((n, r) => n + (r.value ?? 0), 0);
}

async function recordsBehind(context: ToolContext, key: string, filter: Filter): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { records: { id: string }[]; cursor: string | null } = await callTool(context, METRICS_RECORDS, {
      metric: key,
      period: EVER,
      timeZone: 'UTC',
      filter,
      limit: 500,
      ...(cursor === null ? {} : { cursor }),
    });
    for (const r of page.records) ids.push(r.id);
    cursor = page.cursor;
  } while (cursor !== null);
  return ids;
}

function daysSince(at: string | null, now: number): number {
  if (at === null) return 0;
  const iso = at.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.floor((now - ms) / DAY));
}

interface RiskRow {
  id: string;
  name: string;
  amount: bigint;
  slips: number;
  daysInStage: number;
  overdue: boolean;
}

function riskTier(r: Pick<RiskRow, 'slips' | 'daysInStage' | 'overdue'>, t: RiskThresholds): 'high' | 'medium' | 'low' | null {
  if (r.slips >= t.slipsHigh || r.daysInStage >= t.daysHigh) return 'high';
  if (r.slips >= t.slipsMedium || r.daysInStage >= t.daysMedium) return 'medium';
  return r.overdue ? 'low' : null;
}

async function worstAtRisk(context: ToolContext, place: Place, open: Filter, thresholds: RiskThresholds, dateHidden: boolean): Promise<Record<'high' | 'medium' | 'low', RiskRow[]>> {
  const found = await loadRows(dbOf(context), place, await matchingIds(context, place, open));
  const now = context.now();
  const day = today(now);
  const tiers = { high: [] as RiskRow[], medium: [] as RiskRow[], low: [] as RiskRow[] };
  for (const o of found.values()) {
    const row: RiskRow = {
      id: o.id,
      name: o.name,
      amount: BigInt(o.amountMicros),
      slips: dateHidden ? 0 : o.closeDateSlips,
      daysInStage: Math.max(0, Math.floor((now - Date.parse(o.stageEnteredAt)) / DAY)),
      overdue: !dateHidden && o.expectedCloseDate !== null && o.expectedCloseDate < day,
    };
    const tier = riskTier(row, thresholds);
    if (tier) tiers[tier].push(row);
  }
  const worst = (list: RiskRow[]) =>
    [...list].sort((a, b) => b.slips - a.slips || b.daysInStage - a.daysInStage || (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0) || a.id.localeCompare(b.id)).slice(0, RISK_SHOWN);
  return { high: worst(tiers.high), medium: worst(tiers.medium), low: worst(tiers.low) };
}

export async function matchingIds(context: ToolContext, place: Place, filter: Filter | null): Promise<string[]> {
  const db = dbOf(context);
  const env = await filterEnv(db, place, KIND, context);
  return (await queryRecords(db, env, context.visibility, { filter })).ids;
}

const CONTACT_CARD_FIELDS = ['linked.contact.name', 'linked.contact.email', 'linked.contact.phone', 'linked.contact.tags'] as const;

const COUNT_FIELDS = ['taskCount', 'noteCount'] as const;
type CountField = (typeof COUNT_FIELDS)[number];

function isCount(column: string): column is CountField {
  return (COUNT_FIELDS as readonly string[]).includes(column);
}

function offeredFields(defs: readonly FieldDef[], hidden: ReadonlySet<string>): string[] {
  const standard = standardFields(KIND).filter((f) => (!(SHARED_FIELDS as readonly string[]).includes(f) || f === 'ownerId' || f === 'tags') && !hidden.has(f));
  return [...standard, ...CONTACT_CARD_FIELDS, ...COUNT_FIELDS, ...defs.filter((d) => d.deletedAt === null && !hidden.has(d.key)).map((d) => d.key)];
}

async function countsOf(context: ToolContext, db: ClientBase, place: Place, ids: readonly string[], asked: readonly CountField[]): Promise<Map<string, Partial<Record<CountField, number>>>> {
  const out = new Map<string, Partial<Record<CountField, number>>>(ids.map((id) => [id, {}]));
  if (ids.length === 0 || asked.length === 0) return out;
  if (asked.includes('taskCount')) {
    const counts = new Map<string, number>();
    const env = await filterEnv(db, place, 'task', context);
    if (env.table !== null) {
      const open = await queryRecords(db, env, context.visibility, { filter: { all: [{ field: 'done', op: 'is', value: false }, { field: 'recordIds', op: 'is', value: [...ids] }] } });
      const linked = await recordValues(db, env, open.ids, 'recordIds');
      for (const value of linked.values()) {
        const recordIds = Array.isArray(value) ? value : typeof value === 'string' ? value.replace(/^\{|\}$/g, '').split(',') : [];
        for (const id of new Set(recordIds.map(String))) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    for (const id of ids) (out.get(id) ?? {}).taskCount = counts.get(id) ?? 0;
  }
  if (asked.includes('noteCount')) {
    const found = await rows<{ id: string; n: string }>(
      db,
      `SELECT x.record_id AS id, count(*) AS n FROM record_note_records x
       JOIN record_notes n ON n.sub_account_id = x.sub_account_id AND n.account_id = x.account_id AND n.id = x.note_id AND n.deleted_at IS NULL
       WHERE x.sub_account_id = $1 AND x.account_id = $2 AND x.record_id = ANY ($3::uuid[])
       GROUP BY x.record_id`,
      [place.subAccountId, place.accountId, [...ids]],
    );
    const counts = new Map(found.map((r) => [r.id, Number(r.n)]));
    for (const id of ids) (out.get(id) ?? {}).noteCount = counts.get(id) ?? 0;
  }
  return out;
}

function resolvable(env: FilterEnv, column: string): boolean {
  try {
    checkFields(env, null, [column], []);
    return true;
  } catch {
    return false;
  }
}

async function cardsOf(db: ClientBase, place: Place, userId: string | null): Promise<{ id: string; fields: string[]; version: number } | null> {
  if (userId === null) return null;
  const row = await one<{ id: string; fields: string[]; version: string }>(db, 'SELECT id, fields, version FROM opportunity_cards WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [
    place.subAccountId,
    place.accountId,
    userId,
  ]);
  return row ? { id: row.id, fields: row.fields, version: Number(row.version) } : null;
}

const DEFAULT_PANEL = ['name', 'status', 'value', 'ownerId', 'companyId', 'tags'] as const;

function panelOf(p: PipelineRow, defs: readonly FieldDef[], hidden: ReadonlySet<string>): z.input<typeof AddPanel> {
  const live = defs.filter((d) => d.deletedAt === null);
  const keys: string[] = [...(p.addPanel ?? DEFAULT_PANEL)];
  for (const d of live) if (d.required && !keys.includes(d.key)) keys.push(d.key);
  return {
    pipelineId: p.id,
    fields: keys
      .filter((key) => !hidden.has(key) && (standardFields(KIND).includes(key) || live.some((d) => d.key === key)))
      .map((key) => ({ key, required: key === 'name' || key === 'pipelineId' || key === 'stageId' || live.some((d) => d.key === key && d.required) })),
  };
}

export function listTools(): AnyTool[] {
  const list = recordTool({
    name: 'opportunities.list',
    title: 'List Opportunities',
    description:
      "Use this to find Opportunities with a filter, or to see a pipeline's board with pipelineId (from pipelines_list), a page at a time. Returns each one's id, name, stage, status and value, and on a board each stage's count and total. The column smartTags adds the smart tags each one carries; the filter field smartTag with \"is\" and a smart tag's id (from opportunities_smart-tags_list) finds those carrying it.",
    input: z.object({
      pipelineId: Id.optional(),
      stageId: Id.optional(),
      filter: jsonParam(Filter).optional(),
      sort: listParam(jsonParam(Sort)).optional(),
      columns: listParam(z.string()).optional(),
      smartListId: Id.optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      count: ListCount,
    }),
    output: z.object({
      opportunities: z.array(Opportunity),
      count: z.number().int(),
      cursor: z.string().nullable(),
      stages: z.array(StageTotal).optional(),
      cardFields: z.array(z.string()).optional(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { filter: { field: 'status', op: 'is', value: 'open' }, sort: [{ field: 'value', direction: 'desc' }], limit: 20 }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const trash = input.trash === true;
      const p = input.pipelineId === undefined ? null : await visiblePipeline(context, place, input.pipelineId);
      const env = await filterEnv(db, place, KIND, context);
      let smart = (input.columns ?? []).includes(SMART_TAG_COLUMN);
      const given = (input.columns ?? []).filter((c) => !isCount(c) && c !== SMART_TAG_COLUMN);
      let counts = (input.columns ?? []).filter(isCount);
      const asked = p !== null ? given.filter((c) => !c.startsWith('linked.') || resolvable(env, c)) : given;
      checkFields(env, input.filter ?? null, asked, input.sort ?? []);
      checkOperators(env, input.filter ?? null);
      let filter: Filter | null = input.filter ?? null;
      let sort = input.sort ?? [];
      let columns = asked;
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== KIND) throw notFound();
        if (resolved.broken.length) return { opportunities: [], count: 0, cursor: null };
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
        smart = smart || resolved.list.columns.includes(SMART_TAG_COLUMN);
        columns = [...new Set([...resolved.list.columns.filter((c) => c !== SMART_TAG_COLUMN), ...columns])];
      }
      const cardFields = p ? ((await cardsOf(db, place, context.visibility.viewerId))?.fields ?? []) : [];
      if (p) {
        const linkedCards = cardFields.filter((f) => f.startsWith('linked.') && resolvable(env, f));
        columns = [...new Set([...columns, ...linkedCards])];
        counts = [...new Set([...counts, ...cardFields.filter(isCount)])];
      }
      const board: Filter | null = p ? { field: 'pipelineId', op: 'is', value: p.id } : null;
      const scoped: Filter | null = board ? (filter ? { all: [board, filter] } : board) : filter;
      const column: Filter | null = input.stageId === undefined ? scoped : scoped ? { all: [scoped, { field: 'stageId', op: 'is', value: input.stageId }] } : { field: 'stageId', op: 'is', value: input.stageId };
      const key = listKey({ kind: KIND, filter: column, sort, trash, smartListId: input.smartListId ?? null });
      const { offset, asOf } = readPosition(input.cursor, key);
      const limit = input.limit ?? DEFAULT_LIMIT;
      const fromStages = p !== null && input.stageId === undefined && input.cursor === undefined && input.count !== false;
      const result = await queryRecords(db, env, context.visibility, { filter: column, sort, limit, offset, asOf, trash, ...listCounting(fromStages ? false : input.count) });
      if (result.broken.length) return { opportunities: [], count: 0, cursor: null };
      const extra = await linkedColumns(db, env, result.ids, columns);
      const counted = await countsOf(context, db, place, result.ids, counts);
      const read = await readOpportunities(db, place, result.ids, context.visibility, columns);
      const carried = smart ? await smartTagsOf(db, place, env, context.visibility, read, trash) : null;
      const opportunities = read.map((o) => {
        const linked = extra.get(o.id);
        const count = counted.get(o.id) ?? {};
        const row = linked || counts.length ? { ...o, fields: { ...o.fields, ...linked, ...count } } : o;
        return carried ? { ...row, smartTags: carried.get(o.id) ?? [] } : row;
      });
      const out: {
        opportunities: typeof opportunities;
        count: number;
        cursor: string | null;
        stages?: z.input<typeof StageTotal>[];
        cardFields?: string[];
      } = { opportunities, count: result.count, cursor: result.next ? writePosition(result.next.offset, key, result.next.asOf ?? new Date(context.now()).toISOString()) : null };
      if (p) {
        const valueHidden = context.visibility.hiddenFields.includes('value');
        const { groups } = await aggregateRecords(db, env, context.visibility, { filter: scoped, trash, groupBy: ['stageId'], ...(valueHidden ? {} : { sum: 'value' }) });
        const totals = new Map(groups.map((g) => [g.keys[0] ?? null, g]));
        if (fromStages) out.count = groups.reduce((n, g) => n + g.count, 0);
        const { currency } = await settingsOf(db, place);
        out.stages = p.stages.map((s) => {
          const t = totals.get(s.id);
          return { stageId: s.id, count: t?.count ?? 0, ...(valueHidden ? {} : { total: { amountMicros: Number(t?.sum ?? 0), currency } }) };
        });
        const defs = await loadFields(db, place, KIND);
        const hidden = hiddenKeys(defs, context.visibility);
        out.cardFields = cardFields.filter((f) => !hidden.has(f) && (!f.startsWith('linked.') || resolvable(env, f)));
      }
      return out;
    },
  });

  const cards = recordTool({
    name: 'opportunities.board.cards.set',
    title: 'Choose your board card fields',
    description: "Sets which fields the caller's own board cards show, in order; nobody else's cards change. The answer lists the fields they may choose from.",
    input: z.object({ fields: z.array(z.string()).max(20) }),
    output: z.object({ fields: z.array(z.string()), offered: z.array(z.string()) }),
    tables: ['opportunity_cards'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ fields: ['value', 'ownerId'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = actingUser(context.tenant);
      if (userId === null) throw forbidden('Only a User, or an agent acting for one, keeps board cards.');
      const defs = await loadFields(db, place, KIND);
      const offered = offeredFields(defs, hiddenKeys(defs, context.visibility));
      const fields = [...new Set(input.fields)];
      fields.forEach((f) => {
        if (!offered.includes(f)) throw invalid(`fields.${input.fields.indexOf(f)}`, `There is no field "${f}" to show on cards.`);
      });
      const current = await cardsOf(db, place, userId);
      if (sameValue(current?.fields ?? [], fields)) return kept(context, { fields, offered });
      const id = current?.id ?? derivedId('opportunity-cards', place.subAccountId, userId);
      const row = await one<{ version: string }>(
        db,
        `INSERT INTO opportunity_cards (sub_account_id, account_id, id, user_id, fields) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (sub_account_id, account_id, user_id) DO UPDATE SET fields = $5, version = opportunity_cards.version + 1 RETURNING version`,
        [place.subAccountId, place.accountId, id, userId, fields],
      );
      const version = Number(row?.version ?? 1);
      context.activity.change({
        recordKind: CARDS_KIND,
        recordId: id,
        before: current ? json({ fields: current.fields }) : null,
        after: json({ fields }),
        versionBefore: current?.version ?? null,
        versionAfter: version,
      });
      return { fields, offered };
    },
  });

  const panelGet = recordTool({
    name: 'opportunities.add-panel.get',
    title: "Read a pipeline's add panel",
    description: 'The fields the add-Opportunity panel of a pipeline shows, in order: until one is chosen, its name, status, value, owner, Company and tags. Required fields always show; fields the caller\'s Role hides never do.',
    input: z.object({ pipelineId: Id }),
    output: AddPanel,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ pipelineId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.pipelineId);
      const defs = await loadFields(db, place, KIND);
      return panelOf(p, defs, hiddenKeys(defs, context.visibility));
    },
  });

  const panelSet = recordTool({
    name: 'opportunities.add-panel.set',
    title: "Choose a pipeline's add panel",
    description: 'Sets which fields the add-Opportunity panel of a pipeline shows, in order: standard fields or custom field keys. Required fields left out are added at the end, since they always show.',
    input: z.object({ pipelineId: Id, fields: z.array(z.string()).max(100) }),
    output: AddPanel,
    tables: ['pipelines'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ pipelineId: EXAMPLE_ID, fields: ['name', 'value'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.pipelineId, { lock: true });
      const defs = await loadFields(db, place, KIND);
      const live = defs.filter((d) => d.deletedAt === null);
      const fields = [...new Set(input.fields)];
      fields.forEach((f) => {
        if (!standardFields(KIND).includes(f) && !live.some((d) => d.key === f)) throw invalid(`fields.${input.fields.indexOf(f)}`, `There is no field "${f}".`);
      });
      for (const d of live) if (d.required && !fields.includes(d.key)) fields.push(d.key);
      const before = pipelineState(p);
      if (sameValue(before.addPanel, fields)) return kept(context, panelOf(p, defs, hiddenKeys(defs, context.visibility)));
      const next = { ...before, addPanel: fields };
      const version = await writePipeline(db, place, p.id, next);
      logPipeline(context, p.id, { state: before, version: p.version }, { state: next, version });
      context.activity.event({ type: 'pipelines.add-panel-changed', schemaVersion: 1, data: { pipelineId: p.id, recordKind: PIPELINE_KIND } });
      return panelOf({ ...p, ...next, version }, defs, hiddenKeys(defs, context.visibility));
    },
  });

  const forecast = recordTool({
    name: 'opportunities.forecast',
    title: 'Forecast pipelines',
    description:
      "Use this to forecast a pipeline (pipelineId) or every pipeline the caller sees (no pipelineId): by expected close month, the open value of open Opportunities, that value weighted by win probability (each stage's, or each Opportunity's own where its pipeline uses them and it has one), and the won value by close month, with open Opportunities that have no expected close date apart; the weighted value of every open Opportunity in all, dated or not (weighted); each status's count and total; and the open Opportunities at risk in three tiers, by the Sub-account's thresholds (opportunities_settings_get): high once the expected close date moved later 2 or more times or it sat 14 or more days in its stage, medium at 1 time or 7 days, low when only its expected close date passed. Only Opportunities the caller may see count; a Role that hides the expected close date gets no months and nothing undated, but still the weighted total.",
    input: z.object({ pipelineId: Id.optional().describe('The pipeline to forecast; left out, every pipeline the caller sees.') }),
    output: z.object({
      pipelineId: Id.nullable(),
      months: z.array(ForecastMonth).optional(),
      undated: z.object({ open: MoneyTotal, weighted: MoneyTotal, opportunityIds: z.array(Id) }).optional(),
      weighted: MoneyTotal,
      statuses: z.object({ open: StatusTotal, won: StatusTotal, lost: StatusTotal, abandoned: StatusTotal }),
      atRisk: z.object({ thresholds: AtRisk, high: RiskTier, medium: RiskTier, low: RiskTier }),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [METRICS_QUERY, METRICS_RECORDS],
    snapshot: true,
    examples: [{ pipelineId: EXAMPLE_ID }, {}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let scope: Filter;
      if (input.pipelineId !== undefined) {
        const p = await visiblePipeline(context, place, input.pipelineId);
        scope = { field: 'pipelineId', op: 'is', value: p.id };
      } else {
        const admin = await adminHere(context, place);
        const seen = (await loadPipelines(db, place, null)).filter((p) => p.deletedAt === null && seesPipeline(p, context.visibility.viewerId, admin));
        scope = seen.length ? { any: seen.map((p): Filter => ({ field: 'pipelineId', op: 'is', value: p.id })) } : { field: 'pipelineId', op: 'empty' };
      }
      const and = (...more: Filter[]): Filter => ({ all: [scope, ...more] });
      const open = and({ field: 'status', op: 'is', value: 'open' });
      const hidden = context.visibility.hiddenFields;
      const dateHidden = hidden.includes('expectedCloseDate');
      const { currency, atRisk: thresholds } = await settingsOf(db, place);
      const money = (amountMicros: bigint) => ({ amountMicros: Number(amountMicros), currency });

      const statusValue = await metric(context, 'opportunities.value', EVER, scope, ['status']);
      const statusCount = await metric(context, 'opportunities.new', EVER, scope, ['status']);
      const status = (st: Status) => ({ count: countOf(statusCount, { status: st }), total: money(amountOf(statusValue, { status: st })) });
      const statuses = { open: status('open'), won: status('won'), lost: status('lost'), abandoned: status('abandoned') };
      const weighted = amountOfRow((await metric(context, 'opportunities.weighted-value', EVER, open)).total);

      let months: { month: string; open: bigint; weighted: bigint; won: bigint }[] | undefined;
      let undated: { open: bigint; weighted: bigint; opportunityIds: string[] } | undefined;
      if (!dateHidden) {
        const openByDate = await metric(context, 'opportunities.value', EVER, open, ['expectedCloseDate']);
        const weightedByDate = await metric(context, 'opportunities.weighted-value', EVER, open, ['expectedCloseDate']);
        const wonByDate = hidden.includes('closedOn')
          ? null
          : await metric(context, 'opportunities.value', EVER, and({ field: 'status', op: 'is', value: 'won' }, { field: 'closedOn', op: 'not_empty' }), ['closedOn']);
        const byMonth = new Map<string, { open: bigint; weighted: bigint; won: bigint }>();
        const month = (date: string) => {
          const m = date.slice(0, 7);
          let entry = byMonth.get(m);
          if (!entry) byMonth.set(m, (entry = { open: 0n, weighted: 0n, won: 0n }));
          return entry;
        };
        const parts = { open: 0n, weighted: 0n };
        for (const row of openByDate.rows) {
          const date = row.key['expectedCloseDate'] ?? null;
          if (date === null) parts.open += amountOfRow(row);
          else month(date).open += amountOfRow(row);
        }
        for (const row of weightedByDate.rows) {
          const date = row.key['expectedCloseDate'] ?? null;
          if (date === null) parts.weighted += amountOfRow(row);
          else month(date).weighted += amountOfRow(row);
        }
        for (const row of wonByDate?.rows ?? []) {
          const date = row.key['closedOn'] ?? null;
          if (date !== null) month(date).won += amountOfRow(row);
        }
        months = [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([m, v]) => ({ month: m, ...v }));
        const ids = await recordsBehind(context, 'opportunities.new', and({ field: 'status', op: 'is', value: 'open' }, { field: 'expectedCloseDate', op: 'empty' }));
        undated = { ...parts, opportunityIds: ids.sort() };
      }

      const keys = ['stageEnteredAt', ...(dateHidden ? [] : ['closeDateSlips', 'expectedCloseDate'])];
      const riskCount = await metric(context, 'opportunities.new', EVER, open, keys);
      const riskValue = await metric(context, 'opportunities.value', EVER, open, keys);
      const now = context.now();
      const day = today(now);
      const tierOfKey = (key: Readonly<Record<string, string | null>>) => {
        const date = key['expectedCloseDate'] ?? null;
        return riskTier({ slips: Number(key['closeDateSlips'] ?? 0) || 0, daysInStage: daysSince(key['stageEnteredAt'] ?? null, now), overdue: !dateHidden && date !== null && date < day }, thresholds);
      };
      const totals = { high: { count: 0, value: 0n }, medium: { count: 0, value: 0n }, low: { count: 0, value: 0n } };
      for (const row of riskCount.rows) {
        const tier = tierOfKey(row.key);
        if (tier) totals[tier].count += row.value ?? 0;
      }
      for (const row of riskValue.rows) {
        const tier = tierOfKey(row.key);
        if (tier) totals[tier].value += amountOfRow(row);
      }
      const named = await worstAtRisk(context, place, open, thresholds, dateHidden);
      const tierOut = (tier: 'high' | 'medium' | 'low') => ({
        count: totals[tier].count,
        value: money(totals[tier].value),
        opportunities: named[tier].map((r) => ({ id: r.id, name: r.name, daysInStage: r.daysInStage, ...(dateHidden ? {} : { slips: r.slips, overdue: r.overdue }) })),
      });
      return {
        pipelineId: input.pipelineId ?? null,
        ...(months === undefined ? {} : { months: months.map((m) => ({ month: m.month, open: money(m.open), weighted: money(m.weighted), won: money(m.won) })) }),
        ...(undated === undefined ? {} : { undated: { open: money(undated.open), weighted: money(undated.weighted), opportunityIds: undated.opportunityIds } }),
        weighted: money(weighted),
        statuses,
        atRisk: { thresholds, high: tierOut('high'), medium: tierOut('medium'), low: tierOut('low') },
      };
    },
  });

  const report = recordTool({
    name: 'opportunities.report',
    title: 'Report on a pipeline',
    description:
      "Use this to see how a pipeline sells: of its Opportunities added in a period (all time when from and to are left out), how many reached each stage and moved on to the next, how many are open, won, lost and abandoned, the win rate (won out of won and lost), lost Opportunities by reason, the average won value and the average days from added to won. Only Opportunities the caller may see count.",
    input: z.object({
      pipelineId: Id,
      from: BoundedLocalDate.optional().describe('The first day Opportunities were added on (YYYY-MM-DD).'),
      to: BoundedLocalDate.optional().describe('The last day Opportunities were added on (YYYY-MM-DD).'),
    }),
    output: z.object({
      pipelineId: Id,
      total: z.number().int(),
      stages: z.array(z.object({ stageId: Id, reached: z.number().int(), movedOn: z.number().int() })),
      statuses: z.object({ open: z.number().int(), won: z.number().int(), lost: z.number().int(), abandoned: z.number().int() }),
      winRate: z.number().nullable().describe('Won out of won and lost, 0 to 1; null when none closed.'),
      lostReasons: z.array(z.object({ reason: z.string().nullable(), count: z.number().int(), value: MoneyTotal })),
      averageWon: MoneyTotal.nullable(),
      averageDaysToWin: z.number().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [METRICS_QUERY],
    snapshot: true,
    examples: [{ pipelineId: EXAMPLE_ID, from: '2026-10-01', to: '2026-10-31' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.pipelineId);
      const period = {
        from: input.from === undefined ? EVER.from : `${input.from}T00:00:00.000Z`,
        to: input.to === undefined ? EVER.to : new Date(Math.min(Date.parse(`${input.to}T00:00:00Z`) + DAY, Date.parse(EVER.to))).toISOString(),
      };
      const scope: Filter = { field: 'pipelineId', op: 'is', value: p.id };
      const and = (...more: Filter[]): Filter => ({ all: [scope, ...more] });
      const hidden = context.visibility.hiddenFields;
      const { currency } = await settingsOf(db, place);
      const money = (amountMicros: bigint) => ({ amountMicros: Number(amountMicros), currency });
      const values = await metric(context, 'opportunities.value', period, scope, ['status']);
      const counts = await metric(context, 'opportunities.new', period, scope, ['status']);
      const statuses = { open: countOf(counts, { status: 'open' }), won: countOf(counts, { status: 'won' }), lost: countOf(counts, { status: 'lost' }), abandoned: countOf(counts, { status: 'abandoned' }) };
      const entered = await metric(context, 'opportunities.new', period, scope, ['stagesEntered', 'status']);
      const order = new Map(p.stages.map((s, i) => [s.id, i]));
      const reached = p.stages.map(() => 0);
      for (const row of entered.rows) {
        const n = row.value ?? 0;
        let furthest = row.key['status'] === 'won' ? p.stages.length - 1 : -1;
        for (const id of (row.key['stagesEntered'] ?? '').split(',')) {
          const i = order.get(id);
          if (i !== undefined && p.stages[i]?.inReports !== false) furthest = Math.max(furthest, i);
        }
        for (let i = 0; i <= furthest; i++) reached[i] = (reached[i] ?? 0) + n;
      }
      const lost = and({ field: 'status', op: 'is', value: 'lost' });
      let lostReasons: { reason: string | null; count: number; value: { amountMicros: number; currency: string } }[] = [];
      if (!hidden.includes('lostReason')) {
        const byCount = await metric(context, 'opportunities.new', period, lost, ['lostReason']);
        const byValue = await metric(context, 'opportunities.value', period, lost, ['lostReason']);
        lostReasons = byCount.rows
          .filter((r) => (r.value ?? 0) > 0)
          .map((r) => ({ reason: r.key['lostReason'] ?? null, count: r.value ?? 0, value: money(amountOf(byValue, { lostReason: r.key['lostReason'] ?? null })) }))
          .sort((a, b) => b.count - a.count);
      }
      const wonValue = amountOf(values, { status: 'won' });
      const wonDays = statuses.won === 0 || hidden.includes('closedOn') ? null : amountOfRow((await metric(context, 'opportunities.days-to-win', period, and({ field: 'status', op: 'is', value: 'won' }))).total);
      const closed = statuses.won + statuses.lost;
      return {
        pipelineId: p.id,
        total: statuses.open + statuses.won + statuses.lost + statuses.abandoned,
        stages: p.stages.flatMap((s, i) => (s.inReports ? [{ stageId: s.id, reached: reached[i] ?? 0, movedOn: ((j) => (j < 0 ? statuses.won : (reached[j] ?? 0)))(p.stages.findIndex((x, k) => k > i && x.inReports)) }] : [])),
        statuses,
        winRate: closed === 0 ? null : statuses.won / closed,
        lostReasons,
        averageWon: statuses.won === 0 ? null : money(wonValue / BigInt(statuses.won)),
        averageDaysToWin: wonDays === null ? null : Math.round((Number(wonDays) / statuses.won) * 10) / 10,
      };
    },
  });

  return [list, cards, panelGet, panelSet, forecast, report];
}
