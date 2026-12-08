// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  rows,
  CONFIGURATION,
  EXAMPLE_ID,
  Id,
  actingUser,
  addOwnedFile,
  dbOf,
  exportOwner,
  forbidden,
  holdsJson,
  invalid,
  json,
  jsonParam,
  listParam,
  notFound,
  one,
  recordTool,
  kept,
  mayDo,
  readHolds,
  userInSubAccount,
  type ExportHolds,
  type FileOwner,
  type Place,
} from '@mados/record-core';
import { NeedsPerson, notByAPerson, queryBoolean, sameValue, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SCHEDULE_STATUSES, schedulesAcross } from '../across.ts';
import { MODULE, ZONE_READ, hereOf, isReportingAdmin, me, placesOf, readerOf, requireSubAccount, scheduleSubject, zoneHere, type Deps } from '../common.ts';
import { columnValues, figureReads, recordsBehind, resolveMetric, type FigureReads, type Reader } from '../engine.ts';
import { csvOf, pdfOf } from '../files.ts';
import { nextRecurrence, parseRecurrence } from '@mados/shared';
import { format as formatMoney } from '@mados/shared/money';
import {
  ClientRecipients,
  Compare,
  EmailAddress,
  Figure,
  LIBRARY,
  Period,
  Recipients,
  Recurrence,
  Report,
  RollupClients,
  Schedule,
  SectionInput,
  SectionResult,
  Share,
  TimeZone,
  type Section,
  type WidgetInput,
} from '../schemas.ts';
import { REPORT, SCHEDULE, TEMPLATE, insert, load, logLine, save, update, type ObjectSpec, type State, type Stored } from '../store.ts';
import { DEFAULT_PERIOD, LIVE_LISTS, WORDS, checkWidget, figureFor, filterFor, riseOf, toWidget, widgetOut, type StoredWidget } from '../widgets.ts';
import { accessOf, accessibleDashboard, checkShares, type Access } from './dashboards.ts';
import { databaseNow } from '@mados/db';
import type { ChangeLine } from '@mados/outbox';
import { copyTarget } from '@mados/copying';
import { keepRun } from '../runs.ts';

export type StoredSection = Omit<Section, 'widget'> & { widget: StoredWidget | null };

const FIGURE = (title: string, widget: WidgetInput): SectionInput => ({ kind: 'figure', title, widget });

function adsReport(title: string, network: string): SectionInput[] {
  const filter = { field: 'network', op: 'is' as const, value: network };
  const figure = (name: string, metric: string) => FIGURE(name, { type: 'number', metric, filter });
  const trend = (name: string, metric: string) => FIGURE(name, { type: 'line', metric, filter });
  const table = (name: string, metric: string, by: string) => FIGURE(name, { type: 'table', metric, breakdowns: [by], filter });
  return [
    { kind: 'heading', title },
    trend('Impressions', 'ads.impressions'),
    trend('Clicks', 'ads.clicks'),
    trend('Conversions', 'ads.conversions'),
    figure('Amount spent', 'ads.spend'),
    figure('Average CPC', 'ads.cpc'),
    figure('Cost per conversion', 'ads.cost-per-conversion'),
    figure('Conversion rate', 'ads.conversion-rate'),
    figure('CTR', 'ads.ctr'),
    figure('Leads', 'ads.leads'),
    figure('Cost per lead', 'ads.cost-per-lead'),
    figure('New Contacts', 'ads.new-contacts'),
    figure('Revenue', 'ads.revenue'),
    figure('ROI', 'ads.roi'),
    figure('Sales', 'ads.sales'),
    figure('Cost per sale', 'ads.cost-per-sale'),
    table('Spend by Ad campaign', 'ads.spend', 'adCampaignId'),
    table('Revenue by Ad campaign', 'ads.revenue', 'adCampaignId'),
    table('ROI by Ad campaign', 'ads.roi', 'adCampaignId'),
    table('Sales by Ad campaign', 'ads.sales', 'adCampaignId'),
    table('Cost per sale by Ad campaign', 'ads.cost-per-sale', 'adCampaignId'),
    table('Clicks by Ad campaign', 'ads.clicks', 'adCampaignId'),
    table('Leads by Ad campaign', 'ads.leads', 'adCampaignId'),
    table('Spend by Ad set', 'ads.spend', 'adSetId'),
    table('Spend by ad', 'ads.spend', 'adId'),
  ];
}

export const LIBRARY_SECTIONS: Record<(typeof LIBRARY)[number], SectionInput[]> = {
  'monthly-summary': [
    { kind: 'heading', title: 'Monthly summary' },
    FIGURE('New Contacts', { type: 'number', metric: 'contacts.new' }),
    FIGURE('Calls', { type: 'number', metric: 'calls.count' }),
  ],
  'weekly-calls': [FIGURE('Calls by status', { type: 'bar', metric: 'calls.count', breakdowns: ['status'] }), FIGURE('Answer rate', { type: 'number', metric: 'calls.answer-rate' })],
  appointments: [FIGURE('Appointments by status', { type: 'bar', metric: 'calendars.bookings', breakdowns: ['status'] }), FIGURE('Contacts who booked', { type: 'number', metric: 'calendars.unique-bookers' })],
  attribution: [
    FIGURE('New Contacts by source', { type: 'bar', metric: 'contacts.new', breakdowns: ['source'] }),
    FIGURE('Won revenue by source', { type: 'bar', metric: 'opportunities.won-revenue', breakdowns: ['source'] }),
  ],
  staff: [
    { kind: 'heading', title: 'Staff' },
    FIGURE('Appointments by staff member', { type: 'bar', metric: 'calendars.bookings', breakdowns: ['userId'] }),
    FIGURE('Calls by staff member', { type: 'bar', metric: 'calls.count', breakdowns: ['userId'] }),
    FIGURE('Talk time by staff member', { type: 'bar', metric: 'calls.talk-seconds', breakdowns: ['userId'] }),
    FIGURE('Won revenue by owner', { type: 'bar', metric: 'opportunities.won-revenue', breakdowns: ['ownerId'] }),
  ],
  'meta-ads': adsReport('Facebook and Instagram ads', 'meta-ads'),
  'google-ads': adsReport('Google Ads', 'google-ads'),
};

function sectionOut(s: StoredSection): Section {
  return { id: s.id, kind: s.kind, title: s.title, widget: s.widget ? widgetOut(s.widget) : null, text: s.text };
}

export function reportOut(stored: Stored) {
  const s = stored.state;
  return {
    id: stored.id,
    name: String(s['name']),
    version: stored.version,
    ownerId: (s['ownerId'] as string | null) ?? null,
    sections: (s['sections'] as StoredSection[]).map(sectionOut),
    period: s['period'] as z.infer<typeof Period>,
    compare: Boolean(s['compare']),
    shares: s['shares'] as z.infer<typeof Share>[],
    createdAt: stored.createdAt ?? new Date(0).toISOString(),
    deletedAt: (s['deletedAt'] as string | null) ?? null,
  };
}

