// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id, RecordKind, contract, jsonParam, listParam, z } from './shared.ts';
import { Currency, EmailAddress, Instant, LocalDate, Money, Recurrence, TimeZone } from './shared-stage3.ts';
import { SourceAssign, SourceUpdate, TrackingSource } from './phone.ts';

export { SourceAssign, SourceUpdate, TrackingSource };

export const METRICS = {
  newContacts: 'contacts.new',
  wonRevenue: 'opportunities.won-revenue',
  bookings: 'calendars.bookings',
  uniqueBookers: 'calendars.unique-bookers',
  calls: 'calls.count',
  answerRate: 'calls.answer-rate',
  talkSeconds: 'calls.talk-seconds',
  firstTimeCallers: 'calls.first-time-callers',
  pageViews: 'sites.page-views',
  uniqueVisitors: 'sites.unique-visitors',
  optIns: 'sites.opt-ins',
  conversionRate: 'sites.conversion-rate',
  adSpend: 'ads.spend',
  adNewContacts: 'ads.new-contacts',
  costPerNewContact: 'ads.cost-per-new-contact',
} as const;

export const CALL_STATUSES = ['answered', 'voicemail', 'missed', 'busy', 'failed', 'blocked'] as const;

export const BOOKING_STATUSES = ['booked', 'confirmed', 'showed', 'no-show', 'cancelled'] as const;

export const MODELS = ['first', 'latest'] as const;

export const MetricKey = z.union([z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/), z.string().regex(/^custom:[0-9a-f-]{36}$/)]);

export const PRESETS = ['today', 'yesterday', 'this-week', 'last-week', 'this-month', 'last-month', 'last-7-days', 'last-30-days', 'last-90-days'] as const;

export const Period = z.union([z.object({ preset: z.enum(PRESETS) }), z.object({ from: Instant, to: Instant })]);

export const Figure = z.object({
  value: z.number().nullable(),
  currency: Currency.nullable(),
  byCurrency: z.array(Money),
});

export const MetricResult = z.object({
  metric: MetricKey,
  period: z.object({ from: Instant, to: Instant }),
  timeZone: TimeZone,
  unit: z.enum(['count', 'money', 'seconds', 'ratio']),
  exact: z.boolean(),
  total: Figure,
  previous: z
    .object({ period: z.object({ from: Instant, to: Instant }), total: Figure, change: z.number().nullable(), trend: z.enum(['up', 'down', 'flat']) })
    .nullable(),
  rows: z.array(Figure.extend({ key: z.record(z.string(), z.string().nullable()) })),
  series: z.array(Figure.extend({ date: LocalDate })),
  gaps: z.array(z.object({ from: LocalDate, to: LocalDate, reason: z.string() })),
});

export const MetricQueryInput = z.object({
  metric: MetricKey,
  period: jsonParam(Period),
  compare: z.enum(['previous-period']).optional(),
  timeZone: TimeZone.optional(),
  breakdowns: listParam(z.string().min(1)).optional(),
  filter: jsonParam(Filter).optional(),
  interval: z.enum(['day', 'week', 'month']).optional(),
  dateBy: z.string().optional(),
  model: z.enum(MODELS).optional(),
  clientIds: listParam(Id).optional(),
});

export const MetricQuery = contract({
  name: 'metrics.query',
  input: MetricQueryInput,
  output: MetricResult,
  errors: {
    forbidden: 'no view in Reporting',
    not_found: 'a custom Metric that is missing, another Sub-account\'s, or over a field the Role hides; a client id outside reach',
    invalid_input:
      'fields[].path "metric": no such registered Metric; "period": a custom period that ends before it starts (the message says the period is not valid); "breakdowns" or "filter": a field the Metric does not allow or the Role hides (the message lists the allowed ones), a status that does not exist (the message lists the statuses), or an id the Sub-account does not hold (the message says it is not found); "model": not first or latest (the message lists both); "dateBy": not one the Metric offers',
  },
});

export const MetricInfo = z.object({
  key: MetricKey,
  name: z.string(),
  module: z.string(),
  unit: z.enum(['count', 'money', 'seconds', 'ratio']),
  exact: z.boolean(),
  breakdowns: z.array(z.string()),
  filters: z.array(z.string()),
  dateBy: z.array(z.string()),
  riseIsGood: z.boolean(),
});

