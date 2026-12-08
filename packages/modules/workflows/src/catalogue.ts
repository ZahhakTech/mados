// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { RECORDS_CHANGED } from '@mados/engine';
import { INBOUND_EVENT } from './inbound.ts';
import type { Step } from './schemas.ts';

export const CATALOGUE_VERSION = '2026-11-06.1';

export type FactSight =
  | 'plain'
  | 'field-keyed'
  | { fields: readonly string[] }
  | { fieldOf: string }
  | { record: string; idFact: string; fields: readonly string[] }
  | { module: string };

export interface FactSpec {
  name: string;
  type: 'text' | 'number' | 'money' | 'date' | 'id' | 'boolean' | 'list' | 'object';
  sight: FactSight;
}

export interface OptionSpec {
  name: string;
  type: string;
  required: boolean;
}

export type Read = string | readonly string[] | ((data: Readonly<Record<string, unknown>>, event: { recordId: string | null; recordKind: string | null }) => unknown);

export type Facts = readonly (string | Readonly<Record<string, Read>>)[];

export interface Fires {
  event: string;
  on: 'record' | 'contact' | 'contact-or-none' | 'none';
  only?: Facts;
  plus?: Facts;
  when?: (data: Readonly<Record<string, unknown>>) => boolean;
}

export interface TriggerSpec {
  kind: string;
  module: string;
  description: string;
  facts: FactSpec[];
  options: OptionSpec[];
  noRecord: boolean;
  seenIn: string | null;
  from: readonly (string | Fires)[];
}

type CountType = 'number' | 'money' | 'date' | 'id' | 'boolean';
type WordsType = 'text' | 'list' | 'object';
function f(name: string, type: CountType, sight?: FactSight): FactSpec;
function f(name: string, type: WordsType, sight: FactSight): FactSpec;
function f(name: string, type: FactSpec['type'], sight: FactSight = 'plain'): FactSpec {
  return { name, type, sight };
}
const o = (name: string, type: string, required = false): OptionSpec => ({ name, type, required });
const word = (name: string): FactSpec => f(name, 'text', 'plain');
const ACTOR = [f('actor', 'object', 'plain')];

const CONTACT_FACTS = [
  f('email', 'text', { fields: ['email'] }),
  f('phone', 'text', { fields: ['phone'] }),
  f('firstName', 'text', { fields: ['firstName'] }),
  f('lastName', 'text', { fields: ['lastName'] }),
  f('name', 'text', { fields: ['firstName', 'lastName'] }),
  f('source', 'text', { fields: ['source'] }),
];

const ANSWERS = f('answers', 'object', 'field-keyed');

const TICKET_FACTS = [f('ticketId', 'id'), f('conversationId', 'id'), word('status'), word('priority'), f('assigneeId', 'id')];

export const OPTION_VALUES: Readonly<Record<string, readonly string[]>> = {
  'ticket-status': ['open', 'waiting', 'solved', 'closed'],
  'ticket-priority': ['low', 'normal', 'high', 'urgent'],
  'sla-target': ['response', 'resolution'],
  'booking-item': ['appointment', 'service', 'rental'],
  'call-type': ['human', 'ai'],
  'handoff-outcome': ['person', 'waiting', 'agent', 'ticket'],
  'subscription-change': ['created', 'ended', 'unpaid', 'recovered', 'moved'],
  'email-event': ['delivered', 'bounced', 'complained'],
  'invoice-change': ['sent', 'partly-paid', 'overdue', 'voided', 'viewed'],
  'estimate-change': ['sent', 'viewed', 'accepted', 'declined'],
  'score-crossing': ['above', 'below'],
  'prospect-source': ['manual', 'provider'],
};

const SEEN_IN: Readonly<Record<string, string>> = {
  contacts: 'contacts',
  tasks: 'tasks',
  conversations: 'conversations',
  opportunities: 'opportunities',
  calendars: 'calendars',
  payments: 'payments',
  email: 'email',
  marketing: 'marketing',
  phone: 'phone',
  memberships: 'memberships',
  affiliates: 'marketing',
  ai: 'ai',
  reputation: 'reputation',
};

function t(kind: string, module: string, description: string, facts: FactSpec[], options: OptionSpec[] = [], from: readonly (string | Fires)[] = []): TriggerSpec {
  const noRecord = from.some((source) => typeof source !== 'string' && source.on === 'none');
  return { kind, module, description, facts, options, noRecord, seenIn: SEEN_IN[module] ?? null, from };
}

export const CAMPAIGN_APPROVED = 'marketing.campaign.approved';
export const CAMPAIGN_REJECTED = 'marketing.campaign.rejected';

const is = (value: unknown): Read => () => value;
const orRecord = (key: string): Read => (data, event) => data[key] ?? event.recordId;
const GROUP_ID = { groupId: ['groupId', 'communityId'] };
const created = (event: string): Fires => ({ event, on: 'record', plus: [{ kind: (_data, e) => e.recordKind }] });
const subscription = (event: string, change: string, movedToId: Read = is(null), when?: Fires['when']): Fires => ({
  event: `payments.subscription.${event}`,
  on: 'contact',
  only: [{ subscriptionId: orRecord('subscriptionId'), change: is(change), movedToId }],
  ...(when ? { when } : {}),
});

const PAYMENTS_WORDS = (name: string): FactSpec => f(name, 'text', { module: 'payments' });
const COUPON_FACTS = [f('couponId', 'id', { module: 'payments' }), f('productIds', 'list', { module: 'payments' })];
const COUPON_USE = [f('orderId', 'id'), f('subscriptionId', 'id'), f('redemptions', 'number', { module: 'payments' }), f('maxRedemptions', 'number', { module: 'payments' }), f('amount', 'money', { module: 'payments' })];

export const UNTRUSTED_FACTS: Readonly<Record<string, readonly string[]>> = { 'website.event': ['event', 'url', 'path', 'host', 'properties'] };

export function untrustedField(kinds: readonly string[], name: string): boolean {
  const untrusted = kinds.flatMap((kind) => UNTRUSTED_FACTS[kind] ?? []);
  if (untrusted.length === 0) return false;
  if (name === 'trigger') return true;
  return name.startsWith('trigger.') && untrusted.includes(name.slice('trigger.'.length).split('.')[0] ?? '');
}