async function accountAdmin(context: ToolContext): Promise<boolean> {
  const user = actingUser(context.tenant);
  if (user === null) return false;
  const row = await one<{ built_in: string | null }>(dbOf(context), 'SELECT built_in FROM account_user_roles WHERE account_id = $1 AND user_id = $2', [context.tenant.accountId, user]);
  return row?.built_in === 'owner' || row?.built_in === 'admin';
}

async function reportAccess(context: ToolContext, stored: Stored, admin?: () => Promise<boolean>): Promise<Access | null> {
  const here = hereOf(context);
  const shared = { ownerId: (stored.state['ownerId'] as string | null) ?? null, shares: stored.state['shares'] as z.infer<typeof Share>[] };
  if (here) return accessOf(context, here, shared);
  if (shared.ownerId !== null && shared.ownerId === me(context)) return 'owner';
  return (await (admin ?? (() => accountAdmin(context)))()) ? 'edit' : null;
}

export async function accessibleReport(context: ToolContext, id: string, options: { lock?: boolean } = {}): Promise<{ stored: Stored; access: Access }> {
  const stored = await load(dbOf(context), REPORT, context.tenant.accountId, id, options);
  if (!stored || stored.subAccountId !== context.tenant.subAccountId || stored.state['deletedAt'] !== null) throw notFound();
  const access = await reportAccess(context, stored);
  if (access === null) throw notFound();
  return { stored, access };
}

export async function toSections(context: ToolContext, deps: Deps, inputs: readonly SectionInput[], before: readonly StoredSection[], check: boolean): Promise<StoredSection[]> {
  const reader = readerOf(context, deps);
  const here = hereOf(context);
  const out: StoredSection[] = [];
  for (const [i, s] of inputs.entries()) {
    const old = s.id === undefined ? undefined : before.find((b) => b.id === s.id);
    if (s.id !== undefined && !old) throw invalid(`sections.${i}.id`, 'That section is not in this report.');
    let widget: StoredWidget | null = null;
    if (s.kind === 'figure') {
      const given = s.widget ?? (old?.widget ? { ...old.widget, title: old.widget.title ?? undefined, metric: old.widget.metric ?? undefined } as WidgetInput : undefined);
      if (!given) throw invalid(`sections.${i}.widget`, 'A figure section needs its widget: the Metric it shows.');
      widget = toWidget({ ...given, id: undefined }, old?.widget ?? undefined, [], riseOf(reader, given.metric));
      if (check && s.widget !== undefined) {
        if (here) widget = await checkWidget(reader, here, widget, `sections.${i}.widget`);
        else if (widget.metric && !reader.registry.has(widget.metric)) throw invalid(`sections.${i}.widget.metric`, `There is no Metric "${widget.metric}" at Account level.`);
      }
    }
    out.push({
      id: old?.id ?? uuidv7(),
      kind: s.kind,
      title: s.title ?? old?.title ?? null,
      widget,
      text: s.text ?? old?.text ?? null,
    });
  }
  return out;
}

export async function sectionResult(reader: Reader, places: readonly Place[], section: StoredSection, period: z.infer<typeof Period>, compare: boolean, timeZone: string | undefined, compareTo?: Compare) {
  const base = { sectionId: section.id, title: section.title };
  const place = places[0];
  if (section.kind !== 'figure' || !section.widget || !place) return { ...base, state: 'static' as const, problem: null, result: null };
  const widget = { ...section.widget, compare: section.widget.compare || compare, period: section.widget.period ?? period };
  try {
    const figure = await figureFor(reader, place, widget, { timeZone, places, compareTo });
    return { ...base, state: figure.state, problem: figure.problem, result: figure.result };
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'forbidden') return { ...base, state: 'missing-metric' as const, problem: error.message, result: null };
    throw error;
  }
}

export function nextRun(rule: z.infer<typeof Recurrence>, now: number): string | null {
  const read = parseRecurrence(rule.rule);
  if (!read.ok) throw invalid('rule.rule', read.problem.message);
  const next = nextRecurrence(read.rule, { date: rule.startsOn, time: rule.startsAt ?? '08:00', timeZone: rule.timeZone }, now + 1);
  return next ? new Date(next.at).toISOString() : null;
}

export function scheduleOut(stored: Stored) {
  const s = stored.state;
  return {
    id: stored.id,
    reportId: String(s['reportId']),
    rule: s['rule'] as z.infer<typeof Recurrence>,
    recipients: s['recipients'] as z.infer<typeof Recipients>,
    clients: (s['clients'] as z.infer<typeof ClientRecipients> | null) ?? null,
    clientIds: (s['clientIds'] as string[] | null | undefined) ?? null,
    status: s['status'] as 'active' | 'paused' | 'needs-owner' | 'awaiting-approval',
    requesterId: (s['requesterId'] as string | null) ?? null,
    unsubscribed: s['unsubscribed'] as string[],
    nextRunAt: (s['nextRunAt'] as string | null) ?? null,
  };
}

async function checkRecipients(db: ClientBase, place: Place | null, recipients: z.infer<typeof Recipients>, path: string): Promise<void> {
  if (recipients.admins === true && place === null) throw invalid(`${path}.admins`, "A Sub-account's Owner and Admins receive its own schedules; an Account schedule names its recipients.");
  for (const [i, userId] of recipients.userIds.entries()) {
    const ok = place ? (await userInSubAccount(db, place, userId)).ok : (await one(db, 'SELECT 1 FROM users WHERE account_id = tenancy.account_id() AND id = $1 AND deactivated_at IS NULL', [userId])) !== undefined;
    if (!ok) throw invalid(`${path}.userIds.${i}`, 'That is not a User of this Sub-account.');
  }
}

async function checkClients(context: ToolContext, clients: z.infer<typeof ClientRecipients>): Promise<void> {
  const db = dbOf(context);
  for (const [i, c] of clients.entries()) {
    const subAccountId = await copyTarget(context, { to: c.clientId, from: context.tenant.subAccountId, path: `clients.${i}.clientId` });
    if (subAccountId === null) throw notFound();
    const there = { subAccountId, accountId: context.tenant.accountId };
    if (!(await mayDo(context, there, MODULE, 'view'))) throw forbidden('You may not view Reporting in that Sub-account, so you cannot schedule its report.');
    await checkRecipients(db, there, c.recipients, `clients.${i}.recipients`);
  }
}

async function checkRollup(context: ToolContext, clientIds: readonly string[], clients: unknown): Promise<string[]> {
  if (context.tenant.subAccountId !== null) throw invalid('clientIds', 'A rollup across Sub-accounts is scheduled at Account level.');
  if (Array.isArray(clients) && clients.length > 0) throw invalid('clientIds', 'This schedule sends a copy to each chosen Sub-account (clients); a rollup across Sub-accounts is a schedule of its own.');
  const places = await placesOf(context, clientIds);
  for (const there of places) {
    if (!(await mayDo(context, there, MODULE, 'view'))) throw forbidden('You may not view Reporting in that Sub-account, so you cannot schedule its figures.');
  }
  return places.map((p) => p.subAccountId);
}

