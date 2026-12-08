// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, listParam, notFound, one, placeOf, recordTool, rows, toCsv, type Place, type RecordUndoTarget, changed } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { refuse } from '../save.ts';
import { siteOf } from '../format.ts';
import { MODULE, requireProject, versionOf } from '../store.ts';
import { validNetwork } from '../visitors/place.ts';
import { widgetChannelOf } from './chat-widgets.ts';
import { ownNetworks } from './tracking.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const WIDGET_STATS = 'live-chat.widgets.stats';
const WIDGET_FIGURES = ['opens', 'chats', 'withDetails', 'replied', 'medianFirstReplySeconds', 'byPerson', 'byAgent', 'ratedUp', 'ratedDown'] as const;
type WidgetFigures = Record<(typeof WIDGET_FIGURES)[number], number>;
const WIDGET_BREAKDOWNS: readonly Breakdown[] = ['day', 'website', 'answeredBy'];

type Answer = { totals: Record<string, number>; rows: { key: Record<string, string | null>; values: Record<string, number> }[]; csv: string | null };

async function widgetFigures(context: ToolContext, place: Place, widgetId: string, range: { from: string; to: string }, asked: readonly Breakdown[], csv: boolean): Promise<Answer> {
  const by = [...new Set(asked)];
  const other = by.find((b) => !WIDGET_BREAKDOWNS.includes(b));
  if (other !== undefined) throw invalid('by', `A chat widget's figures break down by day, website or answeredBy, not by ${other}.`);
  if (by.length > 1) throw invalid('by', "A chat widget's figures break down one way at a time: day, website or answeredBy.");
  const channelAccountId = await widgetChannelOf(dbOf(context), place, widgetId);
  if (channelAccountId === null) throw notFound();
  const [breakdown] = by;
  const read = await context.tools.call(WIDGET_STATS, { channelAccountId, from: range.from, to: range.to, ...(breakdown === 'day' || breakdown === 'website' ? { by: breakdown } : {}) });
  if (!read.ok) throw read.error.code === 'not_found' ? notFound() : new ToolError(read.error);
  const stats = read.data as { totals: WidgetFigures; rows: { key: string | null; values: WidgetFigures }[] };
  const totals: Record<string, number> = { ...stats.totals };
  const out: Answer['rows'] =
    breakdown === undefined
      ? []
      : breakdown === 'answeredBy'
        ? [
            { key: { answeredBy: 'person' }, values: { replied: stats.totals.byPerson } },
            { key: { answeredBy: 'agent' }, values: { replied: stats.totals.byAgent } },
          ]
        : stats.rows.map((r) => ({ key: { [breakdown]: r.key }, values: { ...r.values } }));
  const columns: string[] = breakdown === 'answeredBy' ? ['replied'] : [...WIDGET_FIGURES];
  const table: Answer['rows'] = breakdown === undefined ? [{ key: {}, values: totals }] : out;
  return {
    totals,
    rows: out,
    csv: csv ? toCsv([[...(breakdown === undefined ? [] : [breakdown]), ...columns], ...table.map((r) => [...(breakdown === undefined ? [] : [r.key[breakdown] ?? '']), ...columns.map((c) => r.values[c] ?? 0)])]) : null,
  };
}

export const ANALYTICS_SETTINGS_KIND = 'sites-analytics-settings';

export const BREAKDOWNS = ['source', 'campaign', 'device', 'browser', 'country', 'region', 'city', 'page', 'version', 'day', 'website', 'answeredBy'] as const;
type Breakdown = (typeof BREAKDOWNS)[number];

const COLUMN: Readonly<Record<Exclude<Breakdown, 'answeredBy'>, string>> = {
  source: 'v.source',
  campaign: 'v.campaign',
  device: 'v.device',
  browser: 'v.browser',
  country: 'v.country',
  region: 'v.region',
  city: 'v.city',
  page: 'v.path',
  version: 'v.version',
  day: "to_char(v.at AT TIME ZONE 'UTC', 'YYYY-MM-DD')",
  website: 'v.host',
};

