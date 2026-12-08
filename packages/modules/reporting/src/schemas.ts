// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id } from '@mados/record-core';
import * as z from 'zod';
import { BoundedLocalDate, BoundedOffsetInstant, isNamedTimeZone } from '@mados/shared/local-time';

export const Instant = BoundedOffsetInstant;
export const LocalDate = BoundedLocalDate;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });

export const TimeZone = z.string().refine(isNamedTimeZone, 'a named IANA time zone, such as Europe/London');

export const MetricKey = z.string().max(80).regex(/^[a-z][a-z0-9-]*(?:[.:][a-z0-9-]+)+$/, 'a registered Metric key such as contacts.new, or custom:<id>');

export const PRESETS = ['today', 'yesterday', 'this-week', 'last-week', 'this-month', 'last-month', 'last-7-days', 'last-30-days', 'last-90-days', 'this-year', 'last-12-months'] as const;
export const MODELS = ['first', 'latest'] as const;

export const Period = z.union([z.object({ preset: z.enum(PRESETS) }), z.object({ from: Instant, to: Instant })]);
export type Period = z.infer<typeof Period>;

export const COMPARES = ['previous-period', 'previous-year'] as const;
export const Compare = z.enum(COMPARES);
export type Compare = z.infer<typeof Compare>;

export const Unit = z.enum(['count', 'money', 'seconds', 'ratio']);
export type Unit = z.infer<typeof Unit>;

export const Figure = z.object({ value: z.number().nullable(), currency: Currency.nullable(), byCurrency: z.array(Money) });
export type Figure = z.infer<typeof Figure>;

const Span = z.object({ from: Instant, to: Instant });

export const MetricResult = z.object({
  metric: MetricKey,
  period: Span,
  timeZone: TimeZone,
  unit: Unit,
  exact: z.boolean(),
  total: Figure,
  previous: z
    .object({
      compare: Compare,
      period: Span,
      total: Figure,
      series: z.array(Figure.extend({ date: LocalDate })),
      change: z.number().nullable(),
      trend: z.enum(['up', 'down', 'flat']),
    })
    .nullable(),
  rows: z.array(Figure.extend({ key: z.record(z.string(), z.string().nullable()) })),
  series: z.array(Figure.extend({ date: LocalDate })),
  gaps: z.array(z.object({ from: LocalDate, to: LocalDate, reason: z.string() })),
});
export type MetricResult = z.infer<typeof MetricResult>;

export const Formula = z.object({ op: z.enum(['ratio', 'sum', 'difference', 'product']), metrics: z.tuple([MetricKey, MetricKey]) });
export type Formula = z.infer<typeof Formula>;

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

export const MetricInfo = z.object({
  key: MetricKey,
  name: z.string(),
  module: z.string(),
  unit: Unit,
  exact: z.boolean(),
  breakdowns: z.array(z.string()),
  filters: z.array(z.string()),
  dateBy: z.array(z.string()),
  riseIsGood: z.boolean(),
  breakdownNames: z.record(z.string(), z.string()),
  noneNames: z.record(z.string(), z.string()),
});

export const WidgetType = z.enum(['number', 'line', 'bar', 'pie', 'funnel', 'table', 'heatmap', 'heading', 'text', 'image', 'embed', 'upcoming-bookings', 'unread-conversations', 'my-tasks']);
export type WidgetType = z.infer<typeof WidgetType>;

export const Layout = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1).max(12), h: z.number().int().min(1) });
export type Layout = z.infer<typeof Layout>;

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
export type Widget = z.infer<typeof Widget>;

export const WidgetInput = z.object({
  id: Id.optional().describe('Keeps an existing widget when given in dashboards.update.'),
  type: WidgetType,
  title: z.string().max(200).optional(),
  metric: MetricKey.optional(),
  period: Period.optional(),
  compare: z.boolean().optional(),
  breakdowns: z.array(z.string()).max(3).optional(),
  filter: Filter.optional(),
  riseIsGood: z.boolean().optional(),
  columns: z.array(z.string()).max(50).optional(),
  text: z.string().max(20_000).optional(),
  imageFileId: Id.optional(),
  embed: z.object({ url: z.string() }).optional(),
  layout: Layout.optional().describe('Absent: placed after the last widget.'),
});
export type WidgetInput = z.infer<typeof WidgetInput>;