export const TRIGGER_CATALOGUE: readonly TriggerSpec[] = [
  t('contact.created', 'contacts', 'A Contact is added', [...ACTOR, ...CONTACT_FACTS], [], ['contacts.created']),
  t('record.created', 'records', 'A Contact, Company, Opportunity or custom object of the chosen kind is added', [...ACTOR, word('kind'), ...CONTACT_FACTS, f('domain', 'text', { fields: ['domain'] })], [o('kind', 'record-kind', true)], ['contacts.created', created('companies.created'), created('opportunities.created'), created('custom-objects.records.created'), 'tickets.opened', 'tasks.created', created('projects.created')]),
  t('record.field-changed', 'records', 'A field of a Contact, Company, Opportunity or custom object changes', [...ACTOR, word('field'), f('from', 'text', { fieldOf: 'field' }), f('to', 'text', { fieldOf: 'field' })], [o('kind', 'record-kind'), o('field', 'field', true), o('to', 'text')], [RECORDS_CHANGED]),
  t('tag.added', 'records', 'A tag is added to a Contact, Company, Opportunity or custom object', [...ACTOR, word('tag')], [o('tag', 'tag', true)], [RECORDS_CHANGED]),
  t('tag.removed', 'records', 'A tag is taken off a Contact, Company, Opportunity or custom object', [...ACTOR, word('tag')], [o('tag', 'tag', true)], [RECORDS_CHANGED]),
  t('dnd.changed', 'contacts', 'Do Not Disturb is turned on or off', [...ACTOR, word('channel'), f('on', 'boolean')], [o('channel', 'channel'), o('on', 'boolean')], ['contacts.dnd.changed']),
  t(
    'engagement-score.changed',
    'contacts',
    "A Contact's engagement score changes",
    [...ACTOR, f('from', 'number', { fields: ['engagementScore'] }), f('to', 'number', { fields: ['engagementScore'] }), f('change', 'number', { fields: ['engagementScore'] })],
    [o('crosses', 'score-crossing'), o('threshold', 'number')],
    [RECORDS_CHANGED],
  ),
  t('note.added', 'records', 'A note is added to a Contact, Company, Opportunity or custom object', [...ACTOR, f('body', 'text', { module: 'notes' }), f('noteId', 'id')], [], [RECORDS_CHANGED]),
  t('note.changed', 'records', "A note's text on a Contact, Company, Opportunity or custom object is changed", [...ACTOR, f('body', 'text', { module: 'notes' }), f('noteId', 'id')], [], [RECORDS_CHANGED]),
  t('task.completed', 'tasks', 'A Task is completed', [...ACTOR, f('taskId', 'id'), f('title', 'text', { record: 'task', idFact: 'taskId', fields: ['title'] })], [], ['tasks.completed']),
  t('task.added', 'tasks', 'A Task is added about a Contact', [...ACTOR, f('taskId', 'id'), f('projectId', 'id'), f('parentId', 'id')], [], ['tasks.created']),
  t('task.due', 'tasks', 'A Task falls due', [f('taskId', 'id'), f('title', 'text', { fields: ['title'] }), f('dueAt', 'date', { fields: ['dueAt'] })], [o('offsetMinutes', 'integer', true)], [RECORDS_CHANGED, 'tasks.created']),
  t('record.date', 'records', 'A date in a field comes round, such as a birthday', [word('field'), f('date', 'date', { fieldOf: 'field' })], [o('field', 'date-field', true), o('offsetDays', 'integer', true), o('at', 'time', true), o('yearly', 'boolean', true)], [RECORDS_CHANGED, 'contacts.created']),
  t('message.received', 'conversations', 'A message comes in', [word('channel'), f('channelAccountId', 'id'), f('body', 'text', { module: 'conversations' }), f('messageId', 'id')], [o('channel', 'channel'), o('channelAccountId', 'id'), o('match', 'match')], [{ event: 'conversations.message.received', on: 'contact' }]),
  t('message.user-replied', 'conversations', 'A User replies in a conversation', [...ACTOR, word('channel'), f('body', 'text', { module: 'conversations' })], [], ['conversations.message.sent']),
  t('message.failed', 'conversations', 'A message could not be delivered', [word('channel'), word('reason'), f('messageId', 'id')], [o('channel', 'channel')], [{ event: 'conversations.message.status', on: 'contact', plus: [{ reason: ['errorCode', 'reason'] }], when: (data) => data['status'] === 'failed' }]),
  t('ticket.opened', 'conversations', 'A Ticket opens', [...ACTOR, ...TICKET_FACTS], [o('priority', 'ticket-priority')], ['tickets.opened']),
  t('ticket.status-changed', 'conversations', "A Ticket's status changes", [...ACTOR, ...TICKET_FACTS, word('from')], [o('status', 'ticket-status')], [{ event: 'tickets.status-changed', on: 'record' }]),
  t('ticket.priority-changed', 'conversations', "A Ticket's priority changes", [...ACTOR, ...TICKET_FACTS, word('from')], [o('priority', 'ticket-priority')], [{ event: 'tickets.priority-changed', on: 'record' }]),
  t('ticket.assigned', 'conversations', 'A Ticket is assigned', [...ACTOR, ...TICKET_FACTS, f('from', 'id')], [o('assigneeId', 'id')], [{ event: 'tickets.assigned', on: 'record' }]),
  t('ticket.sla-missed', 'conversations', 'A Ticket misses an SLA target', [...TICKET_FACTS, word('target'), f('dueAt', 'date')], [o('target', 'sla-target')], [{ event: 'tickets.sla-missed', on: 'record' }]),
  t('ticket.sla-warning', 'conversations', 'A Ticket nears an SLA target', [f('ticketId', 'id'), f('conversationId', 'id'), word('target'), f('dueAt', 'date')], [o('target', 'sla-target')], [{ event: 'tickets.sla-warning', on: 'record' }]),
  t('opportunity.stage-entered', 'opportunities', 'An Opportunity enters a stage', [...ACTOR, f('pipelineId', 'id'), f('stageId', 'id'), f('value', 'money')], [o('pipelineId', 'id', true), o('stageId', 'id', true)], [{ event: 'opportunities.stage-changed', on: 'record' }]),
  t('opportunity.status-changed', 'opportunities', "An Opportunity's status changes", [...ACTOR, f('pipelineId', 'id'), word('status'), f('value', 'money')], [o('pipelineId', 'id'), o('status', 'opportunity-status', true)], [{ event: 'opportunities.status-changed', on: 'record' }]),
  t('opportunity.stale', 'opportunities', 'An Opportunity stays in a stage for days', [f('opportunityId', 'id'), f('pipelineId', 'id'), f('stageId', 'id'), f('days', 'number')], [o('pipelineId', 'id', true), o('stageId', 'id', true), o('days', 'integer', true)], [RECORDS_CHANGED, 'opportunities.created', 'opportunities.stage-changed', 'opportunities.status-changed']),
  t('appointment.booked', 'calendars', 'An appointment is booked', [f('calendarId', 'id'), f('bookingId', 'id'), f('start', 'date'), f('end', 'date'), word('itemKind')], [o('calendarId', 'id'), o('itemKind', 'booking-item')], [{ event: 'calendars.booking.created', on: 'contact' }]),
  t('appointment.status-changed', 'calendars', "An appointment's status changes", [f('calendarId', 'id'), f('bookingId', 'id'), word('status')], [o('calendarId', 'id'), o('status', 'appointment-status', true)], [{ event: 'calendars.booking.status-changed', on: 'contact' }]),
  t('appointment.cancelled', 'calendars', 'An appointment is cancelled', [f('calendarId', 'id'), f('bookingId', 'id'), f('reason', 'text', { module: 'calendars' })], [o('calendarId', 'id')], [{ event: 'calendars.booking.cancelled', on: 'contact' }]),
  t('appointment.rescheduled', 'calendars', 'An appointment is rescheduled', [f('calendarId', 'id'), f('bookingId', 'id'), f('start', 'date'), f('end', 'date'), f('previousStart', 'date')], [o('calendarId', 'id')], [{ event: 'calendars.booking.rescheduled', on: 'contact' }]),
  t('form.submitted', 'sites', 'A form is submitted', [f('formId', 'id'), ANSWERS, word('page'), f('termsAccepted', 'boolean')], [o('formId', 'id'), o('termsRequired', 'boolean')], ['sites.form.submitted']),
  t('survey.answered', 'sites', 'A survey is answered', [f('surveyId', 'id'), ANSWERS], [o('surveyId', 'id', true)], ['sites.form.submitted']),
  t('quiz.scored', 'sites', 'A quiz is scored', [f('quizId', 'id'), f('score', 'number'), ANSWERS], [o('quizId', 'id', true), o('minScore', 'number', true)], ['sites.form.submitted']),
  t('invoice.paid', 'payments', 'An invoice is paid', [f('invoiceId', 'id'), f('amount', 'money'), word('currency'), f('productIds', 'list', 'plain')], [o('productId', 'id')], [{ event: 'payments.invoice.paid', on: 'contact' }]),
  t('subscription.payment-failed', 'payments', 'A subscription payment fails', [f('subscriptionId', 'id'), f('amount', 'money'), word('reason')], [], [{ event: 'payments.subscription.payment-failed', on: 'contact', plus: ['subscriptionId', 'reason'] }]),
  t('payment.received', 'payments', 'A payment is received', [f('paymentId', 'id'), f('amount', 'money'), word('currency')], [], [{ event: 'payments.payment.succeeded', on: 'contact', only: [{ paymentId: orRecord('paymentId'), amount: 'amountMicros' }, 'currency', 'paidAt'] }]),
  t('invoice.payment-failed', 'payments', "An invoice's autopay fails", [f('invoiceId', 'id')], [], [{ event: 'payments.invoice.payment-failed', on: 'contact', only: [{ invoiceId: orRecord('invoiceId') }] }]),
  t('invoice.changed', 'payments', 'An invoice is sent, part paid, overdue, voided or viewed', [f('invoiceId', 'id', { module: 'payments' }), word('change'), f('amount', 'money', { module: 'payments' }), f('amountDue', 'money', { module: 'payments' })], [o('change', 'invoice-change', true), o('productId', 'id')], ['payments.invoice.sent', 'payments.invoice.partly-paid', 'payments.invoice.overdue', 'payments.invoice.voided', 'payments.invoice.viewed']),
  t('estimate.changed', 'payments', 'An estimate is sent, viewed, accepted or declined', [f('estimateId', 'id', { module: 'payments' }), word('change'), f('amount', 'money', { module: 'payments' })], [o('change', 'estimate-change', true), o('productId', 'id')], ['payments.estimate.sent', 'payments.estimate.viewed', 'payments.estimate.accepted', 'payments.estimate.declined']),
  t('subscription.changed', 'payments', 'A subscription starts, ends, recovers or moves', [f('subscriptionId', 'id'), word('change'), f('movedToId', 'id')], [o('change', 'subscription-change', true)], [
    subscription('created', 'created'),
    subscription('ended', 'ended', is(null), (data) => typeof data['movedToId'] !== 'string' || data['movedToId'] === ''),
    subscription('cancelled-unpaid', 'unpaid'),
    subscription('recovered', 'recovered'),
    subscription('moved', 'moved', 'movedToId'),
  ]),
  t('refund.made', 'payments', 'A refund is made', [f('refundId', 'id'), f('amount', 'money')], [], [{ event: 'payments.refund.made', on: 'contact' }]),
  t('coupon.redeemed', 'payments', 'A coupon is redeemed', [word('code'), ...COUPON_FACTS, ...COUPON_USE], [o('code', 'text', true), o('productId', 'id')], [{ event: 'payments.coupon.redeemed', on: 'contact' }]),
  t('coupon.exhausted', 'payments', 'A coupon reaches its redemption limit', [PAYMENTS_WORDS('code'), ...COUPON_FACTS, ...COUPON_USE], [o('code', 'text'), o('productId', 'id')], [{ event: 'payments.coupon.exhausted', on: 'contact-or-none' }]),
  t('coupon.expired', 'payments', 'A coupon reaches its end date', [PAYMENTS_WORDS('code'), ...COUPON_FACTS, f('endsAt', 'date')], [o('code', 'text'), o('productId', 'id')], [{ event: 'payments.coupon.expired', on: 'none' }]),
  t('inbound-webhook', 'workflows', "Another app sends data to this trigger's web address", [f('body', 'object', 'plain'), f('headers', 'object', 'plain')], [o('mapping', 'mapping', true), o('keep', 'list', true), o('mayAddContacts', 'boolean', true), o('requireSignature', 'boolean', true)], [INBOUND_EVENT]),
  t('schedule', 'workflows', 'On a schedule, for everyone on a smart list', [f('runAt', 'date')], [o('every', 'schedule', true), o('date', 'date'), o('days', 'weekdays'), o('at', 'time', true), o('smartListId', 'id', true)]),
  t('email.clicked', 'email', 'A link in an email is clicked', [f('templateId', 'id'), word('link'), f('messageId', 'id')], [o('templateId', 'id'), o('link', 'text')], ['email.clicked']),
  t('email.opened', 'email', 'An email is opened', [f('messageId', 'id'), f('human', 'boolean')], [o('humanOnly', 'boolean')], ['email.opened']),
  t('email.unsubscribed', 'email', 'A Contact unsubscribes from email', [f('messageId', 'id')], [], [{ event: 'email.unsubscribed', on: 'contact', only: ['emailId', 'messageId', 'method', 'suppressionId'] }]),
  t('email.event', 'email', 'An email is delivered, bounces or is marked as spam', [f('messageId', 'id'), word('event'), word('bounce'), f('permanent', 'boolean')], [o('event', 'email-event', true), o('permanentOnly', 'boolean')], [{ event: 'email.delivered', on: 'contact', only: [{ event: is('delivered') }, 'emailId', 'messageId', 'templateId', { bounce: is(null), permanent: is(null) }] }, 'email-events.recorded']),
  t('trigger-link.clicked', 'marketing', 'A trigger link is clicked', [f('linkId', 'id'), word('url')], [o('linkId', 'id', true)], [{ event: 'links.trigger-link.clicked', on: 'contact' }]),
  t('call.ended', 'phone', 'A call ends', [word('direction'), word('outcome'), f('seconds', 'number'), f('channelAccountId', 'id'), f('callId', 'id'), word('callType'), f('agentId', 'id')], [o('direction', 'direction'), o('outcome', 'call-outcome'), o('minSeconds', 'integer'), o('channelAccountId', 'id'), o('callType', 'call-type'), o('agentId', 'id')], [{ event: 'calls.ended', on: 'contact', plus: [{ outcome: (data) => data['status'], seconds: (data) => data['talkSeconds'] ?? 0, channelAccountId: 'numberId', callType: (data) => data['callType'] ?? 'human' }, 'agentId'] }]),
  t('call.transcript-ready', 'phone', "A call's transcript is ready", [f('callId', 'id'), f('transcript', 'text', { module: 'conversations' })], [], [{ event: 'calls.transcript-ready', on: 'contact' }]),
  t('ai-agent.handed-off', 'ai', 'An AI agent hands a conversation off', [f('agentId', 'id'), f('conversationId', 'id'), word('outcome'), f('toAgentId', 'id'), f('ticketId', 'id'), f('assigneeId', 'id')], [o('agentId', 'id'), o('outcome', 'handoff-outcome')], [{ event: 'live-ai-agents.handed-off', on: 'contact', only: ['agentId', 'conversationId', 'outcome', { toAgentId: (data) => (data['outcome'] === 'agent' ? (data['to'] ?? null) : null) }, 'ticketId', 'assigneeId'] }]),
  t('ai-agent.followed-up', 'ai', 'An AI agent follows up a quiet conversation', [f('agentId', 'id'), f('conversationId', 'id'), f('followUp', 'number')], [o('agentId', 'id')], [{ event: 'live-ai-agents.followed-up', on: 'contact', only: ['agentId', 'conversationId', 'followUp'] }]),
  t('document.viewed', 'payments', 'A recipient opens a document', [f('documentId', 'id'), f('templateId', 'id'), PAYMENTS_WORDS('title')], [o('templateId', 'id')], [{ event: 'payments.document.viewed', on: 'contact' }]),
  t('document.signed', 'payments', 'A recipient signs a document', [f('documentId', 'id'), f('templateId', 'id'), PAYMENTS_WORDS('title')], [o('templateId', 'id')], [{ event: 'payments.document.signed', on: 'contact' }]),
  t('document.completed', 'payments', 'Everyone has signed a document', [f('documentId', 'id'), f('templateId', 'id'), PAYMENTS_WORDS('title')], [o('templateId', 'id')], ['payments.document.completed']),
  t('document.declined', 'payments', 'A recipient declines a document', [f('documentId', 'id'), f('templateId', 'id'), PAYMENTS_WORDS('title'), PAYMENTS_WORDS('reason')], [o('templateId', 'id')], [{ event: 'payments.document.declined', on: 'contact' }]),
  t('order.placed', 'payments', 'An order is placed', [f('orderId', 'id'), f('amount', 'money'), f('productIds', 'list', 'plain')], [o('productId', 'id')], [{ event: 'payments.order.placed', on: 'contact' }]),
  t('order.fulfilled', 'payments', 'An order is fulfilled', [f('orderId', 'id')], [], [{ event: 'payments.order.fulfilled', on: 'contact' }]),
  t('product-review.submitted', 'payments', 'A product review is submitted', [f('reviewId', 'id'), f('productId', 'id'), f('orderId', 'id'), f('rating', 'number'), f('verified', 'boolean')], [o('minRating', 'integer'), o('maxRating', 'integer'), o('productId', 'id'), o('verifiedOnly', 'boolean')], [{ event: 'payments.product-review.submitted', on: 'contact', only: [{ reviewId: orRecord('reviewId') }, 'productId', 'orderId', 'rating', { verified: (data) => data['verified'] === true }] }]),
  t('checkout.abandoned', 'payments', 'A checkout is left unfinished', [f('checkoutId', 'id'), f('amount', 'money')], [o('afterMinutes', 'integer', true)], [{ event: 'payments.checkout.abandoned', on: 'contact', only: [{ checkoutId: orRecord('checkoutId') }, 'amount', { priceIds: (data) => data['priceIds'] ?? [] }] }, 'payments.order.placed']),
  t('page.viewed', 'sites', 'A page is viewed', [word('path'), word('url')], [o('path', 'text', true)], ['sites.page.viewed']),
  t('cart.added', 'sites', 'A product is added to a cart', [f('productId', 'id')], [o('productId', 'id')], [{ event: 'sites.cart.added', on: 'contact' }]),
  t('product.viewed', 'sites', 'A product is viewed', [f('productId', 'id'), word('url')], [o('productId', 'id')], [{ event: 'sites.product.viewed', on: 'contact', only: ['productId', 'url', 'viewId'] }]),
  t('website.event', 'sites', 'An outside website tracks an event', [word('event'), word('url'), word('path'), word('host'), f('properties', 'object', { module: 'sites' }), f('trackedEventId', 'id'), f('verified', 'boolean')], [o('event', 'text', true), o('url', 'text'), o('includeUnverified', 'boolean')], ['sites.tracking.event']),
  t('offer.granted', 'memberships', 'An Offer is granted', [f('offerId', 'id'), f('courseIds', 'list', 'plain')], [o('offerId', 'id'), o('courseId', 'id')], [{ event: 'memberships.entitlement.granted', on: 'contact', only: ['offerId', 'entitlementId', 'source', { courseIds: (data): unknown => (Array.isArray(data['courseIds']) ? data['courseIds'] : []) }] }]),
  t('course.completed', 'memberships', 'A course is completed', [f('courseId', 'id')], [o('courseId', 'id', true)], [{ event: 'memberships.course.completed', on: 'contact' }]),
  t('lesson.completed', 'memberships', 'A lesson is completed', [f('courseId', 'id'), f('lessonId', 'id')], [o('courseId', 'id')], [{ event: 'memberships.lesson.completed', on: 'contact', only: ['courseId', 'lessonId'] }]),
  t('course.started', 'memberships', 'A Member starts a course', [f('courseId', 'id')], [o('courseId', 'id')], [{ event: 'memberships.course.started', on: 'contact', only: ['courseId'] }]),
  t('module.started', 'memberships', 'A Member starts a module of a course', [f('courseId', 'id'), f('moduleId', 'id')], [o('courseId', 'id'), o('moduleId', 'id')], [{ event: 'memberships.module.started', on: 'contact', only: ['courseId', 'moduleId'] }]),
  t('lesson.started', 'memberships', 'A Member starts a lesson', [f('courseId', 'id'), f('moduleId', 'id'), f('lessonId', 'id')], [o('courseId', 'id'), o('lessonId', 'id')], [{ event: 'memberships.lesson.started', on: 'contact', only: ['courseId', 'moduleId', 'lessonId'] }]),
  t('module.completed', 'memberships', 'A Member completes every lesson of a module of a course', [f('courseId', 'id'), f('moduleId', 'id')], [o('courseId', 'id'), o('moduleId', 'id')], [{ event: 'memberships.module.completed', on: 'contact', only: ['courseId', 'moduleId'] }]),
  t('offer.removed', 'memberships', "An Offer's access is removed", [f('offerId', 'id'), word('reason')], [o('offerId', 'id')], [{ event: 'memberships.entitlement.ended', on: 'contact', only: ['offerId', 'entitlementId', 'reason'] }]),
  t('member.added', 'memberships', 'A Contact becomes a Member', [], [], [{ event: 'memberships.member.invited', on: 'contact', only: [] }]),
  t('channel.access-granted', 'memberships', 'A Contact is given access to a private channel', [f('channelId', 'id'), f('groupId', 'id')], [o('groupId', 'id'), o('channelId', 'id')], [{ event: 'memberships.channel.access-granted', on: 'contact', only: ['channelId', GROUP_ID] }]),
  t('channel.access-revoked', 'memberships', "A Contact's access to a private channel is removed", [f('channelId', 'id'), f('groupId', 'id')], [o('groupId', 'id'), o('channelId', 'id')], [{ event: 'memberships.channel.access-revoked', on: 'contact', only: ['channelId', GROUP_ID] }]),
  t('group.joined', 'memberships', 'A community group is joined', [f('groupId', 'id')], [o('groupId', 'id', true)], [{ event: 'memberships.group.joined', on: 'contact' }]),
  t('group.join-declined', 'memberships', "A Member's request to join a community group is declined", [f('groupId', 'id')], [o('groupId', 'id')], [{ event: 'memberships.join-request.declined', on: 'contact', only: [GROUP_ID] }]),
  t('group.post-created', 'memberships', 'A Member posts in a community group', [f('groupId', 'id'), f('channelId', 'id'), f('postId', 'id')], [o('groupId', 'id')], [{ event: 'memberships.post.created', on: 'contact', plus: [{ groupId: 'communityId' }] }]),
  t('group.comment-created', 'memberships', 'A Member comments in a group', [f('groupId', 'id'), f('postId', 'id'), f('commentId', 'id')], [o('groupId', 'id')], ['memberships.comment.created']),
  t('group.join-requested', 'memberships', 'A Member asks to join a community group', [f('groupId', 'id')], [o('groupId', 'id')], [{ event: 'memberships.join-request.made', on: 'contact', only: [GROUP_ID] }]),
  t('member.removed', 'memberships', 'A Member is removed, or deletes their own portal account', [word('how')], [], [
    { event: 'memberships.member.removed', on: 'contact', only: [{ how: is('removed') }] },
    { event: 'memberships.member.deleted-self', on: 'contact', only: [{ how: is('deleted-self') }] },
  ]),
  t('leaderboard.level', 'memberships', 'A Member reaches a level', [f('groupId', 'id'), f('level', 'number')], [o('groupId', 'id', true), o('level', 'integer', true)], ['memberships.level.reached']),
  t('certificate.issued', 'memberships', 'A certificate is issued', [f('certificateId', 'id'), f('templateId', 'id')], [o('templateId', 'id')], [{ event: 'memberships.certificate.issued', on: 'contact', only: ['certificateId', 'templateId'] }]),
  t('badge.awarded', 'memberships', 'A badge is awarded', [f('badgeId', 'id'), f('awardId', 'id'), word('source')], [o('badgeId', 'id')], [{ event: 'memberships.badge.awarded', on: 'contact', only: ['badgeId', 'awardId', 'source'] }]),
  t('portal.signed-in', 'memberships', 'A Member signs in', [word('method')], [], [{ event: 'memberships.signed-in', on: 'contact', only: [{ method: 'with' }] }]),
  t('portal.file-uploaded', 'memberships', 'A Member uploads a file in the Client Portal', [f('fileId', 'id'), f('name', 'text', { module: 'memberships' })], [], [{ event: 'memberships.portal.file-uploaded', on: 'contact' }]),
  t('affiliate.sale', 'affiliates', 'An affiliate makes a sale (the workflow runs for the affiliate)', [f('affiliateId', 'id'), f('customerContactId', 'id'), f('amount', 'money'), f('commission', 'money'), f('programId', 'id')], [o('programId', 'id')], ['affiliates.commission.saved']),
  t('affiliate.created', 'affiliates', 'A Contact becomes an affiliate for the first time (the workflow runs for the affiliate)', [f('affiliateId', 'id'), f('programId', 'id')], [], ['affiliates.affiliate.enrolled']),
  t('affiliate.enrolled', 'affiliates', 'An affiliate is added to an affiliate campaign (the workflow runs for the affiliate)', [f('affiliateId', 'id'), f('programId', 'id')], [o('programId', 'id')], ['affiliates.affiliate.enrolled']),
  t('affiliate.referral', 'affiliates', 'An affiliate refers a Contact', [f('affiliateId', 'id'), f('affiliateContactId', 'id'), f('programId', 'id')], [o('programId', 'id')], [{ event: 'affiliates.referral.recorded', on: 'contact', only: ['referralId', 'affiliateId', 'programId', 'affiliateContactId'] }]),
  t('record.linked', 'records', 'A Contact, Company, Opportunity or custom object is linked to another', [...ACTOR, f('fromId', 'id'), f('toId', 'id'), f('labelId', 'id')], [o('fromKind', 'record-kind', true), o('toKind', 'record-kind', true), o('labelId', 'id', true), o('enrol', 'side', true)], [RECORDS_CHANGED]),
  t('record.unlinked', 'records', 'A Contact, Company, Opportunity or custom object is unlinked from another', [...ACTOR, f('fromId', 'id'), f('toId', 'id'), f('labelId', 'id')], [o('fromKind', 'record-kind', true), o('toKind', 'record-kind', true), o('labelId', 'id'), o('enrol', 'side', true)], [RECORDS_CHANGED]),
  t('social-post.failed', 'marketing', 'A social post fails', [f('postId', 'id'), word('reason'), f('channelAccountId', 'id')], [o('channelAccountId', 'id')], [{ event: 'marketing.social-post.failed', on: 'none', plus: [{ channelAccountId: 'accountId' }] }]),
  t('social-post.approved', 'marketing', 'A social post is approved', [f('postId', 'id')], [], [{ event: CAMPAIGN_APPROVED, on: 'none', plus: [{ postId: 'campaignId', decision: is('approved') }] }]),
  t('social-post.drafted', 'marketing', 'A social post is drafted', [f('postId', 'id'), f('templateId', 'id')], [], [{ event: 'marketing.social-post.drafted', on: 'none' }]),
  t('social-post.published', 'marketing', 'A social post is published', [f('postId', 'id'), word('status')], [], [{ event: 'marketing.social-post.published', on: 'none' }]),
  t('review.received', 'reputation', 'A new review is received', [f('reviewId', 'id'), f('rating', 'number'), word('site'), f('sourceId', 'id')], [o('site', 'text'), o('sourceId', 'id')], [{ event: 'reputation.review.received', on: 'contact-or-none' }]),
  t('video-testimonial.received', 'reputation', 'A new video testimonial is received', [f('testimonialId', 'id')], [], [{ event: 'reputation.video-testimonial.received', on: 'contact' }]),
  t('lead-form.submitted', 'marketing', 'A lead form on an ad is submitted', [f('formId', 'id'), ANSWERS, f('adId', 'id'), f('channelAccountId', 'id')], [o('channelAccountId', 'id', true), o('formId', 'id')], [{ event: 'marketing.ad-lead.submitted', on: 'contact' }]),
  t('prospect.added-to-crm', 'marketing', 'A prospect becomes a Contact', [f('prospectId', 'id'), f('made', 'boolean'), f('opportunityId', 'id'), f('category', 'text', { module: 'marketing' }), f('city', 'text', { module: 'marketing' }), word('source')], [o('category', 'text'), o('city', 'text'), o('source', 'prospect-source')], [{ event: 'prospects.added-to-crm', on: 'contact', only: ['prospectId', { made: (data) => data['made'] === true }, 'opportunityId', 'category', 'city', 'source'] }]),
  t('social-comment.received', 'conversations', 'A comment is left on a post', [f('commentId', 'id'), f('body', 'text', { module: 'conversations' }), f('postId', 'id'), f('channelAccountId', 'id')], [o('channelAccountId', 'id', true), o('match', 'match')], [{ event: 'conversations.comment.received', on: 'contact', plus: [{ commentId: (data) => data['messageId'] }] }]),
  t('slack.message', 'integrations', 'A message is posted in a Slack channel', [f('text', 'text', 'plain'), word('user'), word('channel')], [o('channel', 'text', true)], [{ event: 'integrations.slack.message', on: 'none' }]),
  t('shopify.order', 'integrations', 'A Shopify order is placed', [word('orderId'), f('amount', 'money')]),
  t('phone-menu.option', 'phone', 'A caller picks an option of a phone menu', [f('callId', 'id'), word('option'), f('channelAccountId', 'id'), f('ivrId', 'id')], [o('channelAccountId', 'id', true), o('option', 'text', true)], [{ event: 'calls.menu-option', on: 'contact' }, 'calls.ended']),
  t('phone-menu.reached', 'phone', 'A call reaches a phone menu', [f('callId', 'id'), f('ivrId', 'id'), f('channelAccountId', 'id')], [o('channelAccountId', 'id'), o('ivrId', 'id')], [
    { event: 'phone.call.received', on: 'contact', only: [{ callId: orRecord('callId'), channelAccountId: 'numberId' }, 'ivrId'], when: (data) => typeof data['ivrId'] === 'string' && data['ivrId'] !== '' && data['status'] !== 'rejected' },
    'calls.ended',
  ]),
  t('app.event', 'apps', "An App reports one of its trigger events", [f('facts', 'object', 'plain')], [o('appId', 'id', true), o('key', 'text', true)]),
];

