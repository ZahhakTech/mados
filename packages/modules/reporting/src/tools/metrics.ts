// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  CONFIGURATION,
  EXAMPLE_ID,
  PRINCIPALS,
  Filter,
  Id,
  KINDS,
  checkFields,
  checkOperators,
  dbOf,
  filterEnv,
  invalid,
  json,
  jsonParam,
  listParam,
  loadFields,
  mayDoIn,
  notFound,
  recordTool,
  kept,
  type Place,
} from '@mados/record-core';
import { ERROR_STATUS, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { MODULE, ZONE_READ, placesOf, readerOf, requireSubAccount, zoneHere, type Deps } from '../common.ts';
import { CUSTOM_PREFIX, customDefinition, customId, hidesCustom, loadCustom, recordsBehind, resolveMetric, runQuery, viewsMetric, type CustomRow } from '../engine.ts';
import { resolvePeriod } from '../period.ts';
import { Compare, CustomMetric, Formula, MetricInfo, MetricKey, MetricResult, MODELS, Period, TimeZone, Touch } from '../schemas.ts';
import { CLICK_KINDS } from '../registry.ts';
import { CONTACT_TOUCHES_SQL } from '../touches.ts';

type ClickKind = (typeof CLICK_KINDS)[number];
import { METRIC, insert, load, logLine, update } from '../store.ts';
import { DEFAULT_PERIOD, figureFor, filterFor, type StoredWidget } from '../widgets.ts';
import { accessibleDashboard } from './dashboards.ts';
import { rows } from '@mados/record-core';
import { databaseNow } from '@mados/db';

const UNITS = ['count', 'money', 'seconds', 'ratio'] as const;
void UNITS;

export function customOut(row: CustomRow) {
  return {
    id: row.id,
    key: `${CUSTOM_PREFIX}${row.id}`,
    name: row.name,
    kind: row.kind,
    over: row.over,
    field: row.field,
    filter: row.filter,
    dateBy: row.dateBy,
    formula: row.formula,
    version: row.version,
    rebuild: { status: 'done' as const, version: row.version },
    deletedAt: row.deletedAt,
  };
}

function stateOf(row: Omit<CustomRow, 'id' | 'version' | 'deletedAt'>) {
  return { name: row.name, kind: row.kind, over: row.over, field: row.field, filter: row.filter, dateBy: row.dateBy, formula: row.formula };
}

async function visibleCustom(context: ToolContext, place: Place, id: string): Promise<CustomRow> {
  const db = dbOf(context);
  const row = await loadCustom(db, place, id);
  if (!row || row.deletedAt !== null || (await hidesCustom(db, place, row, context.visibility))) throw notFound();
  return row;
}

async function checkOver(context: ToolContext, place: Place, values: { kind: CustomRow['kind']; over: string | null; field: string | null; filter: CustomRow['filter']; dateBy: string | null }) {
  if (values.kind === 'formula') return;
  const over = values.over ?? 'contact';
  if (!(over in KINDS) && !/^custom:[0-9a-f-]{36}$/.test(over)) throw invalid('over', `A custom Metric counts or sums a kind of Record (${Object.keys(KINDS).join(', ')}), not "${over}".`);
  const db = dbOf(context);
  const env = await filterEnv(db, place, over, context);
  if (values.kind === 'sum') {
    if (!values.field) throw invalid('field', 'A sum needs the number or money field it adds up.');
    const def = env.defs.find((d) => d.key === values.field && d.deletedAt === null);
    if (!def || env.hidden.has(def.key) || !['number', 'money', 'calculated'].includes(def.type)) {
      throw invalid('field', `"${values.field}" is not a number or money field of ${over}.`);
    }
  }
  if (values.filter) {
    const broken = checkFields(env, values.filter, [], []);
    if (broken.length) throw invalid('filter', `The filter uses the deleted field ${broken.join(', ')}.`);
    checkOperators(env, values.filter, 'filter');
  }
  if ((values.dateBy ?? 'createdAt') !== 'createdAt') throw invalid('dateBy', `A custom Metric over ${over} counts by createdAt, not "${values.dateBy}".`);
}

async function checkFormula(context: ToolContext, deps: Deps, place: Place, formula: CustomRow['formula'], self: string | null): Promise<void> {
  if (!formula) throw invalid('formula', 'A formula Metric needs its formula: an operation and two Metrics.');
  const reader = readerOf(context, deps);
  const seen = new Set<string>();
  const walk = async (keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      if (self !== null && key === `${CUSTOM_PREFIX}${self}`) throw invalid('formula', 'A Metric cannot refer to itself, directly or through another Metric.');
      if (seen.has(key)) continue;
      seen.add(key);
      let def;
      try {
        def = (await resolveMetric(reader, place, key, 'formula')).def;
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'not_found') throw invalid('formula', `There is no Metric "${key}".`);
        throw error;
      }
      if (def.source.type === 'formula') await walk(def.source.metrics);
    }
  };
  await walk(formula.metrics);
}