export const Access = z.enum(['view', 'edit']);
export const Share = z.object({ userId: Id.optional(), roleId: Id.optional(), access: Access });
export type Share = z.infer<typeof Share>;

export const Theme = z.object({ accent: z.string(), font: z.string(), fromBrand: z.boolean() });
export type Theme = z.infer<typeof Theme>;

export const Dashboard = z.object({
  id: Id,
  name: z.string(),
  version: z.number().int(),
  ownerId: Id.nullable(),
  widgets: z.array(Widget),
  shares: z.array(Share),
  wholeSubAccount: Access.nullable(),
  access: z.enum(['owner', 'edit', 'view']),
  theme: Theme,
  embeds: z.object({ passIdentity: z.boolean(), hosts: z.array(z.string()) }),
  templateId: Id.nullable(),
  createdAt: Instant,
  deletedAt: Instant.nullable(),
});

export const QuickFilters = z.object({ ownerId: Id.optional(), source: z.string().optional(), calendarId: Id.optional() });
export type QuickFilters = z.infer<typeof QuickFilters>;

export const FigureState = z.enum(['ok', 'broken', 'missing-metric', 'static']);

export const WidgetFigure = z.object({
  widgetId: Id,
  state: FigureState,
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
export type WidgetFigure = z.infer<typeof WidgetFigure>;

export const Template = z.object({
  id: Id,
  name: z.string(),
  accountId: Id,
  widgets: z.array(Widget),
  customMetrics: z.array(z.object({ key: MetricKey, name: z.string() })),
});

export const LIBRARY = ['monthly-summary', 'weekly-calls', 'appointments', 'attribution', 'staff', 'meta-ads', 'google-ads'] as const;

export const Section = z.object({
  id: Id,
  kind: z.enum(['figure', 'heading', 'text']),
  title: z.string().nullable(),
  widget: Widget.nullable(),
  text: z.string().nullable(),
});
export type Section = z.infer<typeof Section>;

export const SectionInput = z.object({
  id: Id.optional(),
  kind: z.enum(['figure', 'heading', 'text']),
  title: z.string().max(200).optional(),
  widget: WidgetInput.optional(),
  text: z.string().max(20_000).optional(),
});
export type SectionInput = z.infer<typeof SectionInput>;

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

export const SectionResult = z.object({
  sectionId: Id,
  title: z.string().nullable(),
  state: FigureState,
  problem: z.string().nullable(),
  result: MetricResult.nullable(),
});
export type SectionResult = z.infer<typeof SectionResult>;

export const EmailAddress = z.email().transform((value) => value.toLowerCase());
export const Recurrence = z.object({
  rule: z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[^;]+)*$/),
  timeZone: TimeZone,
  startsOn: LocalDate,
  startsAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
});
export type Recurrence = z.infer<typeof Recurrence>;

export const Recipients = z.object({ userIds: z.array(Id).max(100).default([]), emails: z.array(EmailAddress).max(100).default([]), admins: z.boolean().optional() });
export type Recipients = z.infer<typeof Recipients>;
export const ClientRecipients = z.array(z.object({ clientId: Id, recipients: Recipients })).max(1000);
export const RollupClients = z.array(Id).max(1000);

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

export const Touch = z.object({
  at: Instant,
  source: z.string(),
  via: z.enum(['visit', 'form', 'calendar', 'call', 'chat', 'manual', 'api', 'import']),
  page: z.string().nullable(),
  referrer: z.string().nullable(),
  utm: z.object({ source: z.string().nullable(), medium: z.string().nullable(), campaign: z.string().nullable(), term: z.string().nullable(), content: z.string().nullable() }),
  clickId: z.string().nullable(),
  clickKind: z.enum(['gclid', 'fbclid', 'msclkid', 'ttclid']).nullable(),
  throughId: Id.nullable(),
});
