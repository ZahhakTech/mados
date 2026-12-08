// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isLocalDate, type LocalDate } from '@mados/shared/local-time';
import type { Unit } from './schemas.ts';

export const CALL_STATUSES = ['answered', 'voicemail', 'missed', 'busy', 'failed', 'blocked'] as const;
export const BOOKING_STATUSES = ['booked', 'confirmed', 'showed', 'no-show', 'cancelled'] as const;

export interface RecordSource {
  type: 'records';
  kind: string;
  sum?: string;
  filter?: unknown;
  aliases?: Readonly<Record<string, string>>;
  latest?: Readonly<Record<string, string>>;
  empty?: readonly string[];
  touchFields?: Readonly<Record<string, string>>;
  customFields: boolean;
}

export interface FactOf {
  id: string;
  at?: string;
  on?: LocalDate;
  atOther?: string | null;
  value?: number;
  currency?: string | null;
  contactId?: string | null;
  dims?: Readonly<Record<string, string | number | boolean | null>>;
  deleted?: boolean;
}

export interface Projection {
  event: string;
  fact: string;
  project(data: Readonly<Record<string, unknown>>, event: { at: string }): FactOf | null;
}

export interface FactSource {
  type: 'facts';
  fact: string;
  measure: { count: true } | { sum: string } | { distinct: string } | { ratio: { field: string; is: string } };
  siteTotals?: true;
  where?: Readonly<Record<string, string | boolean>>;
  contactFields?: Readonly<Record<string, string>>;
  latest?: Readonly<Record<string, string>>;
  record?: { kind: string; sum?: string; fields?: readonly string[] };
  ads?: true;
}

export interface FormulaSource {
  type: 'formula';
  op: 'ratio' | 'sum' | 'difference' | 'product';
  metrics: readonly [string, string];
  scale?: number;
}

export interface Ref {
  word: string;
  tool: string;
  input(id: string): Record<string, unknown>;
  holds?(data: unknown, id: string): boolean;
}

export interface GapSource {
  tool: string;
  input: Record<string, unknown>;
  field: string;
  stopped(data: unknown): { id: string; since: string | null; reason: string }[];
}

const AD_GAPS: GapSource = {
  tool: 'ad-accounts.list',
  input: {},
  field: 'adAccountId',
  stopped: (data) =>
    ((data as { adAccounts?: { id: string; name: string; status: string; statusReason: string | null; syncedAt: string | null }[] }).adAccounts ?? [])
      .filter((a) => a.status !== 'connected')
      .map((a) => ({
        id: a.id,
        since: a.syncedAt,
        reason: `${a.name} ${a.status === 'disconnected' ? 'was disconnected' : 'lost its connection and needs to reconnect'}${a.statusReason ? ` (${a.statusReason.replace(/[.\s]+$/, '')})` : ''}, so its figures stop at its last sync. Reconnect it to fill in these days.`,
      })),
};

const NUMBER_REF: Ref = {
  word: 'number',
  tool: 'phone-numbers.list',
  input: () => ({ includeReleased: true }),
  holds: (data, id) => ((data as { numbers?: { id: string }[] }).numbers ?? []).some((n) => n.id === id),
};
const CALENDAR_REF: Ref = { word: 'Calendar', tool: 'calendars.get', input: (id) => ({ id }) };
const PIPELINE_REF: Ref = { word: 'pipeline', tool: 'pipelines.get', input: (id) => ({ id }) };
const CONTACT_REF: Ref = { word: 'Contact', tool: 'contacts.get', input: (id) => ({ id }) };
const PAGE_REF: Ref = { word: 'page', tool: 'sites.pages.get', input: (id) => ({ id }) };
const FUNNEL_REF: Ref = { word: 'funnel', tool: 'sites.projects.get', input: (id) => ({ id }), holds: (data) => (data as { type?: string }).type === 'funnel' };
const SITE_REFS = { pageId: PAGE_REF, funnelId: FUNNEL_REF };
const SITE_VALUES = { version: ['a', 'b'] };