export const TRIGGER_BY_KIND: ReadonlyMap<string, TriggerSpec> = new Map(TRIGGER_CATALOGUE.map((spec) => [spec.kind, spec]));

export function factPathOf(kind: string, field: string): string | null {
  const path = field.replace(/^trigger\./, '');
  const head = path.split('.')[0] ?? '';
  const named = TRIGGER_BY_KIND.get(kind)?.facts.some((f) => f.name === head) ?? false;
  return field.startsWith('trigger.') || named ? path : null;
}

export const TRIGGER_REFS: Readonly<Record<string, readonly { option: string; binding: string; label: string }[]>> = {
  'appointment.booked': [{ option: 'calendarId', binding: 'calendar', label: 'Calendar' }],
  'appointment.status-changed': [{ option: 'calendarId', binding: 'calendar', label: 'Calendar' }],
  'appointment.cancelled': [{ option: 'calendarId', binding: 'calendar', label: 'Calendar' }],
  'appointment.rescheduled': [{ option: 'calendarId', binding: 'calendar', label: 'Calendar' }],
  'opportunity.stage-entered': [{ option: 'pipelineId', binding: 'pipeline', label: 'Pipeline' }, { option: 'stageId', binding: 'other', label: 'Pipeline stage' }],
  'opportunity.status-changed': [{ option: 'pipelineId', binding: 'pipeline', label: 'Pipeline' }],
  'opportunity.stale': [{ option: 'pipelineId', binding: 'pipeline', label: 'Pipeline' }, { option: 'stageId', binding: 'other', label: 'Pipeline stage' }],
  'form.submitted': [{ option: 'formId', binding: 'form', label: 'Form' }],
  'review.received': [{ option: 'sourceId', binding: 'other', label: 'Review site' }],
  'survey.answered': [{ option: 'surveyId', binding: 'form', label: 'Survey' }],
  'quiz.scored': [{ option: 'quizId', binding: 'form', label: 'Quiz' }],
  'invoice.paid': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'invoice.changed': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'estimate.changed': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'order.placed': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'product-review.submitted': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'cart.added': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'product.viewed': [{ option: 'productId', binding: 'other', label: 'Product' }],
  'email.clicked': [{ option: 'templateId', binding: 'template', label: 'Email template' }],
  'message.received': [{ option: 'channelAccountId', binding: 'channel-account', label: 'Channel account' }],
  'call.ended': [{ option: 'channelAccountId', binding: 'channel-account', label: 'Phone number' }, { option: 'agentId', binding: 'other', label: 'AI agent' }],
  'ai-agent.handed-off': [{ option: 'agentId', binding: 'other', label: 'AI agent' }],
  'ai-agent.followed-up': [{ option: 'agentId', binding: 'other', label: 'AI agent' }],
  'phone-menu.option': [{ option: 'channelAccountId', binding: 'channel-account', label: 'Phone number' }],
  'phone-menu.reached': [
    { option: 'channelAccountId', binding: 'channel-account', label: 'Phone number' },
    { option: 'ivrId', binding: 'other', label: 'Phone menu' },
  ],
  'social-comment.received': [{ option: 'channelAccountId', binding: 'channel-account', label: 'Social account' }],
  'lead-form.submitted': [{ option: 'channelAccountId', binding: 'other', label: 'Ad account' }],
  'social-post.failed': [{ option: 'channelAccountId', binding: 'channel-account', label: 'Social account' }],
  'schedule': [{ option: 'smartListId', binding: 'other', label: 'Smart list' }],
  'trigger-link.clicked': [{ option: 'linkId', binding: 'other', label: 'Trigger link' }],
  'offer.granted': [
    { option: 'offerId', binding: 'other', label: 'Offer' },
    { option: 'courseId', binding: 'other', label: 'Course' },
  ],
  'course.completed': [{ option: 'courseId', binding: 'other', label: 'Course' }],
  'lesson.completed': [{ option: 'courseId', binding: 'other', label: 'Course' }],
  'course.started': [{ option: 'courseId', binding: 'other', label: 'Course' }],
  'module.started': [
    { option: 'courseId', binding: 'other', label: 'Course' },
    { option: 'moduleId', binding: 'other', label: 'Course module' },
  ],
  'lesson.started': [
    { option: 'courseId', binding: 'other', label: 'Course' },
    { option: 'lessonId', binding: 'other', label: 'Lesson' },
  ],
  'module.completed': [
    { option: 'courseId', binding: 'other', label: 'Course' },
    { option: 'moduleId', binding: 'other', label: 'Course module' },
  ],
  'offer.removed': [{ option: 'offerId', binding: 'other', label: 'Offer' }],
  'channel.access-granted': [
    { option: 'groupId', binding: 'other', label: 'Community group' },
    { option: 'channelId', binding: 'other', label: 'Private channel' },
  ],
  'channel.access-revoked': [
    { option: 'groupId', binding: 'other', label: 'Community group' },
    { option: 'channelId', binding: 'other', label: 'Private channel' },
  ],
  'group.joined': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'group.join-declined': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'group.post-created': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'group.comment-created': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'group.join-requested': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'leaderboard.level': [{ option: 'groupId', binding: 'other', label: 'Community group' }],
  'certificate.issued': [{ option: 'templateId', binding: 'other', label: 'Certificate template' }],
  'badge.awarded': [{ option: 'badgeId', binding: 'other', label: 'Badge' }],
  'record.linked': [{ option: 'labelId', binding: 'other', label: 'Link label' }],
  'affiliate.sale': [{ option: 'programId', binding: 'other', label: 'Affiliate campaign' }],
  'affiliate.referral': [{ option: 'programId', binding: 'other', label: 'Affiliate campaign' }],
  'affiliate.enrolled': [{ option: 'programId', binding: 'other', label: 'Affiliate campaign' }],
  'record.unlinked': [{ option: 'labelId', binding: 'other', label: 'Link label' }],
};