export const MetricList = contract({
  name: 'metrics.list',
  input: z.object({ module: z.string().optional() }),
  output: z.object({ metrics: z.array(z.lazy(() => MetricInfo.extend({ custom: CustomMetric.nullable() }))) }),
  errors: { forbidden: 'no view in Reporting' },
});

export const RecordBehind = z.object({ kind: RecordKind, id: Id, name: z.string() });

export const MetricRecords = contract({
  name: 'metrics.records',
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
  output: z.object({ records: z.array(RecordBehind), count: z.number().int(), cursor: z.string().nullable() }),
  errors: {
    forbidden: 'no view in Reporting',
    not_found: 'the dashboard or widget is missing, another Sub-account\'s, or not shared with the caller',
    invalid_input: 'fields[].path "widgetId": a widget with no figure (text, image, embed); "metric": neither a widget nor a Metric given',
  },
});

export const Formula = z.object({ op: z.enum(['ratio', 'sum', 'difference', 'product']), metrics: z.tuple([MetricKey, MetricKey]) });

export const CustomMetric = z.object({
  id: Id,
  key: MetricKey,
  name: z.string(),
  kind: z.enum(['count', 'sum', 'formula']),
  over: z.string().nullable(),
  field: z.string().nullable(),
  filter: Filter.nullable(),
  dateBy: z.string().nullable(),
  formula: Formula.nullable(),
  version: z.number().int(),
  rebuild: z.object({ status: z.enum(['queued', 'running', 'done']), version: z.number().int() }),
  deletedAt: Instant.nullable(),
});

const CustomValues = {
  name: z.string().trim().min(1),
  kind: z.enum(['count', 'sum', 'formula']),
  over: z.string().optional(),
  field: z.string().optional(),
  filter: Filter.optional(),
  dateBy: z.string().optional(),
  formula: Formula.optional(),
};

export const CustomMetricCreate = contract({
  name: 'metrics.custom.create',
  input: z.object(CustomValues),
  output: CustomMetric,
  errors: {
    forbidden: 'no manage-settings in Reporting',
    invalid_input:
      'fields[].path "field": not a number or money field of `over`, or hidden; "filter": an unknown field; "formula": names an unknown Metric, or itself (the message says a Metric cannot refer to itself)',
  },
});

export const CustomMetricUpdate = contract({
  name: 'metrics.custom.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    field: z.string().optional(),
    filter: Filter.nullable().optional(),
    dateBy: z.string().optional(),
    formula: Formula.optional(),
  }),
  output: CustomMetric,
  errors: {
    forbidden: 'no manage-settings in Reporting',
    not_found: 'missing, another Sub-account\'s, or hidden',
    invalid_input: 'as metrics.custom.create; "formula": refers to itself (the message says a Metric cannot refer to itself); "version": a conflict',
  },
});

export const CustomMetricDelete = contract({
  name: 'metrics.custom.delete',
  input: z.object({ id: Id }),
  output: CustomMetric,
  errors: {
    forbidden: 'no manage-settings in Reporting',
    not_found: 'missing, another Sub-account\'s, or hidden',
    invalid_input: 'fields[].path "id": a dashboard or report uses it (the message names each one)',
  },
});

export const WidgetType = z.enum(['number', 'line', 'bar', 'pie', 'funnel', 'table', 'heading', 'text', 'image', 'embed', 'upcoming-bookings', 'unread-conversations', 'my-tasks']);

export const Layout = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1).max(12), h: z.number().int().min(1) });

export const Widget = z.object({
  id: Id,
  type: WidgetType,
  title: z.string().nullable(),
  metric: MetricKey.nullable(),
  period: Period.nullable(),
  compare: z.boolean(),
  breakdowns: z.array(z.string()),
  filter: Filter.nullable(),
  riseIsGood: z.boolean(),
  columns: z.array(z.string()),
  text: z.string().nullable(),
  imageFileId: Id.nullable(),
  embed: z.object({ url: z.url() }).nullable(),
  layout: Layout,
});

export const WidgetInput = z.object({
  id: Id.optional(),
  type: WidgetType,
  title: z.string().optional(),
  metric: MetricKey.optional(),
  period: Period.optional(),
  compare: z.boolean().optional(),
  breakdowns: z.array(z.string()).optional(),
  filter: Filter.optional(),
  riseIsGood: z.boolean().optional(),
  columns: z.array(z.string()).optional(),
  text: z.string().optional(),
  imageFileId: Id.optional(),
  embed: z.object({ url: z.string() }).optional(),
  layout: Layout.optional(),
});