export const EXPORT_OWNER = 'report-export';

const PLACE_TOOL = 'reports.schedules.place';

export const exportFileOwners: Readonly<Record<string, FileOwner>> = {
  [EXPORT_OWNER]: exportOwner({
    right: { module: MODULE, action: 'export' },
    async find(context, place, ownerId) {
      const row = await one<{ created_by_kind: string; created_by_id: string; created_for: string | null; holds: unknown }>(
        dbOf(context),
        'SELECT created_by_kind, created_by_id, created_for, holds FROM report_exports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, ownerId],
      );
      if (!row) return null;
      return { madeBy: { kind: row.created_by_kind, id: row.created_by_id, for: row.created_for }, holds: readHolds(row.holds) };
    },
  }),
};

async function widgetReads(reader: Reader, place: Place, widget: StoredWidget, into: FigureReads): Promise<void> {
  if (!widget.metric) return;
  const { def } = await resolveMetric(reader, place, widget.metric);
  await figureReads(reader, place, def, await filterFor(reader, place, widget, undefined), into);
}

function holdsOf(reads: FigureReads): ExportHolds {
  return { fields: Object.fromEntries([...reads.fields].map(([kind, keys]) => [kind, [...keys]])), views: [...reads.views] };
}

export async function reportFigures(reader: Reader, place: Place, stored: Stored, period?: z.infer<typeof Period>, timeZone?: string) {
  const lines: string[] = [];
  const figures: { widgetId: string | null; sectionId: string | null; total: z.infer<typeof Figure> }[] = [];
  const csv: unknown[][] = [];
  const reportPeriod = period ?? (stored.state['period'] as z.infer<typeof Period>);
  for (const s of stored.state['sections'] as StoredSection[]) {
    const result = await sectionResult(reader, [place], s, reportPeriod, Boolean(stored.state['compare']), timeZone);
    if (result.state === 'static') {
      lines.push(s.title ?? s.text ?? '');
      continue;
    }
    if (result.result) figures.push({ widgetId: null, sectionId: s.id, total: result.result.total });
    lines.push(figureLine(s.title ?? '', result.result?.total ?? null, result.problem));
    csv.push([s.title ?? '', result.result?.total.value ?? null, result.result?.total.currency ?? null]);
  }
  return { title: String(stored.state['name']), lines, figures, csv };
}

export async function rollupFigures(reader: Reader, places: readonly (Place & { name: string })[], stored: Stored) {
  const period = stored.state['period'] as z.infer<typeof Period>;
  const compare = Boolean(stored.state['compare']);
  const sections = stored.state['sections'] as StoredSection[];
  const block = async (over: readonly Place[]): Promise<string[]> => {
    const out: string[] = [];
    for (const s of sections) {
      const result = await sectionResult(reader, over, s, period, compare, undefined);
      out.push(result.state === 'static' ? (s.title ?? s.text ?? '') : figureLine(s.title ?? '', result.result?.total ?? null, result.problem));
    }
    return out;
  };
  const lines = [`${places.length === 1 ? 'The chosen Sub-account' : `All ${places.length} chosen Sub-accounts`}: ${places.map((p) => p.name).join(', ')}`, ...(await block(places))];
  for (const place of places) {
    lines.push('', place.name);
    for (const line of await block([place])) lines.push(line);
  }
  return { title: String(stored.state['name']), lines };
}

function figureLine(title: string, figure: z.infer<typeof Figure> | null, problem: string | null): string {
  if (!figure) return `${title}: ${problem ?? '-'}`;
  if (figure.value === null) return `${title}: ${figure.byCurrency.map((m) => formatMoney(m.amountMicros, m.currency)).join(', ') || '-'}`;
  return `${title}: ${figure.currency && Number.isInteger(figure.value) ? formatMoney(figure.value, figure.currency) : String(figure.value)}`;
}