export const STEP_RIGHTS: Readonly<Record<string, readonly { module: string; action: 'view' | 'create' | 'edit' | 'delete' | 'send' }[]>> = {
  send: [{ module: 'conversations', action: 'send' }],
  'channel-window': [{ module: 'conversations', action: 'view' }],
  interactive: [{ module: 'conversations', action: 'send' }],
  'comment-reply': [{ module: 'conversations', action: 'send' }],
  call: [{ module: 'phone', action: 'send' }],
  'ai-call': [{ module: 'conversations', action: 'send' }, { module: 'ai', action: 'view' }],
  'voicemail-drop': [{ module: 'phone', action: 'send' }],
  'phone-menu': [{ module: 'phone', action: 'edit' }],
  task: [{ module: 'tasks', action: 'create' }],
  'manual-action': [{ module: 'conversations', action: 'edit' }],
  tags: [{ module: 'contacts', action: 'edit' }],
  'copy-contact': [{ module: 'contacts', action: 'view' }, { module: 'contacts', action: 'create' }],
  update: [{ module: 'contacts', action: 'edit' }],
  'find-create': [{ module: 'contacts', action: 'create' }],
  assign: [{ module: 'contacts', action: 'edit' }],
  note: [{ module: 'notes', action: 'create' }],
  delete: [{ module: 'contacts', action: 'delete' }],
  opportunity: [{ module: 'opportunities', action: 'edit' }],
  'find-opportunity': [{ module: 'opportunities', action: 'view' }],
  conversation: [{ module: 'conversations', action: 'edit' }],
  'log-call': [{ module: 'conversations', action: 'edit' }],
  'book-appointment': [{ module: 'calendars', action: 'create' }],
  'appointment-status': [{ module: 'calendars', action: 'edit' }],
  'review-request': [{ module: 'reputation', action: 'send' }],
  invoice: [{ module: 'payments', action: 'create' }, { module: 'payments', action: 'send' }],
  charge: [{ module: 'payments', action: 'create' }],
  'offer-access': [{ module: 'memberships', action: 'edit' }],
  badge: [{ module: 'memberships', action: 'edit' }],
  'channel-access': [{ module: 'memberships', action: 'edit' }],
  affiliate: [{ module: 'marketing', action: 'edit' }],
  workflow: [{ module: 'workflows', action: 'edit' }],
};