export const Share = z.object({ userId: Id.optional(), roleId: Id.optional(), access: z.enum(['view', 'edit']) });

export const Theme = z.object({
  accent: z.string(),
  font: z.string(),
  fromBrand: z.boolean(),
});

export const Dashboard = z.object({
  id: Id,
  name: z.string(),
  version: z.number().int(),
  ownerId: Id.nullable(),
  widgets: z.array(Widget),
  shares: z.array(Share),
  wholeSubAccount: z.enum(['view', 'edit']).nullable(),
  access: z.enum(['owner', 'edit', 'view']),
  theme: Theme,
  embeds: z.object({ passIdentity: z.boolean(), hosts: z.array(z.string()) }),
  templateId: Id.nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const DashboardCreate = contract({
  name: 'dashboards.create',
  input: z.object({ name: z.string().trim().min(1), widgets: z.array(WidgetInput).optional() }),
  output: Dashboard,
  errors: {
    forbidden: 'no create in Reporting',
    invalid_input: 'fields[].path "widgets.<n>.metric": no such Metric (the message names it); "widgets.<n>.embed.url": not https (the message says only https pages can be embedded)',
  },
});

export const DashboardUpdate = contract({
  name: 'dashboards.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    widgets: z.array(WidgetInput).optional(),
  }),
  output: Dashboard,
  errors: {
    forbidden: 'no edit in Reporting, or the caller may only view this dashboard (the message says so)',
    not_found: 'missing, another Sub-account\'s, or not shared with the caller',
    invalid_input: 'fields[].path "version": a conflict, the message quoting the newer change; "widgets.<n>.metric": no such Metric (the message names it)',
  },
});

export const DashboardDelete = contract({
  name: 'dashboards.delete',
  input: z.object({ id: Id }),
  output: Dashboard,
  errors: { forbidden: 'no delete in Reporting, or not the creator or an Admin', not_found: 'missing or not shared with the caller' },
});

export const QuickFilters = z.object({ ownerId: Id.optional(), source: z.string().optional(), calendarId: Id.optional() });

export const WidgetFigure = z.object({
  widgetId: Id,
  state: z.enum(['ok', 'broken', 'missing-metric', 'static']),
  problem: z.string().nullable(),
  result: MetricResult.nullable(),
  good: z.boolean().nullable(),
  embed: z
    .object({
      src: z.url(),
      sandbox: z.string(),
      passed: z.object({ userId: Id, userName: z.string(), subAccountId: Id, subAccountName: z.string() }).nullable(),
    })
    .nullable(),
});

export const DashboardGet = contract({
  name: 'dashboards.get',
  input: z.object({
    id: Id.optional(),
    period: jsonParam(Period).optional(),
    timeZone: TimeZone.optional(),
    quick: jsonParam(QuickFilters).optional(),
  }),
  output: z.object({ dashboard: Dashboard, figures: z.array(WidgetFigure) }),
  errors: {
    forbidden: 'no view in Reporting',
    not_found: 'the id given is missing, another Sub-account\'s, or not shared with the caller',
    invalid_input: 'fields[].path "period": a custom period that ends before it starts (the message says the period is not valid); "quick.ownerId": not a User of the Sub-account',
  },
});

export const DashboardPreview = contract({
  name: 'dashboards.preview',
  input: z.object({
    widgets: listParam(jsonParam(WidgetInput)),
    period: jsonParam(Period).optional(),
    timeZone: TimeZone.optional(),
    quick: jsonParam(QuickFilters).optional(),
  }),
  output: z.object({ widgets: z.array(Widget), figures: z.array(WidgetFigure) }),
  errors: { forbidden: 'no view in Reporting', invalid_input: 'fields[].path "widgets.<n>.metric": no such Metric; "period": a period that ends before it starts' },
});

export const DashboardList = contract({
  name: 'dashboards.list',
  input: z.object({}),
  output: z.object({
    dashboards: z.array(z.object({ id: Id, name: z.string(), access: z.enum(['owner', 'edit', 'view']), pinned: z.boolean(), isDefault: z.boolean() })),
  }),
  errors: { forbidden: 'no view in Reporting' },
});