export function reportTools(deps: Deps): AnyTool[] {
  const create = recordTool({
    name: 'reports.create',
    title: 'Build a report',
    description:
      "A report of sections (figures, headings, text) over Metrics, for a period and beside the period before it. Start from the template library (monthly-summary, weekly-calls, appointments, attribution, staff, meta-ads, google-ads: the ad networks' reports), a saved dashboard template, a dashboard, or give the sections. A section whose custom Metric this Sub-account lacks is kept and names it.",
    input: z.object({
      name: z.string().trim().min(1).max(200),
      library: z.enum(LIBRARY).optional(),
      templateId: Id.optional(),
      dashboardId: Id.optional(),
      sections: z.array(SectionInput).max(60).optional(),
      period: Period.optional(),
      compare: z.boolean().optional(),
      shares: z.array(Share).max(200).optional(),
    }),
    output: Report,
    scope: 'either',
    tables: [REPORT.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    copy: CONFIGURATION,
    examples: [{ name: 'Monthly summary', library: 'monthly-summary' }, { name: 'Leads', sections: [{ kind: 'figure', title: 'New Contacts', widget: { type: 'number', metric: 'contacts.new' } }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const here = hereOf(context);
      let sections: StoredSection[];
      if (input.library !== undefined) {
        sections = await toSections(context, deps, LIBRARY_SECTIONS[input.library], [], false);
      } else if (input.templateId !== undefined) {
        const template = await load(db, TEMPLATE, context.tenant.accountId, input.templateId);
        if (!template || template.state['deletedAt'] !== null) throw notFound();
        sections = (template.state['widgets'] as StoredWidget[]).filter((w) => !LIVE_LISTS.includes(w.type)).map((w) => ({
          id: uuidv7(),
          kind: w.type === 'heading' ? 'heading' : WORDS.includes(w.type) ? 'text' : 'figure',
          title: w.title ?? w.metricName ?? null,
          widget: WORDS.includes(w.type) ? null : { ...w, id: uuidv7() },
          text: w.text,
        }));
      } else if (input.dashboardId !== undefined) {
        if (!here) throw notFound();
        const { stored } = await accessibleDashboard(context, here, input.dashboardId);
        sections = (stored.state['widgets'] as StoredWidget[]).filter((w) => !LIVE_LISTS.includes(w.type)).map((w) => ({
          id: uuidv7(),
          kind: w.type === 'heading' ? 'heading' : WORDS.includes(w.type) ? 'text' : 'figure',
          title: w.title,
          widget: WORDS.includes(w.type) ? null : { ...w, id: uuidv7() },
          text: w.text,
        }));
      } else {
        sections = await toSections(context, deps, input.sections ?? [], [], true);
      }
      const shares = here ? await checkShares(db, here, input.shares ?? []) : [];
      if (!here && (input.shares ?? []).length) throw invalid('shares', 'An Account-level report is shared through Account Roles, not here.');
      const id = uuidv7();
      const state = { name: input.name, ownerId: me(context), sections, period: input.period ?? { preset: 'last-month' }, compare: input.compare ?? true, shares };
      const stored = await insert(db, REPORT, { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId }, id, state);
      logLine(context, REPORT, id, null, { state: stored.state, version: 1 });
      return reportOut(stored);
    },
  });

  const updateTool = recordTool({
    name: 'reports.update',
    title: 'Change a report',
    description: "Renames a report, replaces its sections in order (a section given with its id keeps it), changes its period, comparison or sharing. Give the version you saw: a newer one refuses the save.",
    input: z.object({
      id: Id,
      version: z.number().int().optional(),
      name: z.string().trim().min(1).max(200).optional(),
      sections: z.array(SectionInput).max(60).optional(),
      period: Period.optional(),
      compare: z.boolean().optional(),
      shares: z.array(Share).max(200).optional(),
    }),
    output: Report,
    scope: 'either',
    tables: [REPORT.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, name: 'Monthly summary' }],
    handler: async (input, context) => {
      const { stored, access } = await accessibleReport(context, input.id, { lock: true });
      if (access === 'view') throw forbidden('You may only view this report.');
      const stale = input.version !== undefined && input.version !== stored.version;
      const here = hereOf(context);
      const next: State = {};
      if (input.name !== undefined) next['name'] = input.name;
      if (input.sections !== undefined) next['sections'] = await toSections(context, deps, input.sections, stored.state['sections'] as StoredSection[], true);
      if (input.period !== undefined) next['period'] = input.period;
      if (input.compare !== undefined) next['compare'] = input.compare;
      if (input.shares !== undefined) {
        if (access !== 'owner' && !(here && (await isReportingAdmin(context, here)))) throw forbidden('Only the creator of a report and Admins change its sharing.');
        if (!here) throw invalid('shares', 'An Account-level report is shared through Account Roles, not here.');
        next['shares'] = await checkShares(dbOf(context), here, input.shares);
      }
      if (sameValue({ ...stored.state, ...next }, stored.state)) return kept(context, reportOut(stored));
      if (stale) {
        throw invalid('version', `${String(stored.state['name'])} was changed since version ${String(input.version)}: it is now version ${stored.version}, with the sections ${(stored.state['sections'] as StoredSection[]).map((s) => `"${s.title ?? s.kind}"`).join(', ')}. Open it again and save your change on top.`);
      }
      const version = await update(context, dbOf(context), REPORT, stored, next);
      if (version === null) return kept(context, reportOut(stored));
      return reportOut({ ...stored, version, state: { ...stored.state, ...next } });
    },
  });

  const remove = recordTool({
    name: 'reports.delete',
    title: 'Delete a report',
    description:
      'Moves a report to the trash with its schedules, which stop. Only its creator or an Admin may: in a Sub-account an Admin of Reporting, at Account level an Account Owner or Admin. Undo brings both back.',
    input: z.object({ id: Id }),
    output: Report,
    scope: 'either',
    tables: [REPORT.table, SCHEDULE.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { stored, access } = await accessibleReport(context, input.id, { lock: true });
      const here = hereOf(context);
      const admin = here ? await isReportingAdmin(context, here) : access === 'edit';
      if (access !== 'owner' && !admin) throw forbidden('Only the creator of a report and Admins may delete it.');
      const deletedAt = (await databaseNow(db)).toISOString();
      const version = await update(context, db, REPORT, stored, { deletedAt });
      if (version === null) return kept(context, reportOut(stored));
      const schedules = await rows<{ id: string }>(
        db,
        'SELECT id FROM report_schedules WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND report_id = $3 AND deleted_at IS NULL ORDER BY created_at, id FOR UPDATE',
        [context.tenant.accountId, context.tenant.subAccountId, stored.id],
      );
      for (const { id } of schedules) {
        const schedule = await load(db, SCHEDULE, context.tenant.accountId, id, { lock: true });
        if (schedule) await stopSchedule(context, schedule);
      }
      return reportOut({ ...stored, version, state: { ...stored.state, deletedAt } });
    },
  });

  const run = recordTool({
    name: 'reports.run',
    title: 'Run a report',
    description:
      "Runs a report with your own visibility, for its period or one you give; the figures that compare are compared with the period before, or with the same period a year earlier when you ask. At Account level, give clientIds to run it for each of those Sub-accounts: each gets only its own figures.",
    input: z.object({
      id: Id,
      period: jsonParam(Period).optional(),
      compareTo: Compare.optional().describe('What each figure that compares is compared with: the period before it (the default) or the same period a year earlier.'),
      timeZone: TimeZone.optional(),
      clientIds: listParam(Id).optional(),
    }),
    output: z.object({
      reportId: Id,
      name: z.string(),
      period: z.object({ from: z.string(), to: z.string() }),
      sections: z.array(SectionResult),
      clients: z.array(z.object({ clientId: Id, sections: z.array(SectionResult) })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [ZONE_READ],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { stored } = await accessibleReport(context, input.id);
      const reader = readerOf(context, deps);
      const timeZone = await zoneHere(context, input.timeZone);
      const period = input.period ?? (stored.state['period'] as z.infer<typeof Period>);
      const compare = Boolean(stored.state['compare']);
      const sections = stored.state['sections'] as StoredSection[];
      const places = await placesOf(context, input.clientIds);
      const top = [];
      for (const s of sections) top.push(await sectionResult(reader, places, s, period, compare, timeZone, input.compareTo));
      const clients = [];
      if (input.clientIds?.length) {
        for (const place of places) {
          const own = [];
          for (const s of sections) own.push(await sectionResult(reader, [place], s, period, compare, timeZone, input.compareTo));
          clients.push({ clientId: place.subAccountId, sections: own });
        }
      }
      const shown = top.find((s) => s.result)?.result?.period;
      const { resolvePeriod, isoSpan } = await import('../period.ts');
      return { reportId: stored.id, name: String(stored.state['name']), period: shown ?? isoSpan(resolvePeriod(period, timeZone ?? 'UTC', deps.now())), sections: top, clients };
    },
  });

  const exportTool = recordTool({
    name: 'reports.export',
    title: "Export a report's figures",
    description:
      "Exports a report, a dashboard or one dashboard widget: a PDF of its figures, or a CSV. A table widget's CSV lists the Records behind it, as you may see them and without hidden fields, and is a bulk export that an agent needs a person to approve. The file opens through records.files.link; the Activity log records the export.",
    input: z.object({ format: z.enum(['pdf', 'csv']), reportId: Id.optional(), dashboardId: Id.optional(), widgetId: Id.optional(), period: Period.optional() }),
    output: z.object({
      id: Id,
      format: z.enum(['pdf', 'csv']),
      kind: z.enum(['figures', 'records']),
      fileId: Id,
      rows: z.number().int().nullable(),
      figures: z.array(z.object({ widgetId: Id.nullable(), sectionId: Id.nullable(), total: Figure })),
    }),
    tables: ['report_exports', 'owned_files'],
    actionClass: 'irreversible',
    sensitive: { kind: 'bulk-export', appliesTo: (input) => input.format === 'csv' && input.widgetId !== undefined, agentsAtRunTime: true },
    permission: { module: MODULE, action: 'export' },
    includes: [ZONE_READ],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'An export is a file made once, not configuration.' },
    examples: [{ format: 'pdf', dashboardId: EXAMPLE_ID }, { format: 'pdf', reportId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      const reader = readerOf(context, deps);
      const figures: { widgetId: string | null; sectionId: string | null; total: z.infer<typeof Figure> }[] = [];
      const lines: string[] = [];
      let title: string;
      let kind: 'figures' | 'records' = 'figures';
      let rowCount: number | null = null;
      let content: Buffer;
      const csvRows: unknown[][] = [['item', 'value', 'currency']];
      const reads: FigureReads = { fields: new Map(), views: new Set(), metrics: new Set() };
      const period = input.period;
      const timeZone = await zoneHere(context, undefined);
      if (input.dashboardId !== undefined) {
        const { stored } = await accessibleDashboard(context, place, input.dashboardId);
        title = String(stored.state['name']);
        let widgets = stored.state['widgets'] as StoredWidget[];
        if (input.widgetId !== undefined) {
          const one = widgets.find((w) => w.id === input.widgetId);
          if (!one) throw notFound();
          widgets = [one];
        }
        const table = input.widgetId !== undefined && widgets[0]?.type === 'table' ? widgets[0] : null;
        if (input.format === 'csv' && input.widgetId !== undefined && !table) throw invalid('format', 'Only a table widget has rows to export as a CSV; export this one as a PDF.');
        if (table && input.format === 'csv') {
          if (!table.metric) throw invalid('widgetId', 'This table lists nothing yet.');
          const { def } = await resolveMetric(reader, place, table.metric);
          const filter = await filterFor(reader, place, table, undefined);
          const ask = { metric: table.metric, period: period ?? table.period ?? DEFAULT_PERIOD, filter, places: [place] };
          const found = await recordsBehind(reader, def, ask, null, { offset: 0, limit: 100_000 });
          const recordKind = def.source.type === 'records' ? def.source.kind : def.source.type === 'facts' && def.source.record !== undefined ? def.source.record.kind : 'contact';
          const ids = found.records.map((r) => r.id);
          if (notByAPerson(context) && context.approved !== true) {
            throw new NeedsPerson('bulk-export', `This exports ${ids.length} Records, so a person must approve it.`, ids.length);
          }
          const columns = table.columns.length ? table.columns : ['firstName', 'email'];
          const values = await columnValues(reader, place, recordKind, ids, columns);
          content = csvOf([values.columns, ...ids.map((id) => values.values.map((v) => v.get(id) ?? null))]);
          await figureReads(reader, place, def, filter, reads);
          reads.fields.set(recordKind, new Set([...(reads.fields.get(recordKind) ?? []), ...values.columns]));
          kind = 'records';
          rowCount = ids.length;
        } else {
          for (const w of widgets) {
            const figure = await figureFor(reader, place, w, { period, timeZone });
            if (figure.state === 'static') continue;
            if (figure.result) {
              figures.push({ widgetId: w.id, sectionId: null, total: figure.result.total });
              await widgetReads(reader, place, w, reads);
            }
            lines.push(figureLine(w.title ?? w.metricName ?? w.metric ?? w.type, figure.result?.total ?? null, figure.problem));
            csvRows.push([w.title ?? w.metric ?? w.type, figure.result?.total.value ?? null, figure.result?.total.currency ?? null]);
          }
          content = input.format === 'pdf' ? pdfOf(title, lines) : csvOf(csvRows);
        }
      } else if (input.reportId !== undefined) {
        if (input.widgetId !== undefined) throw invalid('widgetId', 'A widget belongs to a dashboard; give dashboardId.');
        const { stored } = await accessibleReport(context, input.reportId);
        const read = await reportFigures(reader, place, stored, period, timeZone);
        title = read.title;
        for (const element of read.lines) lines.push(element);
        for (const element of read.figures) figures.push(element);
        for (const element of read.csv) csvRows.push(element);
        const shown = new Set(read.figures.map((f) => f.sectionId));
        for (const section of stored.state['sections'] as StoredSection[]) {
          if (section.widget && shown.has(section.id)) await widgetReads(reader, place, section.widget, reads);
        }
        content = input.format === 'pdf' ? pdfOf(title, lines) : csvOf(csvRows);
      } else {
        throw invalid('reportId', 'Give the report or the dashboard to export.');
      }
      const id = uuidv7();
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: EXPORT_OWNER,
        ownerId: id,
        name: `${title.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'export'}.${input.format}`,
        contentType: input.format === 'pdf' ? 'application/pdf' : 'text/csv',
        content,
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      await db.query(
        `INSERT INTO report_exports (sub_account_id, account_id, id, format, kind, rows, file_id, figures, created_by_kind, created_by_id, created_for, holds)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          place.subAccountId,
          place.accountId,
          id,
          input.format,
          kind,
          rowCount,
          file.id,
          JSON.stringify(figures),
          context.tenant.principal.kind,
          context.tenant.principal.id,
          actingUser(context.tenant),
          JSON.stringify({ ...holdsJson(holdsOf(reads)), metrics: [...reads.metrics].sort() }),
        ],
      );
      context.activity.change({
        recordKind: EXPORT_OWNER,
        recordId: id,
        before: null,
        after: json({ kind, rows: rowCount, format: input.format, fileId: file.id, reportId: input.reportId ?? null, dashboardId: input.dashboardId ?? null, widgetId: input.widgetId ?? null }),
        versionBefore: null,
        versionAfter: 1,
      });
      return { id, format: input.format, kind, fileId: file.id, rows: rowCount, figures };
    },
  });

  type CopyOf = { report: State; rule: z.infer<typeof Recurrence>; recipients: z.infer<typeof Recipients>; parentId: string; paused?: boolean | undefined; takeOver?: boolean | undefined };

  async function placeCopy(context: ToolContext, tx: ClientBase, there: Place, copy: CopyOf, byAccount = false) {
    const madeReport = await insert(tx, REPORT, there, uuidv7(), { ...copy.report, ownerId: me(context), shares: [] });
    const status = copy.paused === true ? 'paused' : 'active';
    const state = { reportId: madeReport.id, rule: copy.rule, recipients: copy.recipients, clients: null, status, requesterId: me(context), unsubscribed: [], nextRunAt: nextRun(copy.rule, deps.now()), byAccount, parentId: copy.parentId };
    const madeSchedule = await insert(tx, SCHEDULE, there, uuidv7(), state);
    if (status === 'active') await keepRun(context, madeSchedule.id, state.nextRunAt, tx);
    return [madeReport, madeSchedule] as const;
  }

  async function followCopy(context: ToolContext, tx: ClientBase, there: Place, copy: CopyOf, byAccount: boolean): Promise<ChangeLine[]> {
    const found = await one<{ id: string }>(tx, 'SELECT id FROM report_schedules WHERE account_id = $1 AND sub_account_id = $2 AND parent_id = $3 AND deleted_at IS NULL ORDER BY created_at LIMIT 1 FOR UPDATE', [there.accountId, there.subAccountId, copy.parentId]);
    const stored = found ? await load(tx, SCHEDULE, there.accountId, found.id, { lock: true }) : null;
    if (!stored) {
      const made = await placeCopy(context, tx, there, copy, byAccount);
      return made.map((m) => ({ recordKind: m === made[0] ? REPORT.kind : SCHEDULE.kind, recordId: m.id, before: null, after: json(m.state), versionBefore: null, versionAfter: m.version }));
    }
    const was = stored.state;
    const requesterId = copy.takeOver === true ? me(context) : was['requesterId'];
    const status = copy.paused === true ? 'paused' : was['status'] === 'paused' || copy.takeOver === true ? 'active' : was['status'];
    const ruleChanged = !sameValue(copy.rule, was['rule']);
    const next: State = { rule: copy.rule, recipients: copy.recipients, requesterId, status };
    if (status === 'active' && (ruleChanged || was['status'] !== 'active')) next['nextRunAt'] = nextRun(copy.rule, deps.now());
    const state = { ...was, ...next };
    if (sameValue(state, was)) return [];
    const version = await save(tx, SCHEDULE, there.accountId, stored.id, state);
    if (status === 'active' && next['nextRunAt'] !== undefined) await keepRun(context, stored.id, (next['nextRunAt'] as string | null) ?? null, tx);
    return [{ recordKind: SCHEDULE.kind, recordId: stored.id, before: json(was), after: json(state), versionBefore: stored.version, versionAfter: version }];
  }

  async function placeClientCopy(context: ToolContext, parentId: string, report: Stored, rule: z.infer<typeof Recurrence>, client: z.infer<typeof ClientRecipients>[number], follow: { paused?: boolean; takeOver?: boolean } = {}): Promise<void> {
    const there = { accountId: context.tenant.accountId, subAccountId: client.clientId };
    const copy: CopyOf = { report: { name: report.state['name'], sections: report.state['sections'], period: report.state['period'], compare: report.state['compare'] }, rule, recipients: client.recipients, parentId, ...follow };
    if (context.tenant.subAccountId === null) {
      const placed = await context.tools.call(PLACE_TOOL, copy, { subAccountId: client.clientId, key: `place:${client.clientId}` });
      if (!placed.ok) throw new ToolError(placed.error);
      return;
    }
    await copyTarget(context, { to: client.clientId, from: context.tenant.subAccountId, path: 'clients' });
    for (const line of await followCopy(context, dbOf(context), there, copy, false)) context.activity.change(line);
  }

  const schedulePlace = recordTool({
    name: PLACE_TOOL,
    title: 'Place a scheduled report in a Sub-account',
    description:
      "Part of reports.schedules.create and update only: in the Sub-account it names, a copy of the scheduled report and its schedule to that Sub-account's own recipients, run there with the requester's rights at each run; a copy already there takes the schedule's repeat, recipients, pause or resume and take-over.",
    input: z.object({
      report: z.object({ name: z.unknown(), sections: z.unknown(), period: z.unknown(), compare: z.unknown() }),
      rule: Recurrence,
      recipients: Recipients,
      parentId: Id,
      paused: z.boolean().optional(),
      takeOver: z.boolean().optional(),
    }),
    output: z.object({ reportId: Id, scheduleId: Id }),
    scope: 'sub-account',
    tables: [SCHEDULE.table, REPORT.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    nestedIn: ['reports.schedules.create', 'reports.schedules.update'],
    copy: CONFIGURATION,
    examples: [{ report: { name: 'Weekly', sections: [], period: { preset: 'last-week' }, compare: false }, rule: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'UTC', startsOn: '2026-01-05', startsAt: '08:00' }, recipients: { userIds: [], emails: [] }, parentId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = requireSubAccount(context);
      const db = dbOf(context);
      await checkRecipients(db, place, input.recipients, 'recipients');
      const lines = await followCopy(context, db, place, input, true);
      for (const line of lines) context.activity.change(line);
      const live = await one<{ id: string; report_id: string }>(db, 'SELECT id, report_id FROM report_schedules WHERE account_id = $1 AND sub_account_id = $2 AND parent_id = $3 AND deleted_at IS NULL ORDER BY created_at LIMIT 1', [place.accountId, place.subAccountId, input.parentId]);
      if (!live) throw notFound();
      const out = { reportId: live.report_id, scheduleId: live.id };
      return lines.length ? out : kept(context, out);
    },
  });

  const scheduleCreate = recordTool({
    name: 'reports.schedules.create',
    title: 'Email a report on a schedule',
    description:
      "Emails a report (or one built from a dashboard) as a PDF on a repeat, to Users and outside addresses. At Account level, give clientIds for a rollup summed across those Sub-accounts, emailed to the recipients from the Account's Brand (each run covers only those the requester still reaches), or clients for one copy per chosen Sub-account, each to its own recipients with only its own figures. Each run uses the requester's rights at the time. An agent sending to several outside addresses or Sub-accounts needs a person to approve.",
    input: z.object({ reportId: Id.optional(), dashboardId: Id.optional(), rule: Recurrence, recipients: Recipients.optional(), clients: ClientRecipients.optional(), clientIds: RollupClients.optional() }),
    output: Schedule,
    scope: 'either',
    tables: [SCHEDULE.table, REPORT.table],
    actionClass: 'reversible',
    sensitive: { kind: 'bulk-send', appliesTo: (input) => (input.recipients?.emails.length ?? 0) > 1 || (input.clients?.length ?? 0) > 1, agentsAtRunTime: true },
    permission: { module: MODULE, action: 'create' },
    includes: [PLACE_TOOL],
    nestedAuthority: true,
    copy: CONFIGURATION,
    examples: [{ reportId: EXAMPLE_ID, rule: { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'America/New_York', startsOn: '2026-01-05', startsAt: '08:00' }, recipients: { userIds: [], emails: [] } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const here = hereOf(context);
      let reportId: string;
      if (input.reportId !== undefined) {
        reportId = (await accessibleReport(context, input.reportId)).stored.id;
      } else if (input.dashboardId !== undefined) {
        if (!here) throw notFound();
        const { stored } = await accessibleDashboard(context, here, input.dashboardId);
        reportId = uuidv7();
        const sections = (stored.state['widgets'] as StoredWidget[]).filter((w) => !LIVE_LISTS.includes(w.type)).map((w) => ({
          id: uuidv7(),
          kind: w.type === 'heading' ? 'heading' : WORDS.includes(w.type) ? 'text' : 'figure',
          title: w.title,
          widget: WORDS.includes(w.type) ? null : w,
          text: w.text,
        }));
        const made = await insert(db, REPORT, { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId }, reportId, {
          name: String(stored.state['name']),
          ownerId: me(context),
          sections,
          period: { preset: 'last-week' },
          compare: true,
          shares: [],
        });
        logLine(context, REPORT, reportId, null, { state: made.state, version: 1 });
      } else {
        throw invalid('reportId', 'Give the report, or the dashboard to build one from.');
      }
      const recipients = input.recipients ?? { userIds: [], emails: [] };
      const reach = Math.max(recipients.emails.length, input.clients?.length ?? 0);
      if (reach > 1 && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `This schedule emails ${reach} ${recipients.emails.length >= (input.clients?.length ?? 0) ? 'outside addresses' : 'Sub-accounts'}, so a person must approve it.`, reach);
      }
      await checkRecipients(db, here, recipients, 'recipients');
      if (input.clients) await checkClients(context, input.clients);
      const clientIds = input.clientIds === undefined ? null : await checkRollup(context, input.clientIds, input.clients);
      const id = uuidv7();
      const state = {
        reportId,
        rule: input.rule,
        recipients,
        clients: input.clients ?? null,
        clientIds,
        status: 'active',
        requesterId: me(context),
        unsubscribed: [],
        nextRunAt: nextRun(input.rule, deps.now()),
      };
      const stored = await insert(db, SCHEDULE, { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId }, id, state);
      logLine(context, SCHEDULE, id, null, { state: stored.state, version: 1 });
      await keepRun(context, id, state.nextRunAt, undefined, clientIds !== null);
      if (input.clients?.length) {
        const report = await load(db, REPORT, context.tenant.accountId, reportId);
        if (!report) throw notFound();
        for (const client of input.clients) await placeClientCopy(context, id, report, input.rule, client);
      }
      return scheduleOut(stored);
    },
  });

  async function visibleSchedule(context: ToolContext, id: string, lock: boolean): Promise<Stored> {
    const stored = await load(dbOf(context), SCHEDULE, context.tenant.accountId, id, { lock });
    if (!stored || stored.subAccountId !== context.tenant.subAccountId || stored.state['deletedAt'] !== null) throw notFound();
    const { access } = await accessibleReport(context, String(stored.state['reportId']));
    if (access === 'view') throw forbidden('You may only view this report, so its schedules stay as they are.');
    return stored;
  }

  const scheduleUpdate = recordTool({
    name: 'reports.schedules.update',
    title: 'Change a report schedule',
    description: "Changes a schedule's repeat, recipients or an Account rollup's Sub-accounts, pauses or resumes it, or (Admins) takes it over, after which it runs with the Admin's rights.",
    input: z.object({ id: Id, rule: Recurrence.optional(), recipients: Recipients.optional(), clients: ClientRecipients.optional(), clientIds: RollupClients.optional(), paused: z.boolean().optional(), takeOver: z.boolean().optional() }),
    output: Schedule,
    scope: 'either',
    tables: [SCHEDULE.table, REPORT.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    includes: [PLACE_TOOL],
    nestedAuthority: true,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, paused: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const here = hereOf(context);
      const stored = await visibleSchedule(context, input.id, true);
      const redirects = input.recipients !== undefined || input.clients !== undefined;
      if (redirects && stored.state['requesterId'] !== me(context) && input.takeOver !== true) {
        throw forbidden("This schedule runs with its requester's rights: take it over to change who receives it.");
      }
      const next: State = {};
      if (input.rule !== undefined) next['rule'] = input.rule;
      if (input.recipients !== undefined) {
        await checkRecipients(db, here, input.recipients, 'recipients');
        next['recipients'] = input.recipients;
      }
      if (input.clients !== undefined) {
        if (input.clients.length > 0 && Array.isArray(stored.state['clientIds']) && input.clientIds === undefined) {
          throw invalid('clients', 'This schedule is a rollup across Sub-accounts (clientIds); a copy for each Sub-account is a schedule of its own.');
        }
        await checkClients(context, input.clients);
        next['clients'] = input.clients;
      }
      if (input.clientIds !== undefined) next['clientIds'] = await checkRollup(context, input.clientIds, next['clients'] ?? stored.state['clients']);
      if (input.paused !== undefined) next['status'] = input.paused ? 'paused' : 'active';
      if (input.takeOver) {
        const admin = here ? await isReportingAdmin(context, here) : await accountAdmin(context);
        if (!admin) throw forbidden('Only an Admin may take a schedule over.');
        next['requesterId'] = me(context);
        if (input.paused === undefined) next['status'] = 'active';
      }
      const rule = (next['rule'] ?? stored.state['rule']) as z.infer<typeof Recurrence>;
      if (next['rule'] !== undefined || next['status'] === 'active' || (next['clientIds'] !== undefined && stored.state['status'] === 'active')) next['nextRunAt'] = nextRun(rule, deps.now());
      const version = await update(context, db, SCHEDULE, stored, next);
      if (version === null) return kept(context, scheduleOut(stored));
      const after = { ...stored.state, ...next };
      if (after['status'] === 'active' && next['nextRunAt'] !== undefined) await keepRun(context, stored.id, (after['nextRunAt'] as string | null) ?? null, undefined, Array.isArray(after['clientIds']));
      await followCopies(context, stored, after, input.takeOver === true);
      if (input.takeOver) context.activity.event({ type: 'reports.schedule.taken-over', schemaVersion: 1, recordKind: SCHEDULE.kind, recordId: stored.id, data: { scheduleId: stored.id, attentionResolved: `report-schedule-owner:${stored.id}` } });
      return scheduleOut({ ...stored, version, state: after });
    },
  });

  const scheduleDelete = recordTool({
    name: 'reports.schedules.delete',
    title: 'Delete a report schedule',
    description: 'Stops and deletes a report schedule. The report itself stays.',
    input: z.object({ id: Id }),
    output: Schedule,
    scope: 'either',
    tables: [SCHEDULE.table],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const stored = await visibleSchedule(context, input.id, true);
      const after = await stopSchedule(context, stored);
      return after ? scheduleOut(after) : kept(context, scheduleOut(stored));
    },
  });

  async function stopSchedule(context: ToolContext, stored: Stored): Promise<Stored | null> {
    const next = { deletedAt: (await databaseNow(dbOf(context))).toISOString(), nextRunAt: null };
    const version = await update(context, dbOf(context), SCHEDULE, stored, next);
    if (version === null) return null;
    await deleteCopies(context, stored, next);
    return { ...stored, version, state: { ...stored.state, ...next } };
  }

  async function followCopies(context: ToolContext, before: Stored, after: State, takeOver: boolean): Promise<void> {
    const was = (before.state['clients'] as z.infer<typeof ClientRecipients> | null) ?? [];
    const now = (after['clients'] as z.infer<typeof ClientRecipients> | null) ?? [];
    const gone = new Set(was.map((c) => c.clientId).filter((id) => !now.some((c) => c.clientId === id)));
    if (gone.size) await deleteCopies(context, before, { deletedAt: (await databaseNow(dbOf(context))).toISOString(), nextRunAt: null }, gone);
    if (!now.length) return;
    const report = await load(dbOf(context), REPORT, context.tenant.accountId, String(after['reportId']));
    if (!report) throw notFound();
    const rule = after['rule'] as z.infer<typeof Recurrence>;
    for (const client of now) await placeClientCopy(context, before.id, report, rule, client, { paused: after['status'] === 'paused', takeOver });
  }

  async function deleteCopies(context: ToolContext, parent: Stored, next: State, only?: ReadonlySet<string>): Promise<void> {
    const db = dbOf(context);
    const seen = await rows<{ id: string; sub_account_id: string }>(db, 'SELECT id, sub_account_id FROM report_schedules WHERE account_id = $1 AND parent_id = $2 AND deleted_at IS NULL', [parent.accountId, parent.id]);
    for (const { id, sub_account_id } of seen) {
      if (only && !only.has(sub_account_id)) continue;
      const copy = await load(db, SCHEDULE, parent.accountId, id, { lock: true });
      if (copy) await update(context, db, SCHEDULE, copy, next);
    }
    if (context.tenant.subAccountId === null) return;
    const elsewhere = ((parent.state['clients'] as z.infer<typeof ClientRecipients> | null) ?? []).map((c) => c.clientId).filter((c) => c !== context.tenant.subAccountId && (!only || only.has(c)));
    for (const clientId of new Set(elsewhere)) {
      try {
        await copyTarget(context, { to: clientId, from: context.tenant.subAccountId, path: 'clients' });
      } catch (error) {
        if (error instanceof ToolError && error.body.code === 'not_found') continue;
        throw error;
      }
    }
  }

  const ReportRead = Report.extend({ access: z.enum(['owner', 'edit', 'view']) });

  const get = recordTool({
    name: 'reports.get',
    title: 'Open a report',
    description:
      "A report's definition as you may open it: its sections in order (each figure's Metric and widget), its period, comparison and sharing, and whether you created it, may change it or may only view it. reports.run answers its figures.",
    input: z.object({ id: Id }),
    output: ReportRead,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { stored, access } = await accessibleReport(context, input.id);
      return { ...reportOut(stored), access };
    },
  });

  async function visibleRows(context: ToolContext, spec: ObjectSpec, filter: { column: string; value: string } | null): Promise<{ stored: Stored; access: Access }[]> {
    const db = dbOf(context);
    const params: unknown[] = [context.tenant.accountId, context.tenant.subAccountId];
    if (filter) params.push(filter.value);
    const found = await rows<{ id: string }>(
      db,
      `SELECT id FROM ${spec.table} WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL${filter ? ` AND ${filter.column} = $3` : ''} ORDER BY created_at DESC, id DESC`,
      params,
    );
    let admin: boolean | undefined;
    const isAdmin = async () => (admin ??= await accountAdmin(context));
    const reports = new Map<string, { stored: Stored; access: Access } | null>();
    const reportOf = async (id: string) => {
      if (!reports.has(id)) {
        const stored = await load(db, REPORT, context.tenant.accountId, id);
        const live = stored && stored.subAccountId === context.tenant.subAccountId && stored.state['deletedAt'] === null ? stored : null;
        const access = live ? await reportAccess(context, live, isAdmin) : null;
        reports.set(id, live && access ? { stored: live, access } : null);
      }
      return reports.get(id) ?? null;
    };
    const out: { stored: Stored; access: Access }[] = [];
    for (const { id } of found) {
      const stored = await load(db, spec, context.tenant.accountId, id);
      if (!stored || stored.state['deletedAt'] !== null) continue;
      const report = await reportOf(spec === REPORT ? id : String(stored.state['reportId']));
      if (report) out.push({ stored, access: report.access });
    }
    return out;
  }

  const list = recordTool({
    name: 'reports.list',
    title: 'List reports',
    description:
      "The reports you may open here, newest first, with your access to each: in a Sub-account your own, those shared with you or your Role, and all of them for an Admin of Reporting; at Account level your own, and all of them for an Account Owner or Admin.",
    input: z.object({}),
    output: z.object({ reports: z.array(ReportRead) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await visibleRows(context, REPORT, null);
      return { reports: found.map(({ stored, access }) => ({ ...reportOut(stored), access })) };
    },
  });

  const scheduleList = recordTool({
    name: 'reports.schedules.list',
    title: 'List report schedules',
    description:
      "The report schedules here whose report you may open, newest first, or one report's when you give reportId: each with its repeat, recipients, chosen Sub-accounts, status and next run, and your access to its report (only view: you cannot change it). status keeps those in one status. From the Account, wholeAccount lists every Sub-account's schedules you may open there (the agency's Scheduled reports), each naming its Sub-account (clientId, clientName, clientPaused), its report's name and sections, its email's subject and the addresses it emails now; search keeps those whose Sub-account's name or a recipient's email holds the words. At most 100 a page with wholeAccount.",
    input: z.object({
      reportId: Id.optional(),
      wholeAccount: queryBoolean().optional(),
      status: z.enum(SCHEDULE_STATUSES).optional(),
      search: z.string().trim().min(1).max(200).optional(),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }),
    output: z.object({
      schedules: z.array(
        Schedule.extend({
          access: z.enum(['owner', 'edit', 'view']),
          clientId: Id.optional(),
          clientName: z.string().optional(),
          clientPaused: z.boolean().optional(),
          reportName: z.string().optional(),
          sections: z.array(z.string()).optional(),
          subject: z.string().optional(),
          recipientEmails: z.array(z.string()).optional(),
          auto: z.boolean().optional(),
        }),
      ),
      cursor: z.string().nullable().optional(),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { reportId: EXAMPLE_ID }, { wholeAccount: true, status: 'paused' }, { wholeAccount: true, search: 'owner@acme.example' }],
    handler: async (input, context) => {
      if (input.wholeAccount === true) {
        if (input.reportId !== undefined) throw invalid('reportId', "A report is one Sub-account's: list its schedules from that Sub-account.");
        const found = await schedulesAcross(context, { status: input.status, search: input.search });
        const from = input.cursor === undefined ? 0 : Number(input.cursor);
        const limit = input.limit ?? 50;
        const page = found.slice(from, from + limit);
        return {
          schedules: page.map((row) => ({
            ...scheduleOut(row.stored),
            access: row.access,
            clientId: row.place.subAccountId,
            clientName: row.clientName,
            clientPaused: row.clientPaused,
            reportName: row.reportName,
            sections: row.sections,
            subject: scheduleSubject(row.reportName),
            recipientEmails: row.recipientEmails,
            auto: row.stored.state['auto'] === true,
          })),
          cursor: from + limit < found.length ? String(from + limit) : null,
        };
      }
      if (input.search !== undefined) throw invalid('search', "Search finds Sub-accounts' schedules by name or recipient: give wholeAccount from the Account.");
      const found = await visibleRows(context, SCHEDULE, input.reportId === undefined ? null : { column: 'report_id', value: input.reportId });
      const inStatus = input.status === undefined ? found : found.filter(({ stored }) => stored.state['status'] === input.status);
      return { schedules: inStatus.map(({ stored, access }) => ({ ...scheduleOut(stored), access })) };
    },
  });

  void EmailAddress;
  void ToolError;
  return [create, updateTool, remove, get, list, run, exportTool, scheduleCreate, schedulePlace, scheduleUpdate, scheduleList, scheduleDelete];
}