export interface MetricDefinition {
  key: string;
  name: string;
  module: string;
  views?: readonly string[];
  unit: Unit;
  exact: boolean;
  riseIsGood: boolean;
  breakdowns: readonly string[];
  filters: readonly string[];
  dateBy: readonly string[];
  values?: Readonly<Record<string, readonly string[]>>;
  breakdownNames?: Readonly<Record<string, string>>;
  noneNames?: Readonly<Record<string, string>>;
  refs?: Readonly<Record<string, Ref>>;
  sourceModel?: { first: string; latest: string };
  source: RecordSource | FactSource | FormulaSource;
  projections?: readonly Projection[];
  gaps?: GapSource;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

const CALL_PROJECTIONS: Projection[] = ['calls.ended', 'calls.updated'].map((event) => ({
  event,
  fact: 'call',
  project(d) {
    const id = str(d['callId']);
    const at = str(d['startedAt']);
    if (!id || !at) return null;
    return {
      id,
      at,
      contactId: str(d['contactId']),
      dims: {
        direction: str(d['direction']),
        status: str(d['status']),
        source: str(d['source']),
        numberId: str(d['numberId']),
        userId: str(d['userId']),
        contactId: str(d['contactId']),
        talkSeconds: num(d['talkSeconds']) ?? 0,
        firstCall: d['firstCall'] === true,
      },
    };
  },
}));

const BOOKING_NAMES = { breakdownNames: { status: 'Status', calendarId: 'Calendar', userId: 'Team member', source: 'Source', weekday: 'Weekday' }, noneNames: { source: 'Other' } } as const;

const BOOKING_PROJECTIONS: Projection[] = ['calendars.booking.saved', 'calendars.booking.deleted'].map((event) => ({
  event,
  fact: 'booking',
  project(d) {
    const id = str(d['bookingId']);
    const at = str(d['bookedAt']);
    if (!id || !at) return null;
    return {
      id,
      at,
      atOther: str(d['startsAt']),
      contactId: str(d['contactId']),
      deleted: event.endsWith('.deleted') || str(d['status']) === null || str(d['status']) === 'held',
      dims: {
        status: str(d['status']),
        calendarId: str(d['calendarId']),
        userId: str(d['userId']),
        source: str(d['source']),
        decided: str(d['status']) === 'showed' || str(d['status']) === 'no-show',
        rescheduled: (num(d['reschedules']) ?? 0) > 0,
      },
    };
  },
}));

const PAYMENT_PROJECTIONS: Projection[] = [
  {
    event: 'payments.payment.succeeded',
    fact: 'payment',
    project(d, { at }) {
      const id = str(d['paymentId']);
      if (!id) return null;
      const dims = 'opportunityId' in d ? { opportunityId: str(d['opportunityId']) } : {};
      return { id, at: str(d['paidAt']) ?? at, value: num(d['amountMicros']) ?? 0, currency: str(d['currency']), contactId: str(d['contactId']), dims };
    },
  },
];

const REFUND_PROJECTIONS: Projection[] = [
  {
    event: 'payments.refund.made',
    fact: 'refund',
    project(d, { at }) {
      const id = str(d['refundId']);
      if (!id) return null;
      return { id, at, value: num(d['amount']) ?? 0, currency: str(d['currency']), contactId: str(d['contactId']), dims: {} };
    },
  },
];

const MESSAGE_PROJECTIONS: Projection[] = [
  ['conversations.message.received', 'inbound'],
  ['conversations.message.sent', 'outbound'],
].map(([event, direction]) => ({
  event: event as string,
  fact: 'message',
  project(d, { at }) {
    const id = str(d['messageId']);
    if (!id) return null;
    const stopped = direction === 'outbound' && (d['status'] === 'blocked' || d['status'] === 'failed');
    return { id, at: str(d['at']) ?? at, contactId: str(d['contactId']), deleted: stopped, dims: { direction: direction as string, channel: str(d['channel']) } };
  },
}));

export const WORKFLOW_STATUSES = ['draft', 'published', 'paused', 'unpublished'] as const;

const WORKFLOW_PROJECTIONS: Projection[] = [
  {
    event: 'workflows.workflow.saved',
    fact: 'workflow',
    project(d, { at }) {
      const id = str(d['workflowId']);
      if (!id) return null;
      return { id, at: str(d['createdAt']) ?? at, deleted: d['deleted'] === true, dims: { status: str(d['status']) } };
    },
  },
];

const ENROLLMENT_PROJECTIONS: Projection[] = [
  {
    event: 'workflows.enrollment.started',
    fact: 'workflow-enrollment',
    project(d, { at }) {
      const id = str(d['enrollmentId']);
      if (!id) return null;
      return { id, at: str(d['at']) ?? at, contactId: str(d['contactId']), dims: { workflowId: str(d['workflowId']), startedBy: str(d['startedBy']), triggerId: str(d['triggerId']) } };
    },
  },
];

const STEP_ERROR_PROJECTIONS: Projection[] = [
  {
    event: 'workflows.step.errored',
    fact: 'workflow-step-error',
    project(d, { at }) {
      const id = str(d['errorId']);
      if (!id) return null;
      return { id, at: str(d['at']) ?? at, dims: { workflowId: str(d['workflowId']), stepId: str(d['stepId']), outcome: str(d['outcome']) } };
    },
  },
];

const TRIGGER_TRY_PROJECTIONS: Projection[] = [
  {
    event: 'workflows.trigger.tried',
    fact: 'workflow-trigger-try',
    project(d, { at }) {
      const id = str(d['tryId']);
      if (!id) return null;
      return { id, at: str(d['at']) ?? at, dims: { workflowId: str(d['workflowId']), triggerId: str(d['triggerId']), triggerKind: str(d['triggerKind']), matched: d['matched'] === true, reason: str(d['reason']) } };
    },
  },
];

const EPOCH_DATE = '1970-01-01' as LocalDate;

function wonFact(
  d: Readonly<Record<string, unknown>>,
  state: { status: unknown; closedOn: unknown; valueMicros: unknown; currency: unknown; pipelineId: unknown },
): FactOf | null {
  const id = str(d['opportunityId']);
  if (!id) return null;
  const date = str(state.closedOn)?.slice(0, 10) ?? '';
  const won = state.status === 'won' && isLocalDate(date);
  return {
    id,
    on: won ? date : EPOCH_DATE,
    value: num(state.valueMicros) ?? 0,
    currency: str(state.currency),
    contactId: str(d['contactId']),
    deleted: !won,
    dims: {
      ownerId: str(d['ownerId']),
      pipelineId: str(state.pipelineId),
      firstSource: str(d['firstSource']) ?? str(d['source']),
      latestSource: str(d['latestSource']) ?? str(d['source']),
    },
  };
}

const WON_PROJECTIONS: Projection[] = [
  {
    event: 'opportunities.won-revenue',
    fact: 'won',
    project(d) {
      const now = typeof d['after'] === 'object' && d['after'] !== null ? (d['after'] as Record<string, unknown>) : null;
      return wonFact(d, { status: now === null ? null : 'won', closedOn: now?.['closedOn'], valueMicros: now?.['amountMicros'], currency: now?.['currency'], pipelineId: now?.['pipelineId'] });
    },
  },
  {
    event: 'opportunities.status.changed',
    fact: 'won',
    project: (d) => wonFact(d, { status: d['status'], closedOn: d['closedOn'], valueMicros: d['valueMicros'], currency: d['currency'], pipelineId: d['pipelineId'] }),
  },
];

function closedFact(d: Readonly<Record<string, unknown>>, state: Readonly<Record<string, unknown>> | null): FactOf | null {
  const id = str(d['opportunityId']);
  if (!id) return null;
  const given = state?.['status'];
  const status = given === 'won' || given === 'lost' ? given : null;
  const date = str(state?.['closedOn'])?.slice(0, 10) ?? '';
  const closed = status !== null && isLocalDate(date);
  return {
    id,
    on: closed ? date : EPOCH_DATE,
    contactId: str(d['contactId']),
    deleted: !closed,
    dims: {
      status: closed ? status : null,
      lostReason: closed && status === 'lost' ? str(state?.['lostReason']) : null,
      pipelineId: str(state?.['pipelineId']),
      ownerId: str(state?.['ownerId']),
    },
  };
}

const CLOSED_PROJECTIONS: Projection[] = [
  {
    event: 'opportunities.closed-changed',
    fact: 'closed',
    project: (d) => closedFact(d, typeof d['after'] === 'object' && d['after'] !== null ? (d['after'] as Record<string, unknown>) : null),
  },
  {
    event: 'opportunities.status.changed',
    fact: 'closed',
    project: (d) => closedFact(d, d),
  },
];

const OPPORTUNITY_DIMS = [
  'pipelineId',
  'stageId',
  'status',
  'source',
  'ownerId',
  'tags',
  'lostReason',
  'expectedCloseDate',
  'closedOn',
  'stageEnteredAt',
  'closeDateSlips',
  'stagesEntered',
];

const OPPORTUNITY_FILTERS = ['pipelineId', 'stageId', 'status', 'source', 'ownerId', 'tags', 'lostReason', 'expectedCloseDate', 'closedOn', 'stageEnteredAt'];

const CLOSED_DIMS = ['ownerId', 'pipelineId'];

const PAGE_PROJECTIONS: Projection[] = [
  {
    event: 'sites.page.viewed',
    fact: 'page-view',
    project(d) {
      const id = str(d['viewId']);
      const at = str(d['at']);
      if (!id || !at || d['crawler'] === true) return null;
      return { id, at, dims: { visitorId: str(d['visitorId']), pageId: str(d['pageId']), funnelId: str(d['funnelId']), step: str(d['step']), version: str(d['version']) } };
    },
  },
  {
    event: 'sites.opt-in',
    fact: 'opt-in',
    project(d) {
      const id = str(d['optInId']);
      const at = str(d['at']);
      if (!id || !at) return null;
      return { id, at, contactId: str(d['contactId']), dims: { visitorId: str(d['visitorId']), pageId: str(d['pageId']), funnelId: str(d['funnelId']), step: str(d['step']), version: str(d['version']) } };
    },
  },
];

export const CLICK_KINDS = ['gclid', 'fbclid', 'msclkid', 'ttclid'] as const;

function campaignDims(touch: unknown): Record<string, string | null> {
  const t = typeof touch === 'object' && touch !== null ? (touch as Record<string, unknown>) : {};
  const utm = typeof t['utm'] === 'object' && t['utm'] !== null ? (t['utm'] as Record<string, unknown>) : {};
  return { source: str(t['source']), utmSource: str(utm['source']), utmMedium: str(utm['medium']), utmCampaign: str(utm['campaign']), utmTerm: str(utm['term']), utmContent: str(utm['content']) };
}

export const TOUCH_FIELDS: Readonly<Record<string, string>> = { utmSource: 'utmSource', utmCampaign: 'utmCampaign' };

const FORM_PROJECTIONS: Projection[] = [
  {
    event: 'sites.form.submitted',
    fact: 'form-submission',
    project(d, event) {
      const id = str(d['submissionId']);
      if (!id) return null;
      const click = typeof d['click'] === 'object' && d['click'] !== null ? (d['click'] as Record<string, unknown>) : null;
      const clickKind = str(click?.['kind']);
      return {
        id,
        at: event.at,
        contactId: str(d['contactId']),
        dims: {
          formId: str(d['formId']),
          kind: str(d['kind']),
          page: str(d['page']),
          clickId: str(click?.['id']),
          clickKind: clickKind !== null && (CLICK_KINDS as readonly string[]).includes(clickKind) ? clickKind : null,
          made: d['contactMade'] === true,
          ...campaignDims(d['touch']),
        },
      };
    },
  },
  {
    event: 'sites.page.viewed',
    fact: 'visit-touch',
    project(d) {
      const id = str(d['viewId']);
      const at = str(d['at']);
      const contactId = str(d['contactId']);
      if (!id || !at || !contactId || d['crawler'] === true || typeof d['touch'] !== 'object' || d['touch'] === null) return null;
      return { id, at, contactId, dims: { page: str(d['url']), ...campaignDims(d['touch']) } };
    },
  },
];

const AD_PROJECTIONS: Projection[] = [
  {
    event: 'ads.spend.synced',
    fact: 'ad-spend',
    project(d) {
      const ad = str(d['adId']);
      const day = str(d['day']);
      if (!ad || !day || !isLocalDate(day)) return null;
      return {
        id: `${ad}:${day}`,
        on: day,
        value: num(d['amountMicros']) ?? 0,
        currency: str(d['currency']),
        dims: {
          adId: ad,
          adSetId: str(d['adSetId']),
          adCampaignId: str(d['adCampaignId']),
          adCampaignName: str(d['adCampaignName']),
          adCampaignRef: str(d['adCampaignRef']),
          adAccountId: str(d['adAccountId']),
          campaignId: str(d['campaignId']),
          network: str(d['network']),
          impressions: num(d['impressions']) ?? 0,
          clicks: num(d['clicks']) ?? 0,
          results: num(d['results']) ?? 0,
          leads: num(d['leads']) ?? 0,
          conversions: num(d['conversions']) ?? 0,
          newContacts: num(d['newContacts']) ?? 0,
        },
      };
    },
  },
];

const AD_CATALOGUE_PROJECTIONS: Projection[] = [
  {
    event: 'change/ad-campaign', fact: 'ad-campaign-catalogue',
    project(d, { at }) {
      const id = str(d['id']);
      return id === null ? null : { id, at, deleted: d['deleted'] === true, dims: {
        adAccountId: str(d['ad_account_id']), adCampaignName: str(d['name']), adCampaignRef: str(d['external_ref']), catalogueVersion: str(d['version']),
      } };
    },
  },
  {
    event: 'change/ad-account', fact: 'ad-account-catalogue',
    project(d, { at }) {
      const id = str(d['id']);
      return id === null ? null : { id, at, deleted: d['deleted'] === true, dims: { network: str(d['network']), catalogueVersion: str(d['version']) } };
    },
  },
];

const AD_CONTACT_PROJECTIONS: Projection[] = [
  {
    event: 'ads.contact.linked',
    fact: 'ad-contact',
    project(d, { at }) {
      const contactId = str(d['contactId']);
      if (!contactId) return null;
      return {
        id: contactId,
        at: str(d['at']) ?? at,
        contactId,
        dims: { adId: str(d['adId']), adSetId: str(d['adSetId']), adCampaignId: str(d['adCampaignId']), adAccountId: str(d['adAccountId']), network: str(d['network']), via: str(d['via']) },
      };
    },
  },
];

const SALE_PROJECTIONS: Projection[] = [
  {
    event: 'sites.funnel.sale',
    fact: 'funnel-sale',
    project(d) {
      const id = str(d['saleId']);
      const at = str(d['at']);
      if (!id || !at) return null;
      return {
        id,
        at,
        value: num(d['amountMicros']) ?? 0,
        currency: str(d['currency']),
        contactId: str(d['contactId']),
        dims: { visitorId: str(d['visitorId']), pageId: str(d['pageId']), funnelId: str(d['funnelId']), step: str(d['step']), version: str(d['version']), quantity: num(d['quantity']) ?? 1 },
      };
    },
  },
];

const SITE_FIELDS = ['pageId', 'funnelId', 'step', 'version'];

const AD_DIMS = ['adId', 'adSetId', 'adCampaignId', 'adAccountId', 'campaignId', 'network'];

const AD_SALE_DIMS = ['adId', 'adSetId', 'adCampaignId', 'adAccountId', 'network'];

function adSales(key: string, name: string, unit: 'money' | 'count', of: 'won' | 'payment'): MetricDefinition {
  const measure = unit === 'money' ? { sum: 'value' } : { count: true as const };
  const won = of === 'won';
  return {
    key,
    name,
    module: 'marketing',
    views: [won ? 'opportunities' : 'payments'],
    unit,
    exact: true,
    riseIsGood: true,
    breakdowns: AD_SALE_DIMS,
    filters: AD_SALE_DIMS,
    dateBy: [won ? 'closedOn' : 'paidAt'],
    source: won
      ? { type: 'facts', fact: 'won', measure, contactFields: { firstSource: 'source' }, record: unit === 'money' ? { kind: 'opportunity', sum: 'value' } : { kind: 'opportunity' }, ads: true }
      : { type: 'facts', fact: 'payment', measure, contactFields: { source: 'source' }, ads: true },
    ...(key === 'ads.won-revenue' ? { projections: [...AD_CONTACT_PROJECTIONS, ...AD_CATALOGUE_PROJECTIONS] } : {}),
  };
}

function adFormula(key: string, name: string, unit: 'money' | 'count' | 'ratio', riseIsGood: boolean, op: 'sum' | 'difference' | 'ratio', metrics: [string, string]): MetricDefinition {
  return { key, name, module: 'marketing', unit, exact: true, riseIsGood, breakdowns: AD_SALE_DIMS, filters: AD_SALE_DIMS, dateBy: ['day'], source: { type: 'formula', op, metrics } };
}

function adCount(key: string, name: string, field: string): MetricDefinition {
  return { key, name, module: 'marketing', unit: 'count', exact: true, riseIsGood: true, breakdowns: AD_DIMS, filters: AD_DIMS, dateBy: ['day'], gaps: AD_GAPS, source: { type: 'facts', fact: 'ad-spend', measure: { sum: field } } };
}

function adRatio(key: string, name: string, unit: 'money' | 'ratio', riseIsGood: boolean, metrics: [string, string], scale?: number): MetricDefinition {
  return { key, name, module: 'marketing', unit, exact: true, riseIsGood, breakdowns: [], filters: AD_DIMS, dateBy: ['day'], source: { type: 'formula', op: 'ratio', metrics, ...(scale === undefined ? {} : { scale }) } };
}

export const BUILT_IN: readonly MetricDefinition[] = [
  {
    key: 'contacts.new',
    name: 'New Contacts',
    module: 'contacts',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['source', 'latestSource', 'ownerId', 'tags', 'utmSource', 'utmCampaign'],
    filters: ['source', 'latestSource', 'ownerId', 'tags', 'utmSource', 'utmCampaign'],
    dateBy: ['createdAt'],
    sourceModel: { first: 'source', latest: 'latestSource' },
    source: { type: 'records', kind: 'contact', customFields: true, latest: { latestSource: 'source' }, touchFields: TOUCH_FIELDS },
  },
  {
    key: 'opportunities.new',
    name: 'New Opportunities',
    module: 'opportunities',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: OPPORTUNITY_DIMS,
    filters: OPPORTUNITY_FILTERS,
    dateBy: ['createdAt'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'records', kind: 'opportunity', customFields: true },
  },
  {
    key: 'opportunities.value',
    name: 'Opportunity value',
    module: 'opportunities',
    unit: 'money',
    exact: true,
    riseIsGood: true,
    breakdowns: OPPORTUNITY_DIMS,
    filters: OPPORTUNITY_FILTERS,
    dateBy: ['createdAt'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'records', kind: 'opportunity', sum: 'value', customFields: true },
  },
  {
    key: 'opportunities.weighted-value',
    name: 'Weighted value',
    module: 'opportunities',
    unit: 'money',
    exact: true,
    riseIsGood: true,
    breakdowns: OPPORTUNITY_DIMS,
    filters: OPPORTUNITY_FILTERS,
    dateBy: ['createdAt'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'records', kind: 'opportunity', sum: 'weightedValue', customFields: true },
  },
  {
    key: 'opportunities.days-to-win',
    name: 'Days to win, added up',
    module: 'opportunities',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: OPPORTUNITY_DIMS,
    filters: OPPORTUNITY_FILTERS,
    dateBy: ['createdAt'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'records', kind: 'opportunity', sum: 'daysToWin', customFields: true },
  },
  {
    key: 'opportunities.won-revenue',
    name: 'Won revenue',
    module: 'opportunities',
    unit: 'money',
    exact: true,
    riseIsGood: true,
    breakdowns: ['source', 'ownerId', 'pipelineId', 'tags'],
    filters: ['source', 'ownerId', 'pipelineId', 'tags'],
    dateBy: ['closedOn'],
    refs: { pipelineId: PIPELINE_REF },
    sourceModel: { first: 'firstSource', latest: 'latestSource' },
    source: { type: 'facts', fact: 'won', measure: { sum: 'value' }, contactFields: { firstSource: 'source', source: 'source' }, latest: { latestSource: 'source' }, record: { kind: 'opportunity', sum: 'value' } },
    projections: WON_PROJECTIONS,
  },
  {
    key: 'opportunities.won',
    name: 'Won Opportunities',
    module: 'opportunities',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: CLOSED_DIMS,
    filters: CLOSED_DIMS,
    dateBy: ['closedOn'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'facts', fact: 'closed', measure: { count: true }, where: { status: 'won' }, record: { kind: 'opportunity' } },
    projections: CLOSED_PROJECTIONS,
  },
  {
    key: 'opportunities.lost',
    name: 'Lost Opportunities',
    module: 'opportunities',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['lostReason', ...CLOSED_DIMS],
    filters: ['lostReason', ...CLOSED_DIMS],
    dateBy: ['closedOn'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'facts', fact: 'closed', measure: { count: true }, where: { status: 'lost' }, record: { kind: 'opportunity', fields: ['lostReason'] } },
  },
  {
    key: 'opportunities.win-rate',
    name: 'Win rate',
    module: 'opportunities',
    unit: 'ratio',
    exact: true,
    riseIsGood: true,
    breakdowns: CLOSED_DIMS,
    filters: CLOSED_DIMS,
    dateBy: ['closedOn'],
    refs: { pipelineId: PIPELINE_REF },
    source: { type: 'facts', fact: 'closed', measure: { ratio: { field: 'status', is: 'won' } }, record: { kind: 'opportunity' } },
  },
  {
    key: 'payments.collected',
    name: 'Payments collected',
    module: 'payments',
    unit: 'money',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: [],
    dateBy: ['paidAt'],
    source: { type: 'facts', fact: 'payment', measure: { sum: 'value' } },
    projections: PAYMENT_PROJECTIONS,
  },
  {
    key: 'payments.count',
    name: 'Payments',
    module: 'payments',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: [],
    dateBy: ['paidAt'],
    source: { type: 'facts', fact: 'payment', measure: { count: true } },
  },
  {
    key: 'payments.refunded',
    name: 'Refunds',
    module: 'payments',
    unit: 'money',
    exact: true,
    riseIsGood: false,
    breakdowns: [],
    filters: [],
    dateBy: ['refundedAt'],
    source: { type: 'facts', fact: 'refund', measure: { sum: 'value' } },
    projections: REFUND_PROJECTIONS,
  },
  {
    key: 'conversations.messages-received',
    name: 'Messages received',
    module: 'conversations',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['channel'],
    filters: ['channel'],
    dateBy: ['receivedAt'],
    source: { type: 'facts', fact: 'message', measure: { count: true }, where: { direction: 'inbound' } },
    projections: MESSAGE_PROJECTIONS,
  },
  {
    key: 'conversations.messages-sent',
    name: 'Messages sent',
    module: 'conversations',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['channel'],
    filters: ['channel'],
    dateBy: ['sentAt'],
    source: { type: 'facts', fact: 'message', measure: { count: true }, where: { direction: 'outbound' } },
  },
  {
    key: 'calendars.bookings',
    name: 'Appointments',
    module: 'calendars',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['status', 'calendarId', 'userId', 'source', 'weekday'],
    filters: ['status', 'calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    values: { status: BOOKING_STATUSES },
    source: { type: 'facts', fact: 'booking', measure: { count: true } },
    ...BOOKING_NAMES,
    projections: BOOKING_PROJECTIONS,
  },
  {
    key: 'calendars.unique-bookers',
    name: 'Contacts who booked',
    module: 'calendars',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['calendarId', 'userId'],
    filters: ['status', 'calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    values: { status: BOOKING_STATUSES },
    source: { type: 'facts', fact: 'booking', measure: { distinct: 'contact' } },
    ...BOOKING_NAMES,
  },
  {
    key: 'calendars.show-rate',
    name: 'Show rate',
    module: 'calendars',
    unit: 'ratio',
    exact: true,
    riseIsGood: true,
    breakdowns: ['calendarId', 'userId', 'source'],
    filters: ['calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    source: { type: 'facts', fact: 'booking', measure: { ratio: { field: 'status', is: 'showed' } }, where: { decided: true } },
    ...BOOKING_NAMES,
  },
  {
    key: 'calendars.no-show-rate',
    name: 'No-show rate',
    module: 'calendars',
    unit: 'ratio',
    exact: true,
    riseIsGood: false,
    breakdowns: ['calendarId', 'userId', 'source'],
    filters: ['calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    source: { type: 'facts', fact: 'booking', measure: { ratio: { field: 'status', is: 'no-show' } }, where: { decided: true } },
    ...BOOKING_NAMES,
  },
  {
    key: 'calendars.cancellations',
    name: 'Cancelled appointments',
    module: 'calendars',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['calendarId', 'userId', 'source'],
    filters: ['calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    source: { type: 'facts', fact: 'booking', measure: { count: true }, where: { status: 'cancelled' } },
    ...BOOKING_NAMES,
  },
  {
    key: 'calendars.reschedules',
    name: 'Rescheduled appointments',
    module: 'calendars',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['status', 'calendarId', 'userId', 'source'],
    filters: ['status', 'calendarId', 'userId', 'source'],
    dateBy: ['booked', 'appointment'],
    refs: { calendarId: CALENDAR_REF },
    values: { status: BOOKING_STATUSES },
    source: { type: 'facts', fact: 'booking', measure: { count: true }, where: { rescheduled: true } },
    ...BOOKING_NAMES,
  },
  {
    key: 'calls.count',
    name: 'Calls',
    module: 'phone',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['direction', 'status', 'source', 'numberId', 'userId', 'contactId'],
    filters: ['direction', 'status', 'source', 'numberId', 'userId', 'contactId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    values: { status: CALL_STATUSES, direction: ['inbound', 'outbound'] },
    source: { type: 'facts', fact: 'call', measure: { count: true } },
    projections: CALL_PROJECTIONS,
  },
  {
    key: 'calls.answer-rate',
    name: 'Answer rate',
    module: 'phone',
    unit: 'ratio',
    exact: true,
    riseIsGood: true,
    breakdowns: ['source', 'numberId', 'userId'],
    filters: ['source', 'numberId', 'userId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    source: { type: 'facts', fact: 'call', measure: { ratio: { field: 'status', is: 'answered' } }, where: { direction: 'inbound' } },
  },
  {
    key: 'calls.talk-seconds',
    name: 'Talk time',
    module: 'phone',
    unit: 'seconds',
    exact: true,
    riseIsGood: true,
    breakdowns: ['direction', 'source', 'numberId', 'userId'],
    filters: ['direction', 'status', 'source', 'numberId', 'userId', 'contactId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    values: { status: CALL_STATUSES, direction: ['inbound', 'outbound'] },
    source: { type: 'facts', fact: 'call', measure: { sum: 'talkSeconds' } },
  },
  {
    key: 'calls.answered',
    name: 'Answered calls',
    module: 'phone',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['direction', 'source', 'numberId', 'userId'],
    filters: ['direction', 'source', 'numberId', 'userId', 'contactId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    values: { direction: ['inbound', 'outbound'] },
    source: { type: 'facts', fact: 'call', measure: { count: true }, where: { status: 'answered' } },
  },
  {
    key: 'calls.average-talk-seconds',
    name: 'Average talk time',
    module: 'phone',
    unit: 'seconds',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: ['direction', 'source', 'numberId', 'userId', 'contactId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    values: { direction: ['inbound', 'outbound'] },
    source: { type: 'formula', op: 'ratio', metrics: ['calls.talk-seconds', 'calls.answered'] },
  },
  {
    key: 'calls.first-time-callers',
    name: 'First-time callers',
    module: 'phone',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['source', 'numberId'],
    filters: ['source', 'numberId', 'userId'],
    dateBy: ['startedAt'],
    refs: { numberId: NUMBER_REF, contactId: CONTACT_REF },
    source: { type: 'facts', fact: 'call', measure: { distinct: 'contact' }, where: { firstCall: true } },
  },
  {
    key: 'sites.page-views',
    name: 'Page views',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['viewedAt'],
    source: { type: 'facts', siteTotals: true, fact: 'page-view', measure: { count: true } },
    projections: PAGE_PROJECTIONS,
  },
  {
    key: 'sites.unique-visitors',
    name: 'Unique visitors',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['viewedAt'],
    source: { type: 'facts', siteTotals: true, fact: 'page-view', measure: { distinct: 'visitorId' } },
  },
  {
    key: 'sites.opt-ins',
    name: 'Opt-ins',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['optedInAt'],
    source: { type: 'facts', siteTotals: true, fact: 'opt-in', measure: { count: true } },
  },
  {
    key: 'sites.orders',
    name: 'Funnel orders',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['orderedAt'],
    source: { type: 'facts', siteTotals: true, fact: 'funnel-sale', measure: { count: true } },
    projections: SALE_PROJECTIONS,
  },
  {
    key: 'sites.items-sold',
    name: 'Funnel items sold',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['orderedAt'],
    source: { type: 'facts', siteTotals: true, fact: 'funnel-sale', measure: { sum: 'quantity' } },
  },
  {
    key: 'sites.sales',
    name: 'Funnel sales',
    module: 'sites',
    unit: 'money',
    exact: true,
    riseIsGood: true,
    breakdowns: SITE_FIELDS,
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['orderedAt'],
    source: { type: 'facts', siteTotals: true, fact: 'funnel-sale', measure: { sum: 'value' } },
  },
  {
    key: 'sites.form-submissions',
    name: 'Form submissions',
    module: 'sites',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['formId'],
    filters: ['formId'],
    dateBy: ['submittedAt'],
    source: { type: 'facts', fact: 'form-submission', measure: { count: true } },
    projections: FORM_PROJECTIONS,
  },
  {
    key: 'sites.conversion-rate',
    name: 'Conversion rate',
    module: 'sites',
    unit: 'ratio',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: SITE_FIELDS,
    refs: SITE_REFS,
    values: SITE_VALUES,
    dateBy: ['viewedAt'],
    source: { type: 'formula', op: 'ratio', metrics: ['sites.opt-ins', 'sites.unique-visitors'] },
  },
  {
    key: 'ads.spend',
    name: 'Ad spend',
    module: 'marketing',
    unit: 'money',
    exact: true,
    riseIsGood: false,
    breakdowns: AD_DIMS,
    filters: AD_DIMS,
    dateBy: ['day'],
    gaps: AD_GAPS,
    source: { type: 'facts', fact: 'ad-spend', measure: { sum: 'value' } },
    projections: AD_PROJECTIONS,
  },
  {
    key: 'ads.cost-per-new-contact',
    name: 'Cost per new Contact',
    module: 'marketing',
    unit: 'money',
    exact: true,
    riseIsGood: false,
    breakdowns: [],
    filters: AD_DIMS,
    dateBy: ['day'],
    source: { type: 'formula', op: 'ratio', metrics: ['ads.spend', 'ads.new-contacts'] },
  },
  {
    key: 'ads.new-contacts',
    name: 'New Contacts from ads',
    module: 'marketing',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: AD_DIMS,
    filters: AD_DIMS,
    dateBy: ['day'],
    gaps: AD_GAPS,
    source: { type: 'facts', fact: 'ad-spend', measure: { sum: 'newContacts' } },
  },
  adCount('ads.impressions', 'Ad impressions', 'impressions'),
  adCount('ads.clicks', 'Ad clicks', 'clicks'),
  adCount('ads.results', 'Ad results', 'results'),
  adCount('ads.leads', 'Ad leads', 'leads'),
  adCount('ads.conversions', 'Ad conversions', 'conversions'),
  adRatio('ads.ctr', 'Click-through rate', 'ratio', true, ['ads.clicks', 'ads.impressions']),
  adRatio('ads.cpc', 'Cost per click', 'money', false, ['ads.spend', 'ads.clicks']),
  adRatio('ads.cost-per-lead', 'Cost per lead', 'money', false, ['ads.spend', 'ads.leads']),
  adRatio('ads.cost-per-conversion', 'Cost per conversion', 'money', false, ['ads.spend', 'ads.conversions']),
  adRatio('ads.conversion-rate', 'Conversion rate', 'ratio', true, ['ads.conversions', 'ads.clicks']),
  adRatio('ads.cost-per-result', 'Cost per result', 'money', false, ['ads.spend', 'ads.results']),
  adRatio('ads.cpm', 'Cost per 1,000 impressions', 'money', false, ['ads.spend', 'ads.impressions'], 1000),
  adSales('ads.won-revenue', 'Won revenue from ads', 'money', 'won'),
  adSales('ads.won-sales', 'Won Opportunities from ads', 'count', 'won'),
  adSales('ads.payments', 'Payments from ads', 'money', 'payment'),
  adSales('ads.payment-sales', 'Payment sales from ads', 'count', 'payment'),
  adFormula('ads.revenue', 'Ad revenue', 'money', true, 'sum', ['ads.won-revenue', 'ads.payments']),
  adFormula('ads.sales', 'Ad sales', 'count', true, 'sum', ['ads.won-sales', 'ads.payment-sales']),
  adFormula('ads.revenue-after-spend', 'Ad revenue after spend', 'money', true, 'difference', ['ads.revenue', 'ads.spend']),
  adFormula('ads.roi', 'ROI', 'ratio', true, 'ratio', ['ads.revenue-after-spend', 'ads.spend']),
  adFormula('ads.cost-per-sale', 'Cost per sale', 'money', false, 'ratio', ['ads.spend', 'ads.sales']),
  {
    key: 'workflows.count',
    name: 'Workflows',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['status'],
    filters: ['status'],
    dateBy: ['created'],
    values: { status: WORKFLOW_STATUSES },
    source: { type: 'facts', fact: 'workflow', measure: { count: true } },
    projections: WORKFLOW_PROJECTIONS,
  },
  {
    key: 'workflows.published',
    name: 'Published workflows',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: [],
    dateBy: ['created'],
    source: { type: 'facts', fact: 'workflow', measure: { count: true }, where: { status: 'published' } },
  },
  {
    key: 'workflows.enrollments',
    name: 'Enrollments',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['workflowId', 'startedBy', 'triggerId'],
    filters: ['workflowId', 'startedBy', 'triggerId'],
    dateBy: ['started'],
    breakdownNames: { workflowId: 'Workflow', startedBy: 'Started by', triggerId: 'Trigger' },
    source: { type: 'facts', fact: 'workflow-enrollment', measure: { count: true } },
    projections: ENROLLMENT_PROJECTIONS,
  },
  {
    key: 'workflows.with-errors',
    name: 'Workflows with errors',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['outcome'],
    filters: ['workflowId', 'outcome'],
    dateBy: ['erred'],
    values: { outcome: ['failed', 'stopped'] },
    source: { type: 'facts', fact: 'workflow-step-error', measure: { distinct: 'workflowId' } },
    projections: STEP_ERROR_PROJECTIONS,
  },
  {
    key: 'workflows.step-errors',
    name: 'Step errors',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['workflowId', 'stepId', 'outcome'],
    filters: ['workflowId', 'stepId', 'outcome'],
    dateBy: ['erred'],
    values: { outcome: ['failed', 'stopped'] },
    breakdownNames: { workflowId: 'Workflow', stepId: 'Step', outcome: 'Outcome' },
    source: { type: 'facts', fact: 'workflow-step-error', measure: { count: true } },
  },
  {
    key: 'workflows.trigger-attempts',
    name: 'Trigger attempts',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['triggerKind', 'workflowId', 'matched', 'reason'],
    filters: ['triggerKind', 'workflowId', 'matched', 'reason'],
    dateBy: ['tried'],
    breakdownNames: { triggerKind: 'Trigger', workflowId: 'Workflow', matched: 'Matched', reason: 'Why not' },
    source: { type: 'facts', fact: 'workflow-trigger-try', measure: { count: true } },
    projections: TRIGGER_TRY_PROJECTIONS,
  },
  {
    key: 'workflows.trigger-matched',
    name: 'Matched trigger attempts',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: ['triggerKind', 'workflowId'],
    filters: ['triggerKind', 'workflowId'],
    dateBy: ['tried'],
    breakdownNames: { triggerKind: 'Trigger', workflowId: 'Workflow' },
    source: { type: 'facts', fact: 'workflow-trigger-try', measure: { count: true }, where: { matched: true } },
  },
  {
    key: 'workflows.trigger-unmatched',
    name: 'Unmatched trigger attempts',
    module: 'workflows',
    unit: 'count',
    exact: true,
    riseIsGood: false,
    breakdowns: ['triggerKind', 'workflowId', 'reason'],
    filters: ['triggerKind', 'workflowId', 'reason'],
    dateBy: ['tried'],
    breakdownNames: { triggerKind: 'Trigger', workflowId: 'Workflow', reason: 'Why not' },
    source: { type: 'facts', fact: 'workflow-trigger-try', measure: { count: true }, where: { matched: false } },
  },
];

export type Registry = ReadonlyMap<string, MetricDefinition>;

export function createRegistry(extra: readonly MetricDefinition[] = []): Registry {
  const out = new Map<string, MetricDefinition>();
  for (const def of [...BUILT_IN, ...extra]) out.set(def.key, def);
  return out;
}

export function projectionsOf(registry: Registry): Map<string, Projection[]> {
  const out = new Map<string, Projection[]>();
  for (const def of registry.values()) for (const p of def.projections ?? []) out.set(p.event, [...(out.get(p.event) ?? []), p]);
  return out;
}