export const WidgetAdd = contract({
  name: 'dashboards.widgets.add',
  input: z.object({ dashboardId: Id, version: z.number().int().optional(), widget: WidgetInput }),
  output: Dashboard,
  errors: {
    forbidden: 'no edit in Reporting, or view-only access to the dashboard',
    not_found: 'the dashboard is missing, another Sub-account\'s, or not shared with the caller',
    invalid_input: 'fields[].path "widget.metric": no such Metric (the message names it); "widget.embed.url": not https (the message says only https pages can be embedded); "widget.filter" or "widget.breakdowns": as metrics.query',
  },
});

export const WidgetUpdate = contract({
  name: 'dashboards.widgets.update',
  input: z.object({
    dashboardId: Id,
    widgetId: Id,
    version: z.number().int().optional(),
    title: z.string().optional(),
    metric: MetricKey.optional(),
    period: Period.nullable().optional(),
    compare: z.boolean().optional(),
    breakdowns: z.array(z.string()).optional(),
    filter: Filter.nullable().optional(),
    riseIsGood: z.boolean().optional(),
    columns: z.array(z.string()).optional(),
    layout: Layout.optional(),
    moveTo: z.number().int().min(0).optional(),
  }),
  output: Dashboard,
  errors: {
    forbidden: 'no edit in Reporting, or view-only access (the message says the caller may only view it)',
    not_found: 'the dashboard or widget is missing, another Sub-account\'s, or not shared with the caller',
    invalid_input: 'as dashboards.widgets.add; "version": a conflict',
  },
});

export const DashboardShare = contract({
  name: 'dashboards.share',
  input: z.object({
    id: Id,
    shares: z.array(Share).optional(),
    wholeSubAccount: z.enum(['view', 'edit']).nullable().optional(),
  }),
  output: Dashboard,
  errors: {
    forbidden: 'not the creator or an Admin (the message says only the creator and Admins change sharing)',
    not_found: 'the dashboard is missing or not shared with the caller',
    invalid_input: 'fields[].path "shares.<n>.userId": a User who does not reach the Sub-account (the message says unknown User); "shares.<n>.roleId": no such Role',
  },
});

export const DefaultSet = contract({
  name: 'dashboards.default.set',
  input: z.object({
    id: Id.nullable(),
    scope: z.enum(['me', 'sub-account']).default('me'),
    pinned: z.array(Id).optional(),
  }),
  output: z.object({ scope: z.enum(['me', 'sub-account']), dashboardId: Id.nullable(), pinned: z.array(Id) }),
  errors: {
    forbidden: 'scope sub-account by anyone but an Admin',
    not_found: 'a dashboard the caller may not open',
    invalid_input: 'fields[].path "id": a Sub-account default that is not shared with the whole Sub-account',
  },
});

export const ThemeUpdate = contract({
  name: 'dashboards.theme.update',
  input: z.object({ id: Id, accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), font: z.string().optional(), reset: z.boolean().optional() }),
  output: Dashboard,
  errors: { forbidden: 'no manage-settings in Reporting', not_found: 'missing or another Sub-account\'s' },
});

export const EmbedSettingsUpdate = contract({
  name: 'dashboards.embeds.settings.update',
  input: z.object({ id: Id, passIdentity: z.boolean().optional(), hosts: z.array(z.string()).optional() }),
  output: z.object({ id: Id, passIdentity: z.boolean(), hosts: z.array(z.string()) }),
  errors: { forbidden: 'no manage-settings in Reporting', not_found: 'the dashboard is missing or another Sub-account\'s' },
});

export const DashboardCopy = contract({
  name: 'dashboards.copy',
  input: z.object({ id: Id, toClientIds: z.array(Id).min(1) }),
  output: z.object({ copies: z.array(z.object({ clientId: Id, dashboardId: Id, missingMetrics: z.array(z.string()) })) }),
  errors: { forbidden: 'no create in Reporting in a receiving Sub-account', not_found: 'the dashboard, or a Sub-account outside the caller\'s reach' },
});

export const Template = z.object({
  id: Id,
  name: z.string(),
  accountId: Id,
  widgets: z.array(Widget),
  customMetrics: z.array(z.object({ key: MetricKey, name: z.string() })),
});

export const TemplateCreate = contract({
  name: 'dashboard-templates.create',
  input: z.object({ dashboardId: Id, name: z.string().trim().min(1) }),
  output: Template,
  errors: { forbidden: 'no create in Reporting', not_found: 'the dashboard is missing or not shared with the caller' },
});

export const LIBRARY = ['monthly-summary', 'weekly-calls', 'appointments', 'attribution'] as const;