const queryInput = z.object({
  metric: MetricKey,
  period: jsonParam(Period),
  compare: Compare.optional(),
  timeZone: TimeZone.optional(),
  breakdowns: listParam(z.string().min(1)).optional(),
  filter: jsonParam(Filter).optional(),
  interval: z.enum(['day', 'week', 'month']).optional(),
  dateBy: z.string().optional(),
  model: z.enum(MODELS).optional(),
  clientIds: listParam(Id).optional(),
});

export function metricTools(deps: Deps): AnyTool[] {
  const query = recordTool({
    name: 'metrics.query',
    title: 'Read a Metric',
    description:
      "A Metric's figure for a period: a preset in the time zone (the Sub-account's unless given; this year runs to its end, the last 12 months are today and the 12 months before it) or a custom range of instants, honoured to the millisecond. Optionally compared with the period of the same length before it (previous-period) or the same days and times a year earlier (previous-year), breakdowns and filters the Metric allows, a series by day, week or month, the date to count by, and first or latest source. Figures follow your Role: only Records you may see count, and hidden fields are unknown. Account-level callers may sum chosen Sub-accounts (clientIds), or break the figure down by clientId. A Member in their portal reads only figures about themselves (the facts whose Contact is theirs, such as an affiliate's own clicks and commissions), never a figure of the Sub-account's Records.",
    input: queryInput,
    output: MetricResult,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    includes: [ZONE_READ],
    snapshot: true,
    examples: [
      { metric: 'contacts.new', period: { preset: 'last-week' } },
      { metric: 'contacts.new', period: { preset: 'this-month' }, breakdowns: ['source'], compare: 'previous-period' },
      { metric: 'calls.count', period: { preset: 'yesterday' }, breakdowns: ['status'] },
      { metric: 'opportunities.won-revenue', period: { preset: 'this-year' }, interval: 'month', compare: 'previous-year' },
    ],
    handler: async (input, context) => {
      if (context.tenant.principal.kind === 'member' && input.clientIds !== undefined) throw invalid('clientIds', 'A Member reads figures about themselves in their own portal only.');
      const places = await placesOf(context, input.clientIds);
      return runQuery(readerOf(context, deps), {
        metric: input.metric,
        period: input.period,
        timeZone: await zoneHere(context, input.timeZone),
        compare: input.compare,
        breakdowns: input.breakdowns,
        filter: input.filter ?? null,
        interval: input.interval,
        dateBy: input.dateBy,
        model: input.model,
        places,
      });
    },
  });

  const together = recordTool({
    name: 'metrics.query-many',
    title: 'Read several Metrics for one period',
    description: 'Reads up to twelve Metrics using the same period, filters and comparison. Each figure or refusal is returned in the order requested.',
    input: queryInput.omit({ metric: true }).extend({
      metrics: z.preprocess(value => typeof value === 'string' ? [value] : value, z.array(MetricKey).min(1).max(12)),
    }),
    output: z.object({ figures: z.array(z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), data: MetricResult }),
      z.object({ ok: z.literal(false), error: z.object({
        code: z.enum(Object.keys(ERROR_STATUS) as (keyof typeof ERROR_STATUS)[]),
        message: z.string(),
        fields: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
      }) }),
    ])) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    calls: ['metrics.query'],
    snapshot: true,
    examples: [{ metrics: ['workflows.count', 'workflows.published'], period: { preset: 'last-week' } }],
    handler: async ({ metrics, ...input }, context) => {
      const figures = [];
      for (const metric of metrics) {
        const result = await context.tools.call('metrics.query', { ...input, metric });
        figures.push(result.ok ? { ok: true as const, data: result.data as z.output<typeof MetricResult> } : result);
      }
      return { figures };
    },
  });

  const list = recordTool({
    name: 'metrics.list',
    title: 'List the Metrics',
    description: 'Every Metric you may read: those each module registers and this Sub-account\'s custom Metrics, with the breakdowns, filters and dates each allows. A custom Metric over a field your Role hides, or over Records your Role may not view, is left out. A Member sees only the Metrics of facts, which count about them alone.',
    input: z.object({ module: z.string().optional() }),
    output: z.object({ metrics: z.array(MetricInfo.extend({ custom: CustomMetric.nullable() })) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    examples: [{}, { module: 'reporting' }],
    handler: async (input, context) => {
      const out = [];
      const member = context.tenant.principal.kind === 'member';
      const places = await placesOf(context, undefined);
      const reader = readerOf(context, deps);
      const rights = new Map<string, Set<string>>();
      reader.mayViewIn = async (module) => {
        let allowed = rights.get(module);
        if (!allowed) {
          allowed = await mayDoIn(context, places, module, 'view');
          rights.set(module, allowed);
        }
        return allowed;
      };
      for (const def of deps.registry.values()) {
        if (input.module !== undefined && def.module !== input.module) continue;
        if (member && def.source.type !== 'facts') continue;
        if (!places.length || !(await viewsMetric(reader, def, places))) continue;
        out.push({ key: def.key, name: def.name, module: def.module, unit: def.unit, exact: def.exact, breakdowns: [...def.breakdowns], filters: [...def.filters], dateBy: [...def.dateBy], riseIsGood: def.riseIsGood, breakdownNames: { ...def.breakdownNames }, noneNames: { ...def.noneNames }, custom: null });
      }
      const { subAccountId, accountId } = context.tenant;
      if (subAccountId !== null && !member) {
        const place = { subAccountId, accountId };
        const db = dbOf(context);
        const ids = await rows<{ id: string }>(db, 'SELECT id FROM report_metrics WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [subAccountId, accountId]);
        for (const { id } of ids) {
          const row = await loadCustom(db, place, id);
          if (!row || (await hidesCustom(db, place, row, context.visibility))) continue;
          const def = customDefinition(row);
          if (!(await viewsMetric(reader, def, [place]))) continue;
          let unit = def.unit;
          if (row.kind === 'sum' && row.field && row.over) {
            const defs = await loadFields(db, place, row.over);
            if (defs.find((d) => d.key === row.field)?.type === 'money') unit = 'money';
          }
          out.push({ key: def.key, name: def.name, module: def.module, unit, exact: def.exact, breakdowns: [...def.breakdowns], filters: [...def.filters], dateBy: [...def.dateBy], riseIsGood: def.riseIsGood, breakdownNames: { ...def.breakdownNames }, noneNames: { ...def.noneNames }, custom: customOut(row) });
        }
      }
      return { metrics: input.module === undefined ? out : out.filter((m) => m.module === input.module) };
    },
  });

  const records = recordTool({
    name: 'metrics.records',
    title: 'List the Records behind a figure',
    description:
      "Lists the Records you may see behind a dashboard widget or a Metric over a period and filter, optionally one row of a breakdown. Site and funnel totals include anonymous visits and other visitors whose Contacts you may not open.",
    input: z.object({
      dashboardId: Id.optional(),
      widgetId: Id.optional(),
      metric: MetricKey.optional(),
      period: jsonParam(Period).optional(),
      filter: jsonParam(Filter).optional(),
      key: jsonParam(z.record(z.string(), z.string().nullable())).optional(),
      timeZone: TimeZone.optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
    }),
    output: z.object({ records: z.array(z.object({ kind: z.string(), id: Id, name: z.string() })), count: z.number().int(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [ZONE_READ],
    examples: [{ metric: 'contacts.new', period: { preset: 'last-week' } }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const reader = readerOf(context, deps);
      let metric: string;
      let period = input.period;
      let filter = input.filter ?? null;
      if (input.dashboardId !== undefined || input.widgetId !== undefined) {
        if (input.dashboardId === undefined || input.widgetId === undefined) throw invalid('widgetId', 'Give both the dashboard and its widget.');
        const { stored } = await accessibleDashboard(context, place, input.dashboardId);
        const widget = (stored.state['widgets'] as StoredWidget[]).find((w) => w.id === input.widgetId);
        if (!widget) throw notFound();
        if (!widget.metric || ['heading', 'text', 'image', 'embed'].includes(widget.type)) throw invalid('widgetId', 'This widget shows no figure, so no Records are behind it.');
        const figure = await figureFor(reader, place, widget, {});
        if (figure.state !== 'ok') throw invalid('widgetId', figure.problem ?? 'This widget shows no figure now.');
        metric = widget.metric;
        period = period ?? widget.period ?? DEFAULT_PERIOD;
        filter = await filterFor(reader, place, widget, undefined);
      } else {
        if (!input.metric) throw invalid('metric', 'Give a dashboard widget, or a Metric and its period.');
        metric = input.metric;
      }
      const { def } = await resolveMetric(reader, place, metric);
      const offset = Number(input.cursor ?? 0) || 0;
      const limit = input.limit ?? 100;
      const found = await recordsBehind(reader, def, { metric, period: period ?? DEFAULT_PERIOD, timeZone: await zoneHere(context, input.timeZone), filter, places: [place] }, input.key ?? null, { offset, limit });
      return { records: found.records, count: found.count, cursor: offset + limit < found.count ? String(offset + limit) : null };
    },
  });

  const CustomValues = {
    name: z.string().trim().min(1).max(200),
    kind: z.enum(['count', 'sum', 'formula']),
    over: z.string().optional(),
    field: z.string().optional(),
    filter: Filter.optional(),
    dateBy: z.string().optional(),
    formula: Formula.optional(),
  };

  const create = recordTool({
    name: 'metrics.custom.create',
    title: 'Define a custom Metric',
    description:
      'A Metric of your own: a count or a sum of a number or money field over a kind of Record, with a filter, by the date it was added; or a formula over two Metrics (ratio, sum, difference, product). Its key is custom:<id>, and its figures are rebuilt for every past day whenever it changes.',
    input: z.object(CustomValues),
    output: CustomMetric,
    tables: [METRIC.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [
      { name: 'VIP Contacts', kind: 'count', over: 'contact', filter: { field: 'tags', op: 'is', value: 'vip' } },
      { name: 'Close rate', kind: 'formula', formula: { op: 'ratio', metrics: ['opportunities.won-revenue', 'contacts.new'] } },
    ],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const values = {
        name: input.name,
        kind: input.kind,
        over: input.kind === 'formula' ? null : (input.over ?? 'contact'),
        field: input.kind === 'sum' ? (input.field ?? null) : null,
        filter: input.kind === 'formula' ? null : (input.filter ?? null),
        dateBy: input.kind === 'formula' ? null : (input.dateBy ?? 'createdAt'),
        formula: input.kind === 'formula' ? (input.formula ?? null) : null,
      };
      if (values.kind === 'formula') await checkFormula(context, deps, place, values.formula, null);
      else await checkOver(context, place, values);
      const id = uuidv7();
      const stored = await insert(dbOf(context), METRIC, place, id, stateOf(values));
      logLine(context, METRIC, id, null, { state: stored.state, version: 1 });
      return customOut({ id, ...values, version: 1, deletedAt: null });
    },
  });

  const updateTool = recordTool({
    name: 'metrics.custom.update',
    title: 'Change a custom Metric',
    description: "Changes a custom Metric's name, summed field, filter, date or formula. Give the version you saw to refuse the save when someone saved a newer one. Its figures are rebuilt for every past day.",
    input: z.object({
      id: Id,
      version: z.number().int().optional(),
      name: z.string().trim().min(1).max(200).optional(),
      field: z.string().optional(),
      filter: Filter.nullable().optional(),
      dateBy: z.string().optional(),
      formula: Formula.optional(),
    }),
    output: CustomMetric,
    tables: [METRIC.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'VIP Contacts' }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const row = await visibleCustom(context, place, input.id);
      const stored = await load(db, METRIC, place.accountId, row.id, { lock: true });
      if (!stored) throw notFound();
      if (input.version !== undefined && input.version !== stored.version) {
        throw invalid('version', `${row.name} was changed since version ${input.version}: it is now version ${stored.version}, named "${row.name}". Read it again and save your change on top.`);
      }
      const next = {
        name: input.name ?? row.name,
        kind: row.kind,
        over: row.over,
        field: row.kind === 'sum' ? (input.field ?? row.field) : null,
        filter: row.kind === 'formula' ? null : input.filter === undefined ? row.filter : input.filter,
        dateBy: row.kind === 'formula' ? null : (input.dateBy ?? row.dateBy),
        formula: row.kind === 'formula' ? (input.formula ?? row.formula) : null,
      };
      if (input.formula !== undefined && row.kind !== 'formula') throw invalid('formula', `${row.name} is a ${row.kind}, not a formula.`);
      if (next.kind === 'formula') await checkFormula(context, deps, place, next.formula, row.id);
      else await checkOver(context, place, next);
      const version = await update(context, db, METRIC, stored, stateOf(next));
      if (version === null) return kept(context, customOut({ id: row.id, ...next, version: stored.version, deletedAt: null }));
      return customOut({ id: row.id, ...next, version, deletedAt: null });
    },
  });

  const remove = recordTool({
    name: 'metrics.custom.delete',
    title: 'Delete a custom Metric',
    description: 'Deletes a custom Metric. Dashboard widgets, report sections and formulas that use it then say the Metric is missing instead of showing a figure, until it is restored.',
    input: z.object({ id: Id }),
    output: CustomMetric,
    tables: [METRIC.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const row = await visibleCustom(context, place, input.id);
      const stored = await load(db, METRIC, place.accountId, row.id, { lock: true });
      if (!stored) throw notFound();
      const deletedAt = (await databaseNow(db)).toISOString();
      const version = await update(context, db, METRIC, stored, { deletedAt });
      return customOut({ ...row, version: version ?? stored.version, deletedAt });
    },
  });

  const attribution = recordTool({
    name: 'attribution.get',
    title: "Read a Contact's sources",
    description:
      "Where a Contact came from: the first and latest touch, and every touch in order, each with its source in words, the way it came (a visit, a form, an appointment, a call, a chat, by hand, the API or an import), the page, referrer, UTM values and the ad click id with its kind (gclid, fbclid, msclkid or ttclid). A Contact's source field is its first touch; each form it submitted (with its page, the ad click its visitor landed with and the campaign its address named: the UTM values as given and utm_source as its source), each visit it made from an address naming a campaign, and each call it made to a number serving a call tracking source is a touch after it, and the submission that made it is its first. Campaigns count only where the visitor may be tracked.",
    input: z.object({ contactId: Id }),
    output: z.object({ contactId: Id, first: Touch.nullable(), latest: Touch.nullable(), touches: z.array(Touch) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const got = await context.tools.call('contacts.get', { id: input.contactId });
      if (!got.ok) {
        if (got.error.code === 'not_found' || got.error.code === 'forbidden') throw notFound();
        throw new ToolError(got.error);
      }
      const contact = got.data as { id: string; source?: string | null; createdAt?: string };
      const ways = ['visit', 'form', 'calendar', 'call', 'chat', 'manual', 'api', 'import'] as const;
      const source = contact.source ?? 'manual';
      const via = (ways as readonly string[]).includes(source) ? (source as (typeof ways)[number]) : 'manual';
      const touch = {
        at: contact.createdAt ?? new Date(deps.now()).toISOString(),
        source,
        via,
        page: null,
        referrer: null,
        utm: { source: null, medium: null, campaign: null, term: null, content: null },
        clickId: null as string | null,
        clickKind: null as ClickKind | null,
        throughId: null,
      };
      const facts = await rows<{ metric: string; at: Date; id: string; dims: Record<string, unknown>; source: string; making: boolean }>(dbOf(context), CONTACT_TOUCHES_SQL, [
        place.subAccountId,
        place.accountId,
        input.contactId,
        new Date(touch.at),
      ]);
      const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
      const utmOf = (d: Record<string, unknown>) => ({ source: text(d['utmSource']), medium: text(d['utmMedium']), campaign: text(d['utmCampaign']), term: text(d['utmTerm']), content: text(d['utmContent']) });
      const touchOf = (f: (typeof facts)[number]) => {
        if (f.metric === 'call') return { ...touch, at: new Date(f.at).toISOString(), source: f.source, via: 'call' as const };
        if (f.metric === 'visit-touch') return { ...touch, at: new Date(f.at).toISOString(), source: f.source, via: 'visit' as const, page: text(f.dims['page']), utm: utmOf(f.dims) };
        const clickKind = text(f.dims['clickKind']);
        return {
          ...touch,
          at: new Date(f.at).toISOString(),
          source: f.source,
          via: 'form' as const,
          page: text(f.dims['page']),
          utm: utmOf(f.dims),
          clickId: text(f.dims['clickId']),
          clickKind: (CLICK_KINDS as readonly string[]).includes(clickKind ?? '') ? (clickKind as ClickKind) : null,
          throughId: text(f.dims['formId']),
        };
      };
      const making = facts.find((f) => f.making);
      const first = making === undefined ? null : { ...touchOf(making), at: touch.at, source: text(making.dims['source']) ?? source };
      const touches = [first ?? touch, ...facts.filter((f) => !f.making).map(touchOf)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      return { contactId: input.contactId, first: touches[0] ?? touch, latest: touches[touches.length - 1] ?? touch, touches };
    },
  });

  void json;
  void customId;
  void resolvePeriod;
  return [query, together, list, records, create, updateTool, remove, attribution];
}