export const STEP_BRANCH_IDS = {
  call: ['answered', 'voicemail', 'busy', 'user-no-answer', 'no-answer'],
  'ai-call': ['answered', 'voicemail', 'no-answer', 'busy', 'failed', 'outside-hours'],
  'find-create': ['found', 'created', 'several'],
  'find-opportunity': ['found', 'none'],
} as const satisfies Partial<Record<Step['kind'], readonly string[]>>;

export const STEP_SUMMARIES: Readonly<Record<Step['kind'], string>> = {
  send: 'Sends the enrolled Contact a message on a Channel: a body (with a subject for email), an email template, or an approved WhatsApp template with its variables.',
  'channel-window': "Checks whether the network's reply window on a Channel (WhatsApp's 24 hours) is still open for the Contact; branches in order: open, closed.",
  interactive: 'Sends a message with choices and waits some minutes for the answer; one branch per choice, in order, then one for no answer.',
  'comment-reply': 'Replies to the social comment that started the Enrollment: in public under it, in private to whoever wrote it, or both.',
  call: `Rings a User first (the Record's owner, or one named), then calls the Contact from a number; branches by id: ${STEP_BRANCH_IDS.call.join(', ')}.`,
  'voicemail-drop': "Leaves a recording in the Contact's voicemail, from a number.",
  'ai-call': `An AI agent calls the Contact from a number and talks with them (it may update their details and book a meeting); the step waits for the call to end and keeps its outcome, seconds, the booking made (bookingId), the fields updated and the summary for later steps; branches by id: ${STEP_BRANCH_IDS['ai-call'].join(', ')}.`,
  'phone-menu': 'Sends the call that started the Enrollment on to another option of its phone menu.',
  notify: 'Tells Users (the owner, the followers, or Users named) with a Notification, and with a text to their own phone when asked.',
  task: 'Adds a Task about the Record for its owner, a User named, or Users taking turns, due some time from now.',
  'manual-action': "Queues a call to place or a text to send by hand to the Contact, in Conversations' Manual Actions, for their owner, a User named, or Users taking turns; a text's words fill as it is queued.",
  tags: 'Adds tags to the Record, or removes them.',
  'copy-contact': 'Copies the enrolled Contact into the named destination business using its duplicate and required-field rules. The source keeps its activity and consent history. Do Not Disturb carries over.',
  update: "Changes the Record's fields: each change sets a field, clears it, or copies another field into it.",
  'find-create': `Finds a Record of a kind by one field, creates it when none matches, and links it to the enrolled Record; branches by id: ${STEP_BRANCH_IDS['find-create'].join(', ')}.`,
  assign: "Sets or clears the Record's owner, or adds or removes followers; the Users named may take turns.",
  note: 'Adds a note to the Record.',
  delete: 'Moves the Record to the trash.',
  opportunity: 'Adds an Opportunity for the Contact to a pipeline, or changes the one they have there: its name ("opportunityName"; none names a new one after the Contact and keeps the name of one found), stage, status, value, owner and source; with "action": "remove", moves the Contact\'s Opportunities in the pipeline to the trash.',
  'book-appointment': "Books the Contact on a Calendar at its next open time (\"when\": \"next-open\", within 62 days) or at the time given (\"when\": \"given\", \"start\" an instant or a merge field holding one), then sets the appointment's status when \"status\" names one; the appointment is the step's output.",
  'appointment-status': "Sets an appointment's status (booked, confirmed, showed, no-show, cancelled or one of the Sub-account's own): the appointment that started the Enrollment (\"appointment\": \"trigger\", an appointment trigger's bookingId), or the Contact's next upcoming one (\"next\", on \"calendarId\" when given); cancelled cancels it.",
  'review-request': 'Asks the Contact for a review by SMS, email or WhatsApp, with the review link, a chosen review site or a video collector.',
  invoice: 'Makes an invoice, an estimate or a recurring invoice of the items given, and sends it to the Contact by email or text.',
  charge: "Charges the Contact's saved card an amount, or the amount a field holds; branches by id, else in order: paid, failed, unknown.",
  'offer-access': 'Grants the Contact an Offer, or revokes it.',
  badge: 'Awards the Contact a Client Portal badge, or takes it back.',
  'channel-access': "Gives the Contact a community group's private channel, or takes them out of it; the Contact must be a Member of the channel's group to be given it.",
  affiliate: 'Adds the Contact to an affiliate campaign, updates or removes them, refers them to the affiliate named, or records a sale for the affiliate who referred them.',
  webhook: 'Sends one HTTPS request to an outside address, with a credential when one is named, and keeps the answer (status, body) for later steps; branches in order: success, failure.',
  workflow: 'Adds the Record to other workflows, removes it from the ones named, or removes it from every other workflow.',
  approval: 'Asks the Users named to approve, and waits for an answer or for its hours to pass; branches in order: approved, rejected, no-answer.',
  tool: 'Calls any tool a workflow may call (workflows.tools.list names them and gives their inputs), its input filled from merge fields, and keeps the output for later steps.',
  'app-action': 'Sends the fields chosen to an action an installed App registered, and keeps its answer for later steps.',
  wait: 'Holds the Enrollment for a time ("for"); until a date, a weekday, a time of day or the next opening of a recurring window ("until"); until an event comes within a time ("event": the reply of the Contact or of a User, an opened email, a clicked trigger link, a completed Task or an appointment; the first branch when it comes, the second when it does not); or until the Record meets a filter ("conditions": the first branch once it does, the second when its time runs out first).',
  'if-else': 'Takes the first branch whose condition (a filter on the Record, the trigger or earlier steps) holds, and the last branch when none does.',
  goto: 'Goes to the step named in "target".',
  split: 'Takes one branch at random, each as likely as its percentage; the percentages add up to 100.',
  'ab-test': 'A split that also counts a goal per branch (a reply, a click or an appointment within some days), to name the winner.',
  router: 'Takes the branch that lists the value (merge fields filled in), else the branch that lists none.',
  loop: 'Runs the steps from "body" once for each item of the list "over" names, or "times" times, the item kept as {{steps.<its id>.item}}; a step of the body with no next goes back to the loop, which goes on to its own next after the last round.',
  goal: 'A goal: an Enrollment that meets it (a tag on the Record, or an event) jumps here, skipping the steps before it; one that reaches it unmet waits, goes on or ends, as "whenUnmet" says.',
  drip: 'Lets Enrollments on in batches: at most "batchSize" at a time, a new batch every "every" (minutes, hours or days); the first batch goes at once, and an Enrollment that arrives when the running batch is full waits for the next.',
  formatter: 'Works a value out of its inputs with one operation (such as text.upper, number.add, number.subtract, number.multiply, number.divide, number.round, date.format or list.join), keeps it for later steps under the name in "output", and writes it to a field when "writeTo" names one.',
  code: 'Runs JavaScript with its inputs filled from merge fields; the code reaches only the hosts it lists and reads only the credentials it names; branches by id, else in order: success, failure.',
  'find-opportunity': `Finds the Contact's Opportunity of the status named ("any" for every status), in the pipeline and stage when they are named, and keeps its id, name, pipelineId, stageId and status for later steps ({{steps.<its id>.id}}); branches by id: ${STEP_BRANCH_IDS['find-opportunity'].join(', ')}.`,
  conversation: "Changes the Contact's conversations: marks them read or unread, closes or reopens them, or stars them or takes the star off.",
  'log-call': "Logs a call made outside the phone system on the Contact: its direction, the number, when (when the step runs unless \"at\" says: an instant with its zone, or a date and time in the workflow's zone), how long, its outcome and a note.",
  ai: 'Asks an AI model to summarise, translate, classify, extract, decide, write, do an agent task or make media, and writes the answer to a note or a field; branches by id: success, failure, and for a decision the branch the model chose or unsure.',
};