export const Section = z.object({
  id: Id,
  kind: z.enum(['figure', 'heading', 'text']),
  title: z.string().nullable(),
  widget: Widget.nullable(),
  text: z.string().nullable(),
});

export const SectionInput = z.object({ id: Id.optional(), kind: z.enum(['figure', 'heading', 'text']), title: z.string().optional(), widget: WidgetInput.optional(), text: z.string().optional() });

export const Report = z.object({
  id: Id,
  name: z.string(),
  version: z.number().int(),
  ownerId: Id.nullable(),
  sections: z.array(Section),
  period: Period,
  compare: z.boolean(),
  shares: z.array(Share),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const ReportGet = contract({
  name: 'reports.get',
  input: z.object({ id: Id }),
  output: Report.extend({ access: z.enum(['owner', 'edit', 'view']) }),
  errors: { not_found: 'missing, in another Sub-account, not shared with the caller, or in the trash' },
});

export const ReportCreate = contract({
  name: 'reports.create',
  input: z.object({
    name: z.string().trim().min(1),
    library: z.enum(LIBRARY).optional(),
    templateId: Id.optional(),
    dashboardId: Id.optional(),
    sections: z.array(SectionInput).optional(),
    period: Period.optional(),
    compare: z.boolean().optional(),
    shares: z.array(Share).optional(),
  }),
  output: Report,
  errors: {
    forbidden: 'no create in Reporting',
    not_found: 'the template or dashboard is missing or not the caller\'s to read',
    invalid_input: 'fields[].path "library": not in the library (the message lists it)',
  },
});

export const ReportUpdate = contract({
  name: 'reports.update',
  input: z.object({
    id: Id,
    version: z.number().int().optional(),
    name: z.string().trim().min(1).optional(),
    sections: z.array(SectionInput).optional(),
    period: Period.optional(),
    compare: z.boolean().optional(),
    shares: z.array(Share).optional(),
  }),
  output: Report,
  errors: { forbidden: 'no edit in Reporting, or view-only access', not_found: 'missing, another Sub-account\'s, or not shared', invalid_input: 'fields[].path "version": a conflict' },
});

export const SectionResult = z.object({
  sectionId: Id,
  title: z.string().nullable(),
  state: z.enum(['ok', 'broken', 'missing-metric', 'static']),
  problem: z.string().nullable(),
  result: MetricResult.nullable(),
});

export const ReportRun = contract({
  name: 'reports.run',
  input: z.object({
    id: Id,
    period: jsonParam(Period).optional(),
    timeZone: TimeZone.optional(),
    clientIds: listParam(Id).optional(),
  }),
  output: z.object({
    reportId: Id,
    name: z.string(),
    period: z.object({ from: Instant, to: Instant }),
    sections: z.array(SectionResult),
    clients: z.array(z.object({ clientId: Id, sections: z.array(SectionResult) })),
  }),
  errors: { forbidden: 'no view in Reporting', not_found: 'missing, another Sub-account\'s, not shared with the caller, or a client outside reach' },
});

export const ExportKind = z.enum(['figures', 'records']);

export const ReportExport = contract({
  name: 'reports.export',
  input: z.object({
    format: z.enum(['pdf', 'csv']),
    reportId: Id.optional(),
    dashboardId: Id.optional(),
    widgetId: Id.optional(),
    period: Period.optional(),
  }),
  output: z.object({
    id: Id,
    format: z.enum(['pdf', 'csv']),
    kind: ExportKind,
    fileId: Id,
    rows: z.number().int().nullable(),
    figures: z.array(z.object({ widgetId: Id.nullable(), sectionId: Id.nullable(), total: Figure })),
  }),
  errors: {
    forbidden: 'no export in Reporting',
    not_found: 'the report, dashboard or widget is missing or not shared with the caller',
    approval_required: 'an internal agent exporting Records (a records export); never for figures only',
    invalid_input: 'fields[].path "reportId": neither a report nor a dashboard given; "format": csv for a widget with no rows',
  },
});

export const Recipients = z.object({ userIds: z.array(Id).default([]), emails: z.array(EmailAddress).default([]) });

export const Schedule = z.object({
  id: Id,
  reportId: Id,
  rule: Recurrence,
  recipients: Recipients,
  clients: z.array(z.object({ clientId: Id, recipients: Recipients })).nullable(),
  clientIds: z.array(Id).nullable(),
  status: z.enum(['active', 'paused', 'needs-owner', 'awaiting-approval']),
  requesterId: Id.nullable(),
  unsubscribed: z.array(z.string()),
  nextRunAt: Instant.nullable(),
});

export const ScheduleCreate = contract({
  name: 'reports.schedules.create',
  input: z.object({
    reportId: Id.optional(),
    dashboardId: Id.optional(),
    rule: Recurrence,
    recipients: Recipients.optional(),
    clients: z.array(z.object({ clientId: Id, recipients: Recipients })).optional(),
    clientIds: z.array(Id).optional(),
  }),
  output: Schedule,
  errors: {
    forbidden: 'no create in Reporting; no view in Reporting in a Sub-account of clientIds',
    not_found: 'the report or dashboard is missing or not shared; a client outside the caller\'s reach',
    approval_required: 'an internal agent sending to several outside addresses or to several Sub-accounts; the approval\'s count is the number of recipients',
    invalid_input: 'fields[].path "recipients.userIds.<n>": not a User of the Sub-account; "rule": not a valid repeat; "clientIds": given in a Sub-account, or with clients',
  },
});

export const ScheduleList = contract({
  name: 'reports.schedules.list',
  input: z.object({ reportId: Id.optional() }),
  output: z.object({ schedules: z.array(Schedule.extend({ access: z.enum(['owner', 'edit', 'view']) })) }),
  errors: { forbidden: 'no view in Reporting' },
});

export const ScheduleUpdate = contract({
  name: 'reports.schedules.update',
  input: z.object({
    id: Id,
    rule: Recurrence.optional(),
    recipients: Recipients.optional(),
    clients: z.array(z.object({ clientId: Id, recipients: Recipients })).optional(),
    clientIds: z.array(Id).optional(),
    paused: z.boolean().optional(),
    takeOver: z.boolean().optional(),
  }),
  output: Schedule,
  errors: { forbidden: 'no edit in Reporting, or taking over without being an Admin', not_found: 'missing or another Sub-account\'s' },
});

export const ScheduleDelete = contract({
  name: 'reports.schedules.delete',
  input: z.object({ id: Id }),
  output: Schedule,
  errors: { forbidden: 'no delete in Reporting', not_found: 'missing or another Sub-account\'s' },
});

export const ScheduleRunsList = contract({
  name: 'reports.schedules.runs.list',
  input: z.object({ id: Id, limit: z.number().int().min(1).max(100).optional() }),
  output: z.object({
    runs: z.array(
      z.object({
        dueAt: Instant,
        outcome: z.enum(['sent', 'skipped']),
        sent: z.number().int(),
        reason: z.string().nullable(),
        clients: z.array(z.object({ clientId: Id, outcome: z.enum(['sent', 'skipped']), sent: z.number().int(), reason: z.string().nullable() })),
      }),
    ),
  }),
  errors: { not_found: "missing, another place's, or its report not shared with the caller" },
});

export const Touch = z.object({
  at: Instant,
  source: z.string(),
  via: z.enum(['visit', 'form', 'calendar', 'call', 'chat', 'manual', 'api', 'import']),
  page: z.string().nullable(),
  referrer: z.string().nullable(),
  utm: z.object({ source: z.string().nullable(), medium: z.string().nullable(), campaign: z.string().nullable(), term: z.string().nullable(), content: z.string().nullable() }),
  clickId: z.string().nullable(),
  throughId: Id.nullable(),
});

export const AttributionGet = contract({
  name: 'attribution.get',
  input: z.object({ contactId: Id }),
  output: z.object({ contactId: Id, first: Touch.nullable(), latest: Touch.nullable(), touches: z.array(Touch) }),
  errors: { forbidden: 'no view in Reporting', not_found: 'the Contact is missing or hidden from the caller' },
});

export const REPORTING_CONTRACTS = [
  MetricQuery, MetricList, MetricRecords, CustomMetricCreate, CustomMetricUpdate, CustomMetricDelete,
  DashboardCreate, DashboardUpdate, DashboardDelete, DashboardGet, DashboardPreview, DashboardList, WidgetAdd, WidgetUpdate, DashboardShare, DefaultSet, ThemeUpdate,
  EmbedSettingsUpdate, DashboardCopy, TemplateCreate, ReportCreate, ReportUpdate, ReportRun, ReportExport, ScheduleCreate, ScheduleUpdate,
  ScheduleDelete, ScheduleList, ScheduleRunsList, ReportGet, AttributionGet, SourceAssign, SourceUpdate,
];
