// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { copyAllowedIn, copyTarget } from '@mados/copying';
import { AI_REPLY_ESTIMATE, isDomainName } from '@mados/shared';
import {
  CONFIGURATION,
  EXAMPLE_ID,
  Filter,
  Id,
  json,
  dbOf,
  forbidden,
  invalid,
  jsonParam,
  notFound,
  one,
  recordTool,
  rows,
  kept,
  userInSubAccount,
  derivedId,
  mayDo,
  type Place,
} from '@mados/record-core';
import { atAccountPrice, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { TemplateCardsPage, TemplateListInput, cardMatches, textPreview, type TemplateCard } from '@mados/shared/templates';
import { MODULE, ZONE_READ, isReportingAdmin, me, readerOf, requireSubAccount, roleIdOf, subAccountName, userName, zoneHere, type Deps } from '../common.ts';
import { customId, loadCustom, measuredBreakdowns, resolveMetric } from '../engine.ts';
import { resolvePeriod } from '../period.ts';
import { Compare, Dashboard, Layout, MetricKey, Period, QuickFilters, Share, Template, TimeZone, Widget, WidgetFigure, WidgetInput, type Theme } from '../schemas.ts';
import { DASHBOARD, PREFS, TEMPLATE, insert, load, loadWhere, logLine, sameValue, update, type State, type Stored } from '../store.ts';
import { BUILT_IN_DASHBOARDS, type BuiltInDashboard } from '../dashboard-library.ts';
import { DEFAULT_PERIOD, checkWidget, figureFor, riseOf, toWidget, widgetIn, widgetOut, type StoredWidget } from '../widgets.ts';
import { SUMMARY_SCHEMA, SummaryOut, factDigest, factOf, summaryMessages, summaryOf, type SummaryFact } from '../summary.ts';
import { databaseNow } from '@mados/db';

export type Access = 'owner' | 'edit' | 'view';

const AI_MODULE = 'ai';

export const BRAND_THEME = { accent: '#2f6fed', font: 'Inter' } as const;

const RANK: Record<Access, number> = { view: 1, edit: 2, owner: 3 };

function better(a: Access | null, b: Access | null): Access | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

interface Shared {
  ownerId: string | null;
  shares: Share[];
  wholeSubAccount?: 'view' | 'edit' | null;
}

export async function accessOf(context: ToolContext, place: Place, item: Shared): Promise<Access | null> {
  const user = me(context);
  if (user !== null && item.ownerId === user) return 'owner';
  if (await isReportingAdmin(context, place)) return 'edit';
  let access: Access | null = item.wholeSubAccount ?? null;
  if (user !== null) {
    const roleId = item.shares.some((s) => s.roleId) ? await roleIdOf(dbOf(context), place, user) : null;
    for (const share of item.shares) {
      if ((share.userId && share.userId === user) || (share.roleId && roleId !== null && share.roleId === roleId)) access = better(access, share.access);
    }
  }
  return access;
}

export async function accessibleDashboard(context: ToolContext, place: Place, id: string, options: { lock?: boolean } = {}): Promise<{ stored: Stored; access: Access }> {
  const stored = await load(dbOf(context), DASHBOARD, place.accountId, id, options);
  if (!stored || stored.subAccountId !== place.subAccountId || stored.state['deletedAt'] !== null) throw notFound();
  const access = await accessOf(context, place, stored.state as unknown as Shared);
  if (access === null) throw notFound();
  return { stored, access };
}

function requireEdit(access: Access): void {
  if (access === 'view') throw forbidden('You may only view this dashboard; ask its creator to share it with you to edit.');
}

function themeOf(stored: Stored): Theme {
  const own = stored.state['theme'] as { accent: string; font: string } | null;
  return own ? { accent: own.accent, font: own.font, fromBrand: false } : { ...BRAND_THEME, fromBrand: true };
}

export function dashboardOut(stored: Stored, access: Access) {
  const s = stored.state;
  return {
    id: stored.id,
    name: s['name'] as string,
    version: stored.version,
    ownerId: (s['ownerId'] as string | null) ?? null,
    widgets: (s['widgets'] as StoredWidget[]).map(widgetOut),
    shares: s['shares'] as Share[],
    wholeSubAccount: (s['wholeSubAccount'] as 'view' | 'edit' | null) ?? null,
    access,
    theme: themeOf(stored),
    embeds: s['embeds'] as { passIdentity: boolean; hosts: string[] },
    templateId: (s['templateId'] as string | null) ?? null,
    createdAt: stored.createdAt ?? new Date(0).toISOString(),
    deletedAt: (s['deletedAt'] as string | null) ?? null,
  };
}

function versionCheck(name: string, stored: Stored, seen: number | undefined): void {
  if (seen === undefined || seen === stored.version) return;
  const titles = (stored.state['widgets'] as StoredWidget[]).map((w) => `"${w.title ?? w.type}"`).join(', ');
  throw invalid('version', `${name} was changed since version ${seen}: it is now version ${stored.version}, with the widgets ${titles || '(none)'}. Open it again and save your change on top.`);
}

async function saveDashboard(context: ToolContext, stored: Stored, next: State): Promise<Stored> {
  const version = await update(context, dbOf(context), DASHBOARD, stored, next);
  if (version === null) return kept(context, stored);
  return { ...stored, version, state: { ...stored.state, ...next } };
}

function joinPath(prefix: string, rest: string): string {
  return prefix ? `${prefix}.${rest}` : rest;
}

export function embedHosts(stored: Stored | null): string[] {
  return stored ? (stored.state['embeds'] as { hosts: string[] }).hosts : [];
}

async function checkWidgets(context: ToolContext, deps: Deps, place: Place, widgets: StoredWidget[], before: readonly StoredWidget[], path: string, hosts: readonly string[]): Promise<StoredWidget[]> {
  const reader = readerOf(context, deps);
  const out: StoredWidget[] = [];
  for (const [i, w] of widgets.entries()) {
    const old = before.find((b) => b.id === w.id);
    out.push(old && sameValue(old, w) ? w : await checkWidget(reader, place, w, joinPath(path, String(i)), hosts, old !== undefined && sameValue(old.filter, w.filter)));
  }
  return out;
}

function hostName(text: string, path: string): string {
  const host = text.trim().toLowerCase();
  if (!isDomainName(host)) throw invalid(path, `"${text}" is not a host name, such as reports.example.com.`);
  return host;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function portableFilter(filter: Filter | null): Filter | null {
  if (!filter) return null;
  if ('all' in filter) {
    const kept = filter.all.map(portableFilter).filter((f): f is Filter => f !== null);
    return kept.length === 0 ? null : kept.length === 1 ? (kept[0] ?? null) : { all: kept };
  }
  if ('any' in filter) {
    const kept = filter.any.map(portableFilter).filter((f): f is Filter => f !== null);
    return kept.length === 0 ? null : kept.length === 1 ? (kept[0] ?? null) : { any: kept };
  }
  const values = Array.isArray(filter.value) ? filter.value : [filter.value];
  if (values.some((v) => typeof v === 'string' && UUID.test(v))) return null;
  return filter;
}

export function portableWidgets(widgets: readonly StoredWidget[]): StoredWidget[] {
  return widgets.map((w) => ({ ...w, id: uuidv7(), filter: portableFilter(w.filter), imageFileId: null }));
}

export function portableInput(w: StoredWidget): WidgetInput {
  const filter = portableFilter(w.filter);
  return {
    type: w.type,
    ...(w.title === null ? {} : { title: w.title }),
    ...(w.metric === null ? {} : { metric: w.metric }),
    ...(w.period === null ? {} : { period: w.period }),
    compare: w.compare,
    breakdowns: w.breakdowns,
    ...(filter === null ? {} : { filter }),
    riseIsGood: w.riseIsGood,
    columns: w.columns,
    ...(w.text === null ? {} : { text: w.text }),
    ...(w.embed === null ? {} : { embed: w.embed }),
    layout: w.layout,
  };
}

export async function customMetricsOf(context: ToolContext, place: Place, widgets: readonly StoredWidget[]): Promise<{ key: string; name: string }[]> {
  const out = new Map<string, string>();
  for (const w of widgets) {
    if (!w.metric) continue;
    const id = customId(w.metric);
    if (id === null) continue;
    const row = await loadCustom(dbOf(context), place, id);
    out.set(w.metric, row?.name ?? w.metricName ?? w.metric);
  }
  return [...out.entries()].map(([key, name]) => ({ key, name }));
}

function prefsId(place: Place, userId: string | null): string {
  return derivedId('report-dashboard-prefs', place.accountId, place.subAccountId, userId ?? 'sub-account');
}

async function loadPrefs(context: ToolContext, place: Place, userId: string | null, lock: boolean): Promise<Stored> {
  const db = dbOf(context);
  const id = prefsId(place, userId);
  if (lock) {
    await db.query('INSERT INTO report_dashboard_prefs (sub_account_id, account_id, id, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [place.subAccountId, place.accountId, id, userId]);
  }
  return (await load(db, PREFS, place.accountId, id, { lock })) ?? { id, subAccountId: place.subAccountId, accountId: place.accountId, version: 0, createdAt: null, state: { userId, dashboardId: null, pinned: [] } };
}

async function openable(context: ToolContext, place: Place): Promise<{ id: string; name: string; access: 'owner' | 'edit' | 'view'; pinned: boolean; isDefault: boolean }[]> {
  const db = dbOf(context);
  const ids = await rows<{ id: string }>(db, 'SELECT id FROM report_dashboards WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [
    place.subAccountId,
    place.accountId,
  ]);
  const user = me(context);
  const pinned = user === null ? [] : ((await loadPrefs(context, place, user, false)).state['pinned'] as string[]);
  const first = await defaultFor(context, place);
  const out = [];
  for (const { id } of ids) {
    const stored = await load(db, DASHBOARD, place.accountId, id);
    if (!stored) continue;
    const access = await accessOf(context, place, stored.state as unknown as Shared);
    if (access === null) continue;
    out.push({ id, name: String(stored.state['name']), access, pinned: pinned.includes(id), isDefault: id === first });
  }
  const rank = (id: string) => {
    const at = pinned.indexOf(id);
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  return out.sort((a, b) => rank(a.id) - rank(b.id));
}

async function defaultFor(context: ToolContext, place: Place): Promise<string | null> {
  const user = me(context);
  for (const who of user === null ? [null] : [user, null]) {
    const id = (await loadPrefs(context, place, who, false)).state['dashboardId'] as string | null;
    if (!id) continue;
    try {
      await accessibleDashboard(context, place, id);
      return id;
    } catch (error) {
      if (error instanceof ToolError && error.body.code === 'not_found') continue;
      throw error;
    }
  }
  return null;
}

export function dashboardTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'dashboards.create',
    title: 'Create a dashboard',
    description: 'A dashboard of widgets over Metrics: numbers, charts, tables, headings, text, images, embedded https pages, and live lists (upcoming-bookings from calendars.bookings.list, unread-conversations from conversations.list, my-tasks from tasks.list, each showing the viewer their own rows). It is private to you until you share it.',
    input: z.object({ name: z.string().trim().min(1).max(200), widgets: z.array(WidgetInput).max(60).optional() }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    copy: CONFIGURATION,
    examples: [
      { name: 'Leads', widgets: [{ type: 'number', title: 'New Contacts', metric: 'contacts.new', period: { preset: 'this-month' } }] },
      { name: 'Sales' },
    ],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const reader = readerOf(context, deps);
      const widgets: StoredWidget[] = [];
      for (const w of input.widgets ?? []) widgets.push(toWidget({ ...w, id: undefined }, undefined, widgets, riseOf(reader, w.metric), `widgets.${widgets.length}`));
      const checked = await checkWidgets(context, deps, place, widgets, [], 'widgets', []);
      const id = uuidv7();
      const state = { name: input.name, ownerId: me(context), widgets: checked, shares: [], wholeSubAccount: null, theme: null, embeds: { passIdentity: false, hosts: [] }, templateId: null };
      const stored = await insert(dbOf(context), DASHBOARD, place, id, state);
      logLine(context, DASHBOARD, id, null, { state: stored.state, version: 1 });
      return dashboardOut(stored, 'owner');
    },
  });

  const updateTool = recordTool({
    name: 'dashboards.update',
    title: 'Change a dashboard',
    description: "Renames a dashboard or replaces its widgets, in order; a widget given with its id keeps it. Give the version you saw: a newer one refuses the save and shows what changed.",
    input: z.object({ id: Id, version: z.number().int().optional(), name: z.string().trim().min(1).max(200).optional(), widgets: z.array(WidgetInput).max(60).optional() }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Sales' }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, access } = await accessibleDashboard(context, place, input.id, { lock: true });
      requireEdit(access);
      versionCheck(String(stored.state['name']), stored, input.version);
      const next: State = {};
      if (input.name !== undefined) next['name'] = input.name;
      if (input.widgets !== undefined) {
        const before = stored.state['widgets'] as StoredWidget[];
        const reader = readerOf(context, deps);
        const widgets: StoredWidget[] = [];
        for (const [i, w] of input.widgets.entries()) {
          const old = w.id === undefined ? undefined : before.find((b) => b.id === w.id);
          if (w.id !== undefined && !old) throw invalid(`widgets.${i}.id`, 'That widget is not on this dashboard.');
          if (w.id !== undefined && widgets.some((x) => x.id === w.id)) throw invalid(`widgets.${i}.id`, 'That widget is named twice.');
          widgets.push(toWidget(w, old, widgets, riseOf(reader, w.metric ?? old?.metric), `widgets.${i}`));
        }
        next['widgets'] = await checkWidgets(context, deps, place, widgets, before, 'widgets', embedHosts(stored));
      }
      return dashboardOut(await saveDashboard(context, stored, next), access);
    },
  });

  const remove = recordTool({
    name: 'dashboards.delete',
    title: 'Delete a dashboard',
    description: 'Moves a dashboard to the trash. Only its creator or an Admin may.',
    input: z.object({ id: Id }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, access } = await accessibleDashboard(context, place, input.id, { lock: true });
      if (access !== 'owner' && !(await isReportingAdmin(context, place))) throw forbidden('Only the creator of a dashboard and Admins may delete it.');
      return dashboardOut(await saveDashboard(context, stored, { deletedAt: (await databaseNow(dbOf(context))).toISOString() }), access);
    },
  });

  const viewZone = async (context: ToolContext, place: Place, input: { period?: z.infer<typeof Period> | undefined; timeZone?: string | undefined; quick?: z.infer<typeof QuickFilters> | undefined }) => {
    const timeZone = await zoneHere(context, input.timeZone);
    if (input.period) resolvePeriod(input.period, timeZone ?? 'UTC', deps.now(), 'period');
    if (input.quick?.ownerId && !(await userInSubAccount(dbOf(context), place, input.quick.ownerId)).ok) throw invalid('quick.ownerId', 'That is not a User of this Sub-account.');
    return timeZone;
  };

  const get = recordTool({
    name: 'dashboards.get',
    title: 'Open a dashboard',
    description:
      "Opens a dashboard with every widget's figure as you may see it, for the dashboard's period or one you give, in the Sub-account's time zone or yours, with quick filters (owner, source, Calendar) on the widgets whose Metric allows them, and the widgets that compare compared with the period before or the same period a year earlier. With no id, opens your default, else the Sub-account's, else the first you may open; with none to open (a new business has none yet), answers dashboard null and no figures.",
    input: z.object({ id: Id.optional(), period: jsonParam(Period).optional(), compareTo: Compare.optional().describe('What each widget that compares is compared with: the period before it (the default) or the same period a year earlier.'), timeZone: TimeZone.optional(), quick: jsonParam(QuickFilters).optional() }),
    output: z.object({ dashboard: Dashboard.nullable(), figures: z.array(WidgetFigure) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [ZONE_READ],
    examples: [{ id: EXAMPLE_ID }, {}],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const timeZone = await viewZone(context, place, input);
      const id = input.id ?? (await defaultFor(context, place)) ?? (await openable(context, place))[0]?.id;
      if (!id) return { dashboard: null, figures: [] };
      const { stored, access } = await accessibleDashboard(context, place, id);
      const reader = readerOf(context, deps);
      const user = me(context);
      const embeds = stored.state['embeds'] as { passIdentity: boolean };
      const identity =
        embeds.passIdentity && user !== null
          ? { userId: user, userName: await userName(db, place.accountId, user), subAccountId: place.subAccountId, subAccountName: await subAccountName(db, place) }
          : null;
      const figures = [];
      for (const w of stored.state['widgets'] as StoredWidget[]) {
        figures.push(await figureFor(reader, place, w, { period: input.period, compareTo: input.compareTo, timeZone, quick: input.quick, identity, identityHosts: embedHosts(stored) }));
      }
      return { dashboard: dashboardOut(stored, access), figures };
    },
  });

  const preview = recordTool({
    name: 'dashboards.preview',
    title: 'Preview a dashboard',
    description:
      "Draws widgets as a dashboard shows them, every figure as you may see it, and saves nothing: a template before anyone makes it, or widgets before you add them. Takes dashboards.create's widgets and dashboards.get's period, comparison, time zone and quick filters.",
    input: z.object({
      widgets: z.preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(jsonParam(WidgetInput)).min(1).max(60)),
      period: jsonParam(Period).optional(),
      compareTo: Compare.optional().describe('What each widget that compares is compared with: the period before it (the default) or the same period a year earlier.'),
      timeZone: TimeZone.optional(),
      quick: jsonParam(QuickFilters).optional(),
    }),
    output: z.object({ widgets: z.array(Widget), figures: z.array(WidgetFigure) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [ZONE_READ],
    examples: [{ widgets: [{ type: 'number', title: 'New Contacts', metric: 'contacts.new' }], period: { preset: 'this-month' } }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const timeZone = await viewZone(context, place, input);
      const reader = readerOf(context, deps);
      const widgets: StoredWidget[] = [];
      for (const [i, w] of input.widgets.entries()) widgets.push({ ...toWidget({ ...w, id: undefined }, undefined, widgets, riseOf(reader, w.metric), `widgets.${i}`), id: derivedId('dashboard-preview', place.subAccountId, String(i)) });
      const checked = await checkWidgets(context, deps, place, widgets, [], 'widgets', []);
      const figures = [];
      for (const w of checked) figures.push(await figureFor(reader, place, w, { period: input.period, compareTo: input.compareTo, timeZone, quick: input.quick, identity: null, identityHosts: [] }));
      return { widgets: checked.map(widgetOut), figures };
    },
  });

  const summaryFacts = async (context: ToolContext, place: Place, input: { id: string; period?: Period | undefined; compareTo?: Compare | undefined; timeZone?: string | undefined; quick?: QuickFilters | undefined }) => {
    const timeZone = await viewZone(context, place, input);
    const { stored } = await accessibleDashboard(context, place, input.id);
    const reader = readerOf(context, deps);
    const facts: { widgetId: string; fact: SummaryFact }[] = [];
    let leftOut = 0;
    for (const w of stored.state['widgets'] as StoredWidget[]) {
      let figure: WidgetFigure | null;
      try {
        figure = await figureFor(reader, place, { ...w, compare: true }, { period: input.period, compareTo: input.compareTo, timeZone, quick: input.quick, identity: null, identityHosts: [] });
      } catch (error) {
        if (!(error instanceof ToolError && error.body.code === 'forbidden')) throw error;
        figure = null;
      }
      if (figure?.state === 'static') continue;
      if (figure === null || figure.state !== 'ok' || figure.result === null || w.metric === null) {
        leftOut++;
        continue;
      }
      const { def } = await resolveMetric(reader, place, w.metric);
      facts.push({ widgetId: w.id, fact: factOf(w, def, figure.result, figure.good, await measuredBreakdowns(reader, place, def, w.breakdowns)) });
    }
    if (facts.length === 0) {
      throw invalid('id', 'This dashboard shows no figure you can see for this period, so there is nothing to sum up. Nothing was charged.');
    }
    return { stored, facts, leftOut };
  };

  const summarize = recordTool({
    name: 'dashboards.summarize',
    title: 'Summarise a dashboard with AI',
    description:
      "A short summary in plain words of what a dashboard's widgets show you for its period, or one you give (with dashboards.get's comparison, time zone and quick filters): what went up and what went down against the period before (or the same period a year earlier), what stands out, and one or two next steps the figures suggest. Only the figures you may see are read, each compared with its earlier period; a widget whose Metric your Role may not read, or that cannot be drawn, is left out and never sent, as are headings, text, pictures, embedded pages and live lists. It needs your own right to use AI (create in AI) beside view in Reporting. Each ask runs the model again, charged to the Wallet as AI, and is refused when drafting is switched off or the Wallet cannot cover it. A dashboard with no figure you can see is refused before anything is charged. The answer is kept only to answer the same ask again (its operation id), and only while you can still read every figure it was written from as it was: after the dashboard's share, your Role or its figures changed, that replay is refused with nothing charged, and you ask again with a new operation id.",
    input: z.object({ id: Id, period: Period.optional(), compareTo: Compare.optional().describe('What each figure is compared with: the period before it (the default) or the same period a year earlier.'), timeZone: TimeZone.optional(), quick: QuickFilters.optional() }),
    output: SummaryOut,
    tables: ['ai_calls', 'ai_cache'],
    actionClass: 'irreversible',
    undo: { none: 'A summary changes nothing, and what the model call cost stays charged.' },
    spends: { estimate: atAccountPrice([['ai', 1]], AI_REPLY_ESTIMATE) },
    permission: { module: MODULE, action: 'view' },
    includes: [ZONE_READ, 'ai.gateway.call'],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A summary is written for the one who asks, and kept only to answer that ask again.' },
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, period: { preset: 'last-month' }, compareTo: 'previous-year' }],
    answerReplay: async (saved, context) => {
      const place = requireSubAccount(context);
      const { view } = saved.drawn;
      const { facts } = await summaryFacts(context, place, {
        id: saved.dashboardId,
        ...(view.period === null ? {} : { period: view.period }),
        ...(view.compareTo === null ? {} : { compareTo: view.compareTo }),
        ...(view.timeZone === null ? {} : { timeZone: view.timeZone }),
        ...(view.quick === null ? {} : { quick: view.quick }),
      });
      const now = new Set(facts.map(({ widgetId, fact }) => factDigest(widgetId, fact)));
      if (!saved.drawn.figures.every((digest) => now.has(digest))) {
        throw forbidden(
          'This summary was written from figures you can no longer read as they were (the dashboard, your Role or its figures changed), so it is not given again. Nothing was charged. Ask again with a new operation id for a summary of what you can see now.',
        );
      }
      return saved;
    },
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, facts, leftOut } = await summaryFacts(context, place, input);
      if (!(await mayDo(context, place, AI_MODULE, 'create'))) {
        throw forbidden('Your Role does not let you use AI, so you cannot have a dashboard summed up. Nothing was charged.');
      }
      const answer = await context.tools.call('ai.gateway.call', {
        feature: 'drafting',
        messages: summaryMessages(String(stored.state['name']), facts.map(({ fact }) => fact)),
        responseSchema: SUMMARY_SCHEMA,
        timeoutMs: 90_000,
      });
      if (!answer.ok) throw new ToolError(answer.error);
      const reply = (answer.data as { reply?: { kind?: unknown; text?: unknown } }).reply;
      const written = reply?.kind === 'text' && typeof reply.text === 'string' ? summaryOf(reply.text) : null;
      if (written === null) throw new ToolError({ code: 'internal', message: 'AI could not write a summary just now. Nothing was saved; please try again in a moment.' });
      return {
        dashboardId: stored.id,
        ...written,
        figures: { summed: facts.length, leftOut },
        drawn: {
          view: { period: input.period ?? null, compareTo: input.compareTo ?? null, timeZone: input.timeZone ?? null, quick: input.quick ?? null },
          figures: facts.map(({ widgetId, fact }) => factDigest(widgetId, fact)),
        },
      };
    },
  });

  const exportTool = recordTool({
    name: 'dashboards.export',
    title: 'Export a dashboard',
    description:
      "A dashboard's definition as another Sub-account can take it (dashboards.create's input): its name and widgets with their layout and plain-value filters, never a figure or an id of this Sub-account (a Record, User, Calendar, number or file). Shared items and Snapshots copy dashboards through it.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, name: z.string(), widgets: z.array(WidgetInput) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored } = await accessibleDashboard(context, place, input.id);
      return { id: stored.id, name: String(stored.state['name']), widgets: (stored.state['widgets'] as StoredWidget[]).map(portableInput) };
    },
  });

  const list = recordTool({
    name: 'dashboards.list',
    title: 'List dashboards',
    description: 'The dashboards you may open: your own, those shared with you or your Role, and those shared with the whole Sub-account. Your pins come first, in your order.',
    input: z.object({}),
    output: z.object({ dashboards: z.array(z.object({ id: Id, name: z.string(), access: z.enum(['owner', 'edit', 'view']), pinned: z.boolean(), isDefault: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => ({ dashboards: await openable(context, requireSubAccount(context)) }),
  });

  const widgetAdd = recordTool({
    name: 'dashboards.widgets.add',
    title: 'Add a widget',
    description: 'Adds a widget to a dashboard: a figure, chart or table over a Metric, a heading, text, an image, an embedded https page, or a live list (upcoming-bookings, unread-conversations or my-tasks: read their rows with calendars.bookings.list, conversations.list or tasks.list). Placed after the last widget unless you give its place.',
    input: z.object({ dashboardId: Id, version: z.number().int().optional(), widget: WidgetInput }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: CONFIGURATION,
    examples: [
      { dashboardId: EXAMPLE_ID, widget: { type: 'number', title: 'New Contacts', metric: 'contacts.new' } },
      { dashboardId: EXAMPLE_ID, widget: { type: 'heading', title: 'This month' } },
    ],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, access } = await accessibleDashboard(context, place, input.dashboardId, { lock: true });
      requireEdit(access);
      versionCheck(String(stored.state['name']), stored, input.version);
      const before = stored.state['widgets'] as StoredWidget[];
      if (before.length >= 60) throw invalid('widget', 'A dashboard holds at most 60 widgets.');
      const reader = readerOf(context, deps);
      const widget = await checkWidget(reader, place, toWidget({ ...input.widget, id: undefined }, undefined, before, riseOf(reader, input.widget.metric)), 'widget', embedHosts(stored));
      return dashboardOut(await saveDashboard(context, stored, { widgets: [...before, widget] }), access);
    },
  });

  const widgetUpdate = recordTool({
    name: 'dashboards.widgets.update',
    title: 'Change a widget',
    description: "Changes one widget: its title, Metric, period, comparison, breakdowns, filter, whether a rise is good, a table's columns, its place on the grid, or its place in the order (moveTo).",
    input: z.object({
      dashboardId: Id,
      widgetId: Id,
      version: z.number().int().optional(),
      title: z.string().max(200).optional(),
      metric: MetricKey.optional(),
      period: Period.nullable().optional(),
      compare: z.boolean().optional(),
      breakdowns: z.array(z.string()).max(3).optional(),
      filter: Filter.nullable().optional(),
      riseIsGood: z.boolean().optional(),
      columns: z.array(z.string()).max(50).optional(),
      layout: Layout.optional(),
      moveTo: z.number().int().min(0).optional(),
    }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ dashboardId: EXAMPLE_ID, widgetId: EXAMPLE_ID, title: 'Leads' }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, access } = await accessibleDashboard(context, place, input.dashboardId, { lock: true });
      requireEdit(access);
      versionCheck(String(stored.state['name']), stored, input.version);
      const widgets = [...(stored.state['widgets'] as StoredWidget[])];
      const old = widgetIn(widgets, input.widgetId);
      const next: StoredWidget = {
        ...old,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.metric === undefined ? {} : { metric: input.metric }),
        ...(input.period === undefined ? {} : { period: input.period }),
        ...(input.compare === undefined ? {} : { compare: input.compare }),
        ...(input.breakdowns === undefined ? {} : { breakdowns: input.breakdowns }),
        ...(input.filter === undefined ? {} : { filter: input.filter }),
        ...(input.riseIsGood === undefined ? {} : { riseIsGood: input.riseIsGood }),
        ...(input.columns === undefined ? {} : { columns: input.columns }),
        ...(input.layout === undefined ? {} : { layout: input.layout }),
      };
      const checked = sameValue(next, old) ? next : await checkWidget(readerOf(context, deps), place, next, '', embedHosts(stored), sameValue(next.filter, old.filter));
      const at = widgets.findIndex((w) => w.id === old.id);
      widgets.splice(at, 1);
      widgets.splice(Math.min(input.moveTo ?? at, widgets.length), 0, checked);
      return dashboardOut(await saveDashboard(context, stored, { widgets }), access);
    },
  });

  const share = recordTool({
    name: 'dashboards.share',
    title: 'Share a dashboard',
    description: 'Replaces who a dashboard is shared with (Users and Roles, each to view or edit), or shares it with the whole Sub-account. Only its creator and Admins change sharing.',
    input: z.object({ id: Id, shares: z.array(Share).max(200).optional(), wholeSubAccount: z.enum(['view', 'edit']).nullable().optional() }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, wholeSubAccount: 'view' }, { id: EXAMPLE_ID, shares: [{ userId: EXAMPLE_ID, access: 'view' }] }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const { stored, access } = await accessibleDashboard(context, place, input.id, { lock: true });
      if (access !== 'owner' && !(await isReportingAdmin(context, place))) throw forbidden('Only the creator of a dashboard and Admins change its sharing.');
      const next: State = {};
      if (input.shares !== undefined) next['shares'] = await checkShares(db, place, input.shares);
      if (input.wholeSubAccount !== undefined) next['wholeSubAccount'] = input.wholeSubAccount;
      return dashboardOut(await saveDashboard(context, stored, next), access);
    },
  });

  const defaultSet = recordTool({
    name: 'dashboards.default.set',
    title: 'Set the default dashboard',
    description:
      "Your own default dashboard and pins (scope 'me'), which change nothing anyone else sees; or, for Admins, the Sub-account's default for Users with none of their own (scope 'sub-account'), which must be shared with the whole Sub-account. A null id clears the default.",
    input: z.object({ id: Id.nullable(), scope: z.enum(['me', 'sub-account']).default('me'), pinned: z.array(Id).max(100).optional() }),
    output: z.object({ scope: z.enum(['me', 'sub-account']), dashboardId: Id.nullable(), pinned: z.array(Id) }),
    tables: [PREFS.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    copy: CONFIGURATION,
    examples: [{ id: null }, { id: EXAMPLE_ID, scope: 'me', pinned: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      let who: string | null = null;
      if (input.scope === 'sub-account') {
        if (!(await isReportingAdmin(context, place))) throw forbidden("Only Admins set the Sub-account's default dashboard.");
        if (input.pinned !== undefined) throw invalid('pinned', 'Pins are your own: set them with scope "me".');
        if (input.id !== null) {
          const { stored } = await accessibleDashboard(context, place, input.id);
          if (stored.state['wholeSubAccount'] === null) throw invalid('id', 'Share this dashboard with the whole Sub-account before making it its default: dashboards.share with wholeSubAccount "view".');
        }
      } else {
        who = me(context);
        if (who === null) throw forbidden('Only a User, or an agent acting for one, keeps a default dashboard.');
        if (input.id !== null) await accessibleDashboard(context, place, input.id);
        for (const id of input.pinned ?? []) await accessibleDashboard(context, place, id);
      }
      const prefs = await loadPrefs(context, place, who, false);
      const next = { dashboardId: input.id, pinned: input.pinned ?? (prefs.state['pinned'] as string[]) };
      const out = { scope: input.scope, dashboardId: next.dashboardId, pinned: next.pinned };
      if (sameValue(next, { dashboardId: prefs.state['dashboardId'], pinned: prefs.state['pinned'] })) return kept(context, out);
      const locked = await loadPrefs(context, place, who, true);
      await update(context, dbOf(context), PREFS, locked, next);
      return out;
    },
  });

  const theme = recordTool({
    name: 'dashboards.theme.update',
    title: "Change a dashboard's theme",
    description: "Sets one dashboard's accent colour or font; other dashboards keep their Brand's theme. reset puts it back to the Brand's.",
    input: z.object({ id: Id, accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), font: z.string().max(100).optional(), reset: z.boolean().optional() }),
    output: Dashboard,
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, accent: '#0b7a75' }, { id: EXAMPLE_ID, reset: true }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored, access } = await accessibleDashboard(context, place, input.id, { lock: true });
      const current = themeOf(stored);
      const next = input.reset ? null : { accent: (input.accent ?? current.accent).toLowerCase(), font: input.font ?? current.font };
      return dashboardOut(await saveDashboard(context, stored, { theme: next }), access);
    },
  });

  const embeds = recordTool({
    name: 'dashboards.embeds.settings.update',
    title: 'Set what embedded pages receive',
    description: "Whether a dashboard's embedded pages receive the viewer's and the Sub-account's ids and names, and which outside hosts it may embed.",
    input: z.object({ id: Id, passIdentity: z.boolean().optional(), hosts: z.array(z.string().max(253)).max(50).optional() }),
    output: z.object({ id: Id, passIdentity: z.boolean(), hosts: z.array(z.string()) }),
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'manage-settings' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, passIdentity: true }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored } = await accessibleDashboard(context, place, input.id, { lock: true });
      const current = stored.state['embeds'] as { passIdentity: boolean; hosts: string[] };
      const hosts = input.hosts === undefined ? current.hosts : [...new Set(input.hosts.map((h, i) => hostName(h, `hosts.${i}`)))];
      const next = { passIdentity: input.passIdentity ?? current.passIdentity, hosts };
      await saveDashboard(context, stored, { embeds: next });
      return { id: stored.id, ...next };
    },
  });

  const copy = recordTool({
    name: 'dashboards.copy',
    title: 'Copy a dashboard to Sub-accounts',
    description:
      "Copies a dashboard: its widgets, layout and plain-value filters, never a figure, Record, User, Calendar or number of its own Sub-account. In its own Sub-account, or, at Account scope (without a Sub-account), into each chosen Sub-account you reach (toClientIds), finding the dashboard in any of them. missingMetrics names the custom Metrics a receiver lacks; those widgets say so instead of showing a figure. The copies are one change, each line in its own Sub-account, so one undo takes them all back.",
    input: z.object({ id: Id, toClientIds: z.array(Id).min(1).max(100) }),
    output: z.object({ copies: z.array(z.object({ clientId: Id, dashboardId: Id, missingMetrics: z.array(z.string()) })) }),
    tables: [DASHBOARD.table],
    actionClass: 'reversible',
    scope: 'either',
    permission: { module: MODULE, action: 'create' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, toClientIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { accountId, subAccountId: here } = context.tenant;
      const found = await load(db, DASHBOARD, accountId, input.id);
      if (!found || found.subAccountId === null || (here !== null && found.subAccountId !== here)) throw notFound();
      const from: Place = { accountId, subAccountId: found.subAccountId };
      if (here === null) await copyAllowedIn(context, 'dashboards.export', from.subAccountId);
      const { stored } = await accessibleDashboard(context, from, input.id);
      const targets: string[] = [];
      for (const [i, clientId] of input.toClientIds.entries()) {
        const target = await copyTarget(context, { to: clientId, from: from.subAccountId, path: `toClientIds.${i}` });
        if (!targets.includes(target)) targets.push(target);
      }
      for (const target of targets) if (target !== here) await copyAllowedIn(context, 'dashboards.copy', target);
      const user = me(context);
      const custom = await customMetricsOf(context, from, stored.state['widgets'] as StoredWidget[]);
      const widgets = portableWidgets(stored.state['widgets'] as StoredWidget[]).map((w) => {
        const named = custom.find((c) => c.key === w.metric);
        return named ? { ...w, metricName: named.name } : w;
      });
      const copies = [];
      for (const clientId of targets) {
        const there = { subAccountId: clientId, accountId };
        const id = uuidv7();
        const state = {
          name: String(stored.state['name']),
          ownerId: user,
          widgets,
          shares: [],
          wholeSubAccount: null,
          theme: stored.state['theme'],
          embeds: { passIdentity: false, hosts: [] },
          templateId: stored.state['templateId'] ?? null,
        };
        const missing: string[] = [];
        for (const c of custom) {
          const cid = customId(c.key);
          const row = cid ? await loadCustom(db, there, cid) : null;
          if (!row || row.deletedAt !== null) missing.push(c.name);
        }
        const made = await insert(db, DASHBOARD, there, id, state);
        logLine(context, DASHBOARD, id, null, { state: made.state, version: 1 }, clientId === here ? undefined : clientId);
        copies.push({ clientId, dashboardId: id, missingMetrics: missing });
      }
      context.activity.event({ type: 'reporting.dashboard.copied', schemaVersion: 1, data: json({ dashboardId: stored.id, copies }) });
      return { copies };
    },
  });

  const template = recordTool({
    name: 'dashboard-templates.create',
    title: 'Save a dashboard as a template',
    description:
      "Saves a dashboard's widgets and layout as a template of the Account, so every Sub-account can build dashboards and reports from it. Filters keep plain values only, and the custom Metrics its widgets use are named so a receiver can tell what it lacks.",
    input: z.object({ dashboardId: Id, name: z.string().trim().min(1).max(200) }),
    output: Template,
    tables: [TEMPLATE.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    copy: CONFIGURATION,
    examples: [{ dashboardId: EXAMPLE_ID, name: 'Monthly overview' }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const { stored } = await accessibleDashboard(context, place, input.dashboardId);
      const custom = await customMetricsOf(context, place, stored.state['widgets'] as StoredWidget[]);
      const widgets = portableWidgets(stored.state['widgets'] as StoredWidget[]).map((w) => {
        const named = custom.find((c) => c.key === w.metric);
        return named ? { ...w, metricName: named.name } : w;
      });
      const id = uuidv7();
      const made = await insert(dbOf(context), TEMPLATE, { accountId: place.accountId, subAccountId: null }, id, { name: input.name, widgets, customMetrics: custom, createdBy: me(context) });
      logLine(context, TEMPLATE, id, null, { state: made.state, version: 1 });
      return templateOut(made);
    },
  });

  const templateList = recordTool({
    name: 'dashboard-templates.list',
    title: 'List dashboard templates',
    description:
      "Use this to find a dashboard to start from: the Account's saved dashboard templates (templates) and our ready-made ones (builtIns, each with the widgets dashboards.create takes), both also as template cards (cards: source saved or built-in). Every Sub-account of the Account reads the same list.",
    scope: 'either',
    input: TemplateListInput,
    output: z.object({ templates: z.array(Template), builtIns: z.array(BuiltInOut) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: CONFIGURATION,
    examples: [{}, { source: 'built-in' }],
    handler: async (input, context) => {
      const accountId = context.tenant.accountId;
      const saved = (await loadWhere(dbOf(context), TEMPLATE, accountId, 'deleted_at IS NULL', [], 'lower(name), id')).filter((stored) => cardMatches(savedCard(stored), input));
      const builtIns = BUILT_IN_DASHBOARDS.filter((d) => cardMatches(builtInCard(d), input));
      return {
        templates: saved.map(templateOut),
        builtIns: builtIns.map((d) => ({ id: d.id, name: d.name, description: d.description, widgets: structuredClone([...d.widgets]) })),
        cards: [...saved.map(savedCard), ...builtIns.map(builtInCard)],
        nextCursor: null,
      };
    },
  });

  return [create, updateTool, remove, get, preview, summarize, exportTool, list, widgetAdd, widgetUpdate, share, defaultSet, theme, embeds, copy, template, templateList];
}

const BuiltInOut = z.object({ id: z.string(), name: z.string(), description: z.string(), widgets: z.array(WidgetInput) });

function savedCard(stored: Stored): TemplateCard {
  const widgets = (stored.state['widgets'] as StoredWidget[] | null) ?? [];
  return { id: stored.id, type: 'dashboard', name: String(stored.state['name']), description: `${widgets.length} widget${widgets.length === 1 ? '' : 's'}.`, category: null, tags: [], source: 'saved', updatedAt: stored.createdAt, preview: { kind: 'none' } };
}

function builtInCard(d: BuiltInDashboard): TemplateCard {
  return { id: d.id, type: 'dashboard', name: d.name, description: d.description, category: null, tags: [], source: 'built-in', updatedAt: null, preview: textPreview(d.widgets.flatMap((w) => (w.title === undefined ? [] : [w.title])).join(', ')) };
}

export function templateOut(stored: Stored) {
  return {
    id: stored.id,
    name: String(stored.state['name']),
    accountId: stored.accountId,
    widgets: (stored.state['widgets'] as StoredWidget[]).map(widgetOut),
    customMetrics: stored.state['customMetrics'] as { key: string; name: string }[],
  };
}

export async function checkShares(db: ReturnType<typeof dbOf>, place: Place, shares: readonly Share[]): Promise<Share[]> {
  const out: Share[] = [];
  for (const [i, s] of shares.entries()) {
    if ((s.userId === undefined) === (s.roleId === undefined)) throw invalid(`shares.${i}`, 'Each share names one User or one Role.');
    if (s.userId !== undefined && !(await userInSubAccount(db, place, s.userId)).ok) throw invalid(`shares.${i}.userId`, 'That is an unknown User here: they do not work in this Sub-account.');
    if (s.roleId !== undefined && !(await one(db, 'SELECT 1 FROM roles WHERE account_id = $1 AND id = $2 AND deleted_at IS NULL', [place.accountId, s.roleId]))) {
      throw invalid(`shares.${i}.roleId`, 'There is no such Role.');
    }
    out.push({ ...(s.userId ? { userId: s.userId } : {}), ...(s.roleId ? { roleId: s.roleId } : {}), access: s.access });
  }
  return out;
}

export { DEFAULT_PERIOD };