export const STEP_SHARED =
  'Every step has these fields besides its kind\'s own: "id" (its own among the definition\'s steps and triggers), "name" (optional, a label), "disabled" (optional: true switches the step off, and the Enrollment goes on past it) and "next" (the id of the step after it, or null at the end). A step that has "branches" goes on by one of them: each branch is { "id", "name" (optional), "next" }, chosen as its kind says.';

export const STEP_TOOLS: Readonly<Record<string, readonly string[]>> = {
  send: ['conversations.send'],
  interactive: ['conversations.send'],
  'comment-reply': ['conversations.send'],
  call: ['calls.start'],
  'ai-call': ['live-ai-agents.outbound.start', 'live-ai-agents.calls.outcome'],
  'voicemail-drop': ['voicemail-drops.send'],
  'phone-menu': ['calls.fallback'],
  notify: ['notifications.send'],
  task: ['tasks.create'],
  'manual-action': ['conversations.manual-actions.create'],
  tags: ['records.tags.add', 'records.tags.remove'],
  'copy-contact': ['contacts.copy'],
  update: ['contacts.update', 'records.update'],
  'find-create': ['records.search', 'records.create', 'records.links.add'],
  assign: ['records.owner.set', 'records.followers.add', 'records.followers.remove'],
  note: ['records.notes.create'],
  delete: ['contacts.delete', 'records.delete'],
  opportunity: ['opportunities.create', 'opportunities.update', 'pipelines.get'],
  'find-opportunity': ['opportunities.list'],
  conversation: ['conversations.list', 'conversations.mark-read', 'conversations.mark-unread', 'conversations.update'],
  'log-call': ['calls.log'],
  'book-appointment': ['calendars.bookings.create', 'calendars.slots.list', 'calendars.statuses.list', 'calendars.bookings.update'],
  'appointment-status': ['calendars.bookings.update', 'calendars.bookings.cancel', 'calendars.bookings.list', 'calendars.bookings.get'],
  'review-request': ['review-requests.send'],
  invoice: ['payments.invoices.create', 'payments.invoices.send'],
  charge: ['payments.cards.charge'],
  'offer-access': ['memberships.entitlements.grant', 'memberships.entitlements.revoke'],
  badge: ['memberships.badges.award', 'memberships.badges.revoke'],
  'channel-access': ['memberships.channels.access.grant', 'memberships.channels.access.revoke'],
  affiliate: ['affiliates.create', 'affiliates.list', 'affiliates.remove', 'affiliates.sales.add', 'affiliates.referrals.record', 'affiliates.update'],
  workflow: ['workflows.enrol', 'workflows.enrollments.remove'],
  approval: ['workflows.approvals.request'],
  code: ['workflows.code.run'],
  ai: ['ai.generate', 'live-ai-agents.run'],
};