const VALUES = `count(DISTINCT v.visit_id)::int AS visits,
  count(*) FILTER (WHERE v.kind = 'page-view')::int AS views,
  count(DISTINCT coalesce(v.visitor_hash, v.visit_id::text))::int AS unique_visitors,
  count(DISTINCT v.visit_id) FILTER (WHERE EXISTS (
    SELECT 1 FROM sites_submissions s WHERE s.sub_account_id = v.sub_account_id AND s.account_id = v.account_id AND v.visitor_hash IS NOT NULL
      AND s.device_hash = v.visitor_hash AND s.status = 'finished' AND s.deleted_at IS NULL AND s.created_at >= v.at AND s.created_at < $5::timestamptz))::int AS conversions,
  coalesce(round(avg(v.seconds_on_page)), 0)::int AS avg_seconds`;

interface ValueRow {
  visits: number;
  views: number;
  unique_visitors: number;
  conversions: number;
  avg_seconds: number;
}

const valuesOf = (r: ValueRow) => ({ visits: r.visits, views: r.views, uniqueVisitors: r.unique_visitors, conversions: r.conversions, avgSecondsOnPage: r.avg_seconds });

export const analyticsUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [ANALYTICS_SETTINGS_KIND]: {
    async lockVersion(db, place) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_analytics_settings WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [place.subAccountId, place.accountId]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, _id, state) {
      const networks = state === null ? [] : ((state as { ownNetworks?: string[] }).ownNetworks ?? []);
      const saved = await one<{ version: string }>(db, 'UPDATE sites_analytics_settings SET own_networks = $3, version = version + 1, updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 RETURNING version::text AS version', [
        place.subAccountId,
        place.accountId,
        networks,
      ]);
      return { version: Number(saved?.version ?? 0) };
    },
  },
};

export function period(input: { from: string; to: string }): { from: string; to: string } {
  if (Date.parse(input.to) < Date.parse(input.from)) refuse([{ path: 'to', message: 'The date range is not valid: it ends before it starts.' }]);
  return { from: new Date(input.from).toISOString(), to: new Date(input.to).toISOString() };
}

const METRICS_QUERY = 'metrics.query';
const Amount = z.object({ amountMicros: z.number().int(), currency: z.string() });
type Amount = z.infer<typeof Amount>;
interface MetricRow {
  key: Record<string, string | null>;
  value: number | null;
  byCurrency: Amount[];
}
interface Counted {
  pageId: string;
  version: string | null;
  views: number;
  uniqueViews: number;
  optIns: number;
  orders: number;
  quantity: number;
  sales: Amount[];
}
const COUNTS = [
  ['sites.page-views', 'views'],
  ['sites.unique-visitors', 'uniqueViews'],
  ['sites.opt-ins', 'optIns'],
  ['sites.orders', 'orders'],
  ['sites.items-sold', 'quantity'],
] as const;

const Figures = z.object({
  views: z.number().int(),
  uniqueViews: z.number().int(),
  optIns: z.number().int(),
  optInRate: z.number().nullable(),
  orders: z.number().int(),
  salesRate: z.number().nullable(),
  quantity: z.number().int(),
  sales: z.array(Amount),
  averageCart: z.array(Amount),
  earningsPerView: z.array(Amount),
  earningsPerUniqueView: z.array(Amount),
});
const StepFigures = Figures.extend({
  pageId: z.string(),
  name: z.string().nullable(),
  path: z.string().nullable(),
  removed: z.boolean(),
  versions: z.array(Figures.extend({ version: z.string() })),
});

function addMoney(a: readonly Amount[], b: readonly Amount[]): Amount[] {
  const by = new Map<string, number>();
  for (const m of [...a, ...b]) by.set(m.currency, (by.get(m.currency) ?? 0) + m.amountMicros);
  return [...by].map(([currency, amountMicros]) => ({ amountMicros, currency })).sort((x, y) => x.currency.localeCompare(y.currency));
}

function figuresOf(c: Counted): z.infer<typeof Figures> {
  const rate = (n: number) => (c.uniqueViews > 0 ? n / c.uniqueViews : null);
  const each = (n: number) => (n > 0 ? c.sales.map((m) => ({ amountMicros: Math.round(m.amountMicros / n), currency: m.currency })) : []);
  return {
    views: c.views,
    uniqueViews: c.uniqueViews,
    optIns: c.optIns,
    optInRate: rate(c.optIns),
    orders: c.orders,
    salesRate: rate(c.orders),
    quantity: c.quantity,
    sales: c.sales,
    averageCart: each(c.orders),
    earningsPerView: each(c.views),
    earningsPerUniqueView: each(c.uniqueViews),
  };
}

export function analyticsTools(deps: Deps): AnyTool[] {
  const query = recordTool({
    name: 'sites.analytics.query',
    title: 'Read site analytics',
    description:
      "A project's or page's figures for a period: visits, views, uniqueVisitors, conversions (visits that led to a form submission) and avgSecondsOnPage, in totals and broken down by source, campaign, device, browser, country, region, city, page, version, day or website. A chat widget's (widgetId): opens, chats, withDetails (an email or phone left), replied, medianFirstReplySeconds, byPerson and byAgent (who gave the first answer), ratedUp and ratedDown (visitors' thumbs), by day, website or answeredBy; opens are counted with no identifier. Places are only the country, region and city our edge named; no visitor's address is ever kept, shown or exported. format csv also answers the rows as CSV. Views from the Sub-account's own networks and crawlers are not counted.",
    input: z.object({
      projectId: Id.optional(),
      pageId: Id.optional(),
      widgetId: Id.optional(),
      from: BoundedOffsetInstant,
      to: BoundedOffsetInstant,
      by: listParam(z.enum(BREAKDOWNS)).optional(),
      format: z.enum(['json', 'csv']).optional(),
    }),
    output: z.object({
      totals: z.record(z.string(), z.number()),
      rows: z.array(z.object({ key: z.record(z.string(), z.string().nullable()), values: z.record(z.string(), z.number()) })),
      csv: z.string().nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [WIDGET_STATS],
    examples: [{ projectId: EXAMPLE_ID, from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z', by: ['source' as const] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place: Place = placeOf(context.tenant);
      const range = period(input);
      if (input.widgetId !== undefined) return widgetFigures(context, place, input.widgetId, range, input.by ?? [], input.format === 'csv');
      if (input.projectId === undefined) throw invalid('projectId', 'Name the project (projectId) whose figures to read.');
      const project = await requireProject(db, place, input.projectId, nowIso(deps));
      const by = [...new Set(input.by ?? [])].filter((b): b is Exclude<Breakdown, 'answeredBy'> => b !== 'answeredBy');
      const where = `v.sub_account_id = $1 AND v.account_id = $2 AND v.project_id = $3 AND v.at >= $4::timestamptz AND v.at < $5::timestamptz AND ($6::text IS NULL OR v.page_id = $6)`;
      const params = [place.subAccountId, place.accountId, project.id, range.from, range.to, input.pageId ?? null];
      const totals = await one<ValueRow>(db, `SELECT ${VALUES} FROM sites_visits v WHERE ${where}`, params);
      const keys = by.map((b, i) => `${COLUMN[b]} AS k${i}`);
      const grouped =
        by.length === 0
          ? []
          : await rows<ValueRow & Record<string, string | null>>(
              db,
              `SELECT ${keys.join(', ')}, ${VALUES} FROM sites_visits v WHERE ${where} GROUP BY ${by.map((_, i) => i + 1).join(', ')} ORDER BY visits DESC, views DESC, ${by.map((_, i) => `${i + 1}`).join(', ')} LIMIT 1000`,
              params,
            );
      const out = grouped.map((r) => ({ key: Object.fromEntries(by.map((b, i) => [b, r[`k${i}`] ?? null])), values: valuesOf(r) }));
      const csv =
        input.format === 'csv'
          ? toCsv([
              [...by, 'visits', 'views', 'uniqueVisitors', 'conversions', 'avgSecondsOnPage'],
              ...(by.length === 0 ? [{ key: {}, values: valuesOf(totals ?? { visits: 0, views: 0, unique_visitors: 0, conversions: 0, avg_seconds: 0 }) }] : out).map((r) => [
                ...by.map((b) => (r.key as Record<string, string | null>)[b] ?? ''),
                r.values.visits,
                r.values.views,
                r.values.uniqueVisitors,
                r.values.conversions,
                r.values.avgSecondsOnPage,
              ]),
            ])
          : null;
      return { totals: valuesOf(totals ?? { visits: 0, views: 0, unique_visitors: 0, conversions: 0, avg_seconds: 0 }), rows: out, csv };
    },
  });

  const settingsGet = recordTool({
    name: 'sites.analytics.settings.get',
    title: "Read the team's own networks",
    description: "The addresses and CIDR ranges of the Sub-account's own team whose views never count in site analytics, as sites.analytics.settings.update set them.",
    input: z.object({}),
    output: z.object({ ownNetworks: z.array(z.string()) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      return { ownNetworks: await ownNetworks(dbOf(context), placeOf(context.tenant)) };
    },
  });

  const settings = recordTool({
    name: 'sites.analytics.settings.update',
    title: "Set the team's own networks",
    description: "The addresses and CIDR ranges of the Sub-account's own team (an office network): views from them never count in site analytics. Replaces the list.",
    input: z.object({ ownNetworks: z.array(z.string().trim().min(1).max(100)).max(100) }),
    output: z.object({ ownNetworks: z.array(z.string()) }),
    tables: ['sites_analytics_settings'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    examples: [{ ownNetworks: ['203.0.113.0/24'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const problems = input.ownNetworks.flatMap((n, i) => (validNetwork(n) ? [] : [{ path: `ownNetworks.${i}`, message: `${n} is not an address or CIDR range, such as 203.0.113.0/24.` }]));
      if (problems.length > 0) refuse(problems);
      const networks = [...new Set(input.ownNetworks.map((n) => n.trim().toLowerCase()))];
      const before = await one<{ own_networks: string[]; version: string }>(db, 'SELECT own_networks, version::text AS version FROM sites_analytics_settings WHERE sub_account_id = $1 AND account_id = $2 FOR UPDATE', [place.subAccountId, place.accountId]);
      if (sameValue(before?.own_networks ?? [], networks)) return kept(context, { ownNetworks: networks });
      const saved = await one<{ version: string }>(
        db,
        `INSERT INTO sites_analytics_settings (sub_account_id, account_id, own_networks) VALUES ($1, $2, $3)
         ON CONFLICT (sub_account_id, account_id) DO UPDATE SET own_networks = EXCLUDED.own_networks, version = sites_analytics_settings.version + 1, updated_at = now()
         RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, networks],
      );
      changed(context, ANALYTICS_SETTINGS_KIND, place.subAccountId, before ? { value: { ownNetworks: before.own_networks }, version: Number(before.version) } : null, { value: { ownNetworks: networks }, version: Number(saved?.version ?? 1) });
      return { ownNetworks: networks };
    },
  });

  const funnelStats = recordTool({
    name: 'sites.funnels.stats',
    title: "Read a funnel's figures by step",
    description:
      "Use this to read a funnel's figures per step for a period (views, opt-ins, orders, sales). One row per step in the funnel's order, then any step the live funnel still serves that the draft took out, and under a step one row per split test version (a, b) for what its test was served: views and uniqueViews (visitors counted once), optIns (finished form, survey or quiz submissions on the step that name a Contact; an appointment alone is not counted) and optInRate (optIns ÷ uniqueViews), orders (paid orders placed on the step), salesRate (orders ÷ uniqueViews), quantity (items in those orders), and per currency sales (the orders' totals with tax as ordered: a refund later does not lower them), averageCart (sales ÷ orders), earningsPerView and earningsPerUniqueView. A rate with nothing to divide by is null. A step removed from the funnel since (in neither the draft nor the live version) keeps its figures in a row with removed true and no name; an order counts on the step the visitor sent it from, even if the payment came after the step changed. These are Reporting's Metrics (sites.page-views, sites.unique-visitors, sites.opt-ins, sites.orders, sites.items-sold, sites.sales) filtered to the funnel, so every report agrees with them; a view or sale shows here moments after it happens.",
    input: z.object({ projectId: Id, from: BoundedOffsetInstant, to: BoundedOffsetInstant }),
    output: z.object({ steps: z.array(StepFigures) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [METRICS_QUERY],
    examples: [{ projectId: EXAMPLE_ID, from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await requireProject(db, place, input.projectId, nowIso(deps));
      if (project.type !== 'funnel') throw invalid('projectId', `${project.name} is a ${project.type}, not a funnel: read its figures with sites.analytics.query.`);
      const range = period(input);
      const ask = async (metric: string, by: readonly string[]): Promise<MetricRow[]> => {
        const read = await context.tools.call(METRICS_QUERY, { metric, period: range, timeZone: 'UTC', breakdowns: [...by], filter: { all: [{ field: 'funnelId', op: 'is', value: project.id }] } });
        if (!read.ok) throw new ToolError(read.error);
        return (read.data as { rows: MetricRow[] }).rows;
      };
      const cells = new Map<string, Counted>();
      const cell = (pageId: string, version: string | null) => {
        const key = `${pageId} ${version ?? ''}`;
        const found = cells.get(key) ?? { pageId, version, views: 0, uniqueViews: 0, optIns: 0, orders: 0, quantity: 0, sales: [] };
        cells.set(key, found);
        return found;
      };
      const BY = ['pageId', 'version'];
      for (const [metric, field] of COUNTS) {
        for (const row of await ask(metric, BY)) if (row.key['pageId']) cell(row.key['pageId'], row.key['version'] ?? null)[field] = row.value ?? 0;
      }
      for (const row of await ask('sites.sales', BY)) if (row.key['pageId']) cell(row.key['pageId'], row.key['version'] ?? null).sales = row.byCurrency;
      const unique = new Map((await ask('sites.unique-visitors', ['pageId'])).map((row) => [row.key['pageId'], row.value ?? 0]));
      const pages = siteOf(project.files).pages;
      const live = project.live === null ? null : await versionOf(db, place, project.id, project.live.version);
      const served = live === null ? [] : siteOf(live.files).pages.filter((p) => !pages.some((d) => d.id === p.id));
      const named = [...pages, ...served];
      const ids = [...pages.map((p) => p.id), ...served.map((p) => p.id), ...[...new Set([...cells.values()].map((c) => c.pageId))].filter((id) => !named.some((p) => p.id === id)).sort()];
      return {
        steps: ids.map((pageId) => {
          const page = named.find((p) => p.id === pageId);
          const own = [...cells.values()].filter((c) => c.pageId === pageId);
          const total = own.reduce<Counted>((sum, c) => ({ ...sum, views: sum.views + c.views, optIns: sum.optIns + c.optIns, orders: sum.orders + c.orders, quantity: sum.quantity + c.quantity, sales: addMoney(sum.sales, c.sales) }), {
            pageId,
            version: null,
            views: 0,
            uniqueViews: unique.get(pageId) ?? 0,
            optIns: 0,
            orders: 0,
            quantity: 0,
            sales: [],
          });
          return {
            pageId,
            name: page?.name ?? null,
            path: page?.path ?? null,
            removed: page === undefined,
            ...figuresOf(total),
            versions: own
              .filter((c) => c.version !== null)
              .sort((a, b) => String(a.version).localeCompare(String(b.version)))
              .map((c) => ({ version: String(c.version), ...figuresOf(c) })),
          };
        }),
      };
    },
  });

  return [query, settingsGet, settings, funnelStats];
}