export const POST_APPROVAL_TOOL = 'campaigns.approval.request';

export const CONVERSATION_TOOLS: Readonly<Record<string, string>> = {
  'mark-read': 'conversations.mark-read',
  'mark-unread': 'conversations.mark-unread',
  close: 'conversations.update',
  reopen: 'conversations.update',
  star: 'conversations.update',
  unstar: 'conversations.update',
};

export function toolsOfStep(step: { kind: string; about?: string | undefined; action?: unknown }): readonly string[] {
  if (step.kind === 'approval' && step.about === 'post') return [POST_APPROVAL_TOOL];
  if (step.kind === 'opportunity' && step.action === 'remove') return ['opportunities.list', 'opportunities.delete'];
  if (step.kind === 'conversation') {
    const tool = typeof step.action === 'string' ? CONVERSATION_TOOLS[step.action] : undefined;
    return tool === undefined ? ['conversations.list'] : ['conversations.list', tool];
  }
  return STEP_TOOLS[step.kind] ?? [];
}

export const CONTACT_FIELDS: ReadonlySet<string> = new Set(['firstName', 'lastName', 'email', 'phone', 'type', 'city', 'companyName', 'dateOfBirth', 'address', 'timeZone', 'source']);

export const SENDING_KINDS: ReadonlySet<string> = new Set(['send', 'interactive', 'call', 'ai-call', 'voicemail-drop', 'review-request', 'invoice']);

export const CHOICE_LIMITS: Readonly<Record<string, number>> = {
  whatsapp: 3,
  'live-chat': 10,
  facebook: 13,
  instagram: 13,
  telegram: 10,
  sms: 10,
  mms: 10,
  email: 10,
};
