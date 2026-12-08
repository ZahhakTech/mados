// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import {
  EXAMPLE_ID,
  Id,
  contactMergeText,
  contactPhoneCountry,
  customValuesFor,
  dbOf,
  fillMergeFields,
  type MergeSpot,
  holdRecords,
  invalid,
  kept,
  listKey,
  mergeFieldsIn,
  one,
  placeOf,
  readCursor,
  recordNames,
  recordTool,
  rows,
  takeAgain,
  unseenIds,
  visibleRecord,
  writeCursor,
  MOVED_SINCE,
  type Place,
} from '@mados/record-core';
import { EventJobInput, ToolError, appLink, queryBoolean, setupProblem, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { randomBytes } from 'node:crypto';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, insertUnlessDefault, isoOrNull, loadRow, logChange, principalOf, type Row } from '../objects.ts';
import { collectorLink } from './collectors.ts';
import { REPUTATION, REQUEST, SOURCE, type Sites } from './common.ts';
import { ChannelSettings, RequestChannel, SETTINGS, type RequestTemplate, liveTemplate, loadSettingsRow, settingsFrom, settingsOf, waitMs, type Settings } from './settings.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Channel = RequestChannel;
const Instant = BoundedOffsetInstant;
const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);

export const ReviewRequest = z.object({
  id: Id,
  contactId: Id,
  sourceId: Id.nullable(),
  channel: Channel,
  status: z.enum(['sent', 'blocked']),
  statusDetail: z.string().nullable(),
  messageId: Id.nullable(),
  link: z.string(),
  sentAt: Instant,
  openedAt: Instant.nullable(),
  clickedAt: Instant.nullable(),
  clickedSourceId: Id.nullable(),
  reviewId: Id.nullable(),
  collectorId: Id.nullable(),
  orderId: Id.nullable(),
  repeats: z.number().int(),
  nextRepeatAt: Instant.nullable(),
  contact: z.object({ name: z.string().nullable(), email: z.string().nullable(), phone: z.string().nullable() }).nullable(),
});

export const DEFAULT_MESSAGE = 'Hi {{contact.first_name|there}}, thank you for choosing us! Would you take a moment to leave us a review? {{link}}';
export const DEFAULT_SUBJECT = 'How did we do?';
export const DEFAULT_ORDER_MESSAGE = 'Hi {{contact.first_name|there}}, how are you getting on with your order? We would love to hear what you think of it: {{link}}';
export const DEFAULT_ORDER_SUBJECT = 'How is your order?';
const ORDER_LINK = 'payments.product-reviews.link';
const ORDER_DUE = 'payments.product-reviews.due';
const dueWhileOrder = (orderId: string | null | undefined) => (orderId === null || orderId === undefined ? {} : { stillDue: { tool: ORDER_DUE, input: { orderId } } });
export const MESSAGE_STATUS_TOOL = 'review-requests.message-status';
const MESSAGE_STATUS_EVENT = 'conversations.message.status';
const MESSAGE_READ = 'conversations.messages.get';
export const REPEAT_TOOL = 'review-requests.repeat';
const repeatKey = (requestId: string) => `review-requests.repeat:${requestId}`;
const CHANNEL_WORDS: Record<RequestChannel, string> = { sms: 'SMS', email: 'Email', whatsapp: 'WhatsApp' };

export async function pageLink(context: ToolContext, db: ClientBase, place: Place, slug: string | null): Promise<string> {
  const page = await one<{ slug: string }>(db, 'SELECT slug FROM review_pages WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  const base = appLink(typeof host === 'string' && host !== '' ? host : 'reviews.invalid', `/reviews/${page?.slug ?? ''}`);
  return slug === null ? base : `${base}?request=${slug}`;
}

export const REVIEW_LINK_PATH = '/_ps/review-link/';

export async function trackedLink(context: ToolContext, slug: string): Promise<string> {
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  const base = typeof host === 'string' && host !== '' ? (host.includes('://') ? host : `https://${host}`) : 'https://reviews.invalid';
  return `${base}${REVIEW_LINK_PATH}${slug}`;
}

async function linkOf(context: ToolContext, db: ClientBase, place: Place, row: Row, orderLinks = false): Promise<string> {
  const orderId = (row['order_id'] as string | null | undefined) ?? null;
  if (orderId !== null) return orderLinks ? (await orderLink(context, orderId)).url : '';
  const outside = (row['link_url'] as string | null | undefined) ?? null;
  if (outside !== null && row['collector_id'] !== null && row['collector_id'] !== undefined) return outside;
  if (outside !== null) return trackedLink(context, String(row['slug']));
  return pageLink(context, db, place, String(row['slug']));
}

export async function requestOut(context: ToolContext, db: ClientBase, place: Place, row: Row, contact: z.input<typeof ReviewRequest>['contact'] = null): Promise<z.input<typeof ReviewRequest>> {
  return {
    id: row.id,
    contactId: String(row['contact_id']),
    sourceId: (row['source_id'] as string | null) ?? null,
    channel: Channel.parse(row['channel']),
    status: row['status'] === 'blocked' ? 'blocked' : 'sent',
    statusDetail: (row['status_detail'] as string | null) ?? null,
    messageId: (row['message_id'] as string | null) ?? null,
    link: await linkOf(context, db, place, row),
    sentAt: isoOrNull(row['sent_at']) ?? new Date(0).toISOString(),
    openedAt: isoOrNull(row['opened_at']),
    clickedAt: isoOrNull(row['clicked_at']),
    clickedSourceId: (row['clicked_source_id'] as string | null) ?? null,
    reviewId: (row['review_id'] as string | null) ?? null,
    collectorId: (row['collector_id'] as string | null | undefined) ?? null,
    orderId: (row['order_id'] as string | null | undefined) ?? null,
    repeats: Number(row['repeats'] ?? 0),
    nextRepeatAt: isoOrNull(row['next_repeat_at']),
    contact,
  };
}

export async function nextSite(db: ClientBase, place: Place, settings?: Settings): Promise<string | null> {
  const s = settings ?? (await settingsOf(db, place));
  if (!s.balancing) {
    const chosen = await one<{ id: string }>(
      db,
      `SELECT id FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected' ORDER BY (id = $3::uuid) DESC, connected_at, id LIMIT 1`,
      [place.subAccountId, place.accountId, s.primarySourceId],
    );
    return chosen?.id ?? null;
  }
  const found = await rows<{ id: string; share: number; sent: string }>(
    db,
    `SELECT s.id, s.share, (SELECT count(*) FROM review_requests q WHERE q.sub_account_id = s.sub_account_id AND q.account_id = s.account_id AND q.source_id = s.id)::text AS sent
       FROM review_sources s
      WHERE s.sub_account_id = $1 AND s.account_id = $2 AND s.status = 'connected' AND s.share > 0
      ORDER BY s.connected_at, s.id`,
    [place.subAccountId, place.accountId],
  );
  let best: { id: string; score: number } | null = null;
  for (const site of found) {
    const score = (Number(site.sent) + 1) / site.share;
    if (best === null || score < best.score) best = { id: site.id, score };
  }
  return best?.id ?? null;
}

async function connectedSource(db: ClientBase, place: Place, id: string): Promise<string> {
  const source = await loadRow(db, place, SOURCE, id);
  if (!source || source['status'] !== 'connected') throw invalid('sourceId', 'Not a connected review site of this Sub-account.');
  return source.id;
}

async function skipReason(db: ClientBase, place: Place, contactId: string, cooldownDays: number, now: number, order: OrderLink | null = null): Promise<string | null> {
  if (order !== null) {
    if (order.unreviewed === 0) return 'Already reviewed everything this order bought.';
  } else {
    const reviewed = await one<{ left_at: Date }>(
      db,
      'SELECT left_at FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND deleted_at IS NULL ORDER BY left_at DESC LIMIT 1',
      [place.subAccountId, place.accountId, contactId],
    );
    if (reviewed) return `Already left a review (on ${reviewed.left_at.toISOString().slice(0, 10)}).`;
  }
  if (cooldownDays <= 0) return null;
  const last = await one<{ sent_at: Date }>(
    db,
    `SELECT sent_at FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`,
    [place.subAccountId, place.accountId, contactId],
  );
  if (last && now - last.sent_at.getTime() < cooldownDays * 86_400_000) {
    return `Asked for a review in the last ${cooldownDays} days (last asked on ${last.sent_at.toISOString().slice(0, 10)}).`;
  }
  return null;
}

interface OrderLink {
  url: string;
  contactId: string;
  unreviewed: number;
}

async function orderLink(context: ToolContext, orderId: string): Promise<OrderLink> {
  const got = await context.tools.call(ORDER_LINK, { orderId });
  if (!got.ok) throw got.error.code === 'not_found' ? invalid('orderId', 'Not an order of this Sub-account.') : new ToolError(got.error);
  return got.data as OrderLink;
}

function wordsFor(settings: Settings, channel: RequestChannel, given: string | null, order = false): { words: string; subject: string } {
  if (order) return { words: given ?? DEFAULT_ORDER_MESSAGE, subject: DEFAULT_ORDER_SUBJECT };
  const template = liveTemplate(settings.channels[channel]);
  return {
    words: given ?? template?.body ?? settings.message ?? DEFAULT_MESSAGE,
    subject: template?.subject ?? settings.subject ?? DEFAULT_SUBJECT,
  };
}

async function bodyOf(context: ToolContext, contactId: string, words: string, link: string): Promise<string> {
  const contactFields = await contactValues(context, contactId, words);
  return fillMergeFields(/\{\{\s*link\s*\}\}/.test(words) ? words : `${words} {{link}}`, (field, spot) => (field === 'link' ? link : contactFields(field, spot)));
}

function senderOf(channel: RequestChannel, settings: ChannelSettings): Record<string, string> {
  if (settings.sender === null) return {};
  if (channel === 'email') return { from: settings.sender, ...(settings.senderName === null ? {} : { fromName: settings.senderName }) };
  return { channelAccountId: settings.sender };
}

async function planRepeat(db: ClientBase, context: ToolContext, request: Row, settings: ChannelSettings, from: number): Promise<string | null> {
  const repeats = Number(request['repeats'] ?? 0);
  if (settings.repeat.every <= 0 || repeats >= settings.maxRetries) return null;
  const at = from + waitMs({ value: settings.repeat.every, unit: settings.repeat.unit });
  await scheduleEvent(db, { key: repeatKey(request.id), type: 'review-requests.repeat-due', data: { requestId: request.id }, at: new Date(at), now: context.now(), tool: REPEAT_TOOL });
  return new Date(at).toISOString();
}

const SendOne = z.object({ channel: Channel, status: z.enum(['sent', 'blocked']), statusDetail: z.string().nullable(), request: ReviewRequest });

export function requestTools(sites: Sites): AnyTool[] {
  void sites;
  const send = recordTool({
    name: 'review-requests.send',
    title: 'Ask a Contact for a review',
    description:
      "Sends a Contact a review request by SMS, email or WhatsApp (channels for several at once, one message each) with a tracked link to the review page, through conversations.send (consent is checked as for any marketing message; a send it stops is recorded blocked with why). Each Channel's settings give its words (the live template), sender, delay and reminders, and a Channel turned off there is refused. A Contact asked in the last 30 days (the settings' days), or who already left a review, is skipped with the reason and nothing is sent, unless override is true. sourceId favours one review site in the link; collectorId sends a video collector's link instead; orderId asks the Contact to review what that order of theirs bought, the link opening its review form (payments.product-reviews.link), skipped once they reviewed all of it.",
    input: z.object({
      contactId: Id,
      channel: Channel.optional(),
      channels: z.array(Channel).min(1).max(3).optional().describe('Several Channels at once: one message (and one request) on each.'),
      override: z.boolean().optional().describe('Ask even though the Contact was asked recently or already left a review.'),
      message: z.string().trim().min(1).max(1_600).optional().describe("The words, instead of the Channel's live template; {{link}} is the review link, added at the end when left out."),
      purpose: Purpose.optional(),
      sourceId: Id.optional().describe('The review site the link favours, instead of the settings\' choice.'),
      collectorId: Id.optional().describe("A video collector whose link goes instead of the review page's."),
      orderId: Id.optional().describe("A store order of the Contact's: the link opens its review form, to review what it bought, instead of the review page."),
      bulkJobId: Id.optional().describe("The bulk run this request is part of (records.bulk.start's review-request action): a Wallet or spending cap that cannot cover it refuses it (quota_exceeded), so the run waits with this Contact not yet asked."),
    }),
    output: z.object({
      status: z.enum(['sent', 'blocked', 'skipped']),
      statusDetail: z.string().nullable(),
      request: ReviewRequest.nullable(),
      sends: z.array(SendOne),
    }),
    tables: ['review_requests'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    permission: { module: REPUTATION, action: 'send' },
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'],
    consent: true,
    includes: ['conversations.send', 'contacts.get', 'brands.theme.get', ORDER_LINK],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A message to one Contact.' },
    examples: [{ contactId: EXAMPLE_ID }, { contactId: EXAMPLE_ID, channel: 'email', override: true }, { contactId: EXAMPLE_ID, channels: ['sms', 'email'] }, { contactId: EXAMPLE_ID, orderId: EXAMPLE_ID, channels: ['email'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const settings = await settingsOf(db, place);
      await holdRecords(db, place, [input.contactId]);
      const contact = await visibleRecord(context, place, input.contactId);
      if (contact.kind !== 'contact') throw new ToolError({ code: 'not_found', message: 'Not found.' });
      const channels = [...new Set(input.channels ?? [input.channel ?? settings.channel])];
      const off = channels.filter((c) => !settings.channels[c].enabled);
      if (off.length > 0) {
        throw setupProblem(new ToolError({ code: 'invalid_input', message: `${off.map((c) => CHANNEL_WORDS[c]).join(' and ')} review requests are turned off; turn them on in Reputation's settings.`, fields: [{ path: input.channels === undefined ? 'channel' : 'channels', message: 'Turned off in the settings.' }] }));
      }
      if (input.orderId !== undefined && (input.collectorId !== undefined || input.sourceId !== undefined)) {
        throw invalid('orderId', 'A request about an order links to its review form, never a review site or a video collector.');
      }
      const order = input.orderId === undefined ? null : await orderLink(context, input.orderId);
      if (order !== null && order.contactId !== input.contactId) throw invalid('orderId', "This order is not this Contact's.");
      const outside = order !== null ? order.url : input.collectorId !== undefined ? await collectorLink(context, input.collectorId) : settings.customLink;
      const favoured = order !== null ? null : input.sourceId !== undefined ? await connectedSource(db, place, input.sourceId) : await nextSite(db, place, settings);
      if (outside === null && favoured === null) {
        throw setupProblem(new ToolError({ code: 'invalid_input', message: 'No review site is connected to ask for reviews on: connect one in Reputation first.' }));
      }
      if (input.override !== true) {
        const why = await skipReason(db, place, input.contactId, settings.cooldownDays, context.now(), order);
        const skipped = { status: 'skipped' as const, statusDetail: why, request: null, sends: [] };
        if (why !== null) return context.activity.recorded ? skipped : kept(context, skipped);
      }
      const purpose = input.purpose ?? 'marketing';
      const sends: z.input<typeof SendOne>[] = [];
      for (const channel of channels) {
        const channelSettings = settings.channels[channel];
        const slug = randomBytes(12).toString('hex');
        const link = outside === null ? await pageLink(context, db, place, slug) : order !== null || input.collectorId !== undefined ? outside : await trackedLink(context, slug);
        const { words, subject } = wordsFor(settings, channel, input.message ?? null, order !== null);
        const body = await bodyOf(context, input.contactId, words, link);
        const delay = waitMs(channelSettings.delay);
        const at = context.now() + delay;
        const sent = await context.tools.call('conversations.send', {
          contactId: input.contactId,
          channel,
          body,
          purpose,
          ...(channel === 'email' ? { subject, system: { action: { label: 'Leave a review', url: link } } } : {}),
          ...senderOf(channel, channelSettings),
          ...(delay > 0 ? { scheduledAt: new Date(at).toISOString() } : {}),
          ...dueWhileOrder(input.orderId),
          ...(input.bulkJobId === undefined ? {} : { bulkJobId: input.bulkJobId }),
        });
        let message: { id: string | null; status: string; statusDetail: string | null };
        if (sent.ok) message = sent.data as { id: string; status: string; statusDetail: string | null };
        else if (channels.length === 1 || sent.error.code === 'approval_required' || sent.error.code === 'quota_exceeded' || sent.error.code === 'internal') throw new ToolError(sent.error);
        else message = { id: null, status: 'blocked', statusDetail: sent.error.message };
        const blocked = message.status === 'blocked' || message.status === 'failed';
        const id = uuidv7();
        const next = blocked ? null : await planRepeat(db, context, { id, version: 1, repeats: 0 }, channelSettings, at);
        const row = await insertRow(db, place, REQUEST, {
          id,
          contact_id: input.contactId,
          source_id: blocked || outside !== null ? null : favoured,
          channel,
          status: blocked ? 'blocked' : 'sent',
          status_detail: blocked ? message.statusDetail : null,
          message_id: message.id,
          slug,
          requested_by: principalOf(context),
          sent_at: new Date(at).toISOString(),
          link_url: order !== null ? null : outside,
          only_site: !blocked && outside === null && (input.sourceId !== undefined || (!settings.balancing && settings.primarySourceId !== null && favoured === settings.primarySourceId)),
          collector_id: input.collectorId ?? null,
          order_id: input.orderId ?? null,
          words,
          purpose,
          next_repeat_at: next,
        });
        logChange(context, REQUEST, null, row);
        context.activity.event({
          type: blocked ? 'reputation.review-request.blocked' : 'reputation.review-request.sent',
          schemaVersion: 1,
          recordKind: 'contact',
          recordId: input.contactId,
          data: { requestId: row.id, contactId: input.contactId, channel, sourceId: (row['source_id'] as string | null) ?? null, orderId: input.orderId ?? null },
        });
        sends.push({ channel, status: blocked ? 'blocked' : 'sent', statusDetail: blocked ? message.statusDetail : null, request: await requestOut(context, db, place, row) });
      }
      const anySent = sends.some((s) => s.status === 'sent');
      const first = sends[0] ?? null;
      return {
        status: anySent ? ('sent' as const) : ('blocked' as const),
        statusDetail: anySent ? null : (first?.statusDetail ?? null),
        request: first?.request ?? null,
        sends,
      };
    },
  });

  const repeat = recordTool({
    name: REPEAT_TOOL,
    title: 'Send a review request again',
    description:
      "For the platform's timers only: a review request's next reminder on its Channel, as its settings say, until the Contact clicks the link, sends feedback or leaves a review, or the tries run out. It goes through conversations.send, so consent, the Send limit and the Wallet are that path's.",
    input: DueEvent,
    output: z.object({ requestId: Id.nullable(), status: z.enum(['sent', 'blocked', 'stopped']) }),
    tables: ['review_requests'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    principals: ['system'],
    platformCalls: ['conversations.send', 'contacts.get', 'brands.theme.get', ORDER_LINK],
    permission: { module: REPUTATION, action: 'send' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A message to one Contact.' },
    examples: [{ eventId: EXAMPLE_ID, type: 'review-requests.repeat-due', recordKind: null, recordId: null, data: { requestId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { requestId: null, status: 'stopped' as const };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['requestId'] === 'string' && Id.safeParse(input.data['requestId']).success ? input.data['requestId'] : null;
      if (id === null) return kept(context, none);
      const before = await takeAgain(db, "This request's Contact is being merged. The reminder is tried again.", async () => {
        const seen = await loadRow(db, place, REQUEST, id);
        if (!seen) return null;
        await holdRecords(db, place, [String(seen['contact_id'])]);
        const locked = await loadRow(db, place, REQUEST, id, true);
        if (!locked) return null;
        return locked['contact_id'] === seen['contact_id'] ? locked : MOVED_SINCE;
      });
      if (!before) return kept(context, none);
      const settings = await settingsOf(db, place);
      const channel = Channel.parse(before['channel']);
      const channelSettings = settings.channels[channel];
      const done = before['status'] !== 'sent' || before['clicked_at'] !== null || before['review_id'] !== null || before['feedback_at'] !== null;
      const orderId = (before['order_id'] as string | null | undefined) ?? null;
      const reviewed =
        orderId !== null
          ? await context.tools.call(ORDER_LINK, { orderId }).then((got) => !got.ok || (got.data as OrderLink).unreviewed === 0)
          : (await one<{ id: string }>(db, 'SELECT id FROM reviews WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND deleted_at IS NULL LIMIT 1', [place.subAccountId, place.accountId, before['contact_id']])) !== undefined;
      if (done || reviewed || input.missed === true || !channelSettings.enabled || Number(before['repeats']) >= channelSettings.maxRetries || channelSettings.repeat.every <= 0) {
        if (before['next_repeat_at'] === null) return kept(context, { requestId: before.id, status: 'stopped' as const });
        await changeRow(context, db, place, REQUEST, before, { next_repeat_at: null });
        return { requestId: before.id, status: 'stopped' as const };
      }
      const link = await linkOf(context, db, place, before, true);
      const { words, subject } = wordsFor(settings, channel, (before['words'] as string | null) ?? null, orderId !== null);
      const body = await bodyOf(context, String(before['contact_id']), words, link);
      const sent = await context.tools.call('conversations.send', {
        contactId: String(before['contact_id']),
        channel,
        body,
        purpose: (before['purpose'] as string | null) ?? 'marketing',
        ...(channel === 'email' ? { subject, system: { action: { label: 'Leave a review', url: link } } } : {}),
        ...senderOf(channel, channelSettings),
        ...dueWhileOrder(orderId),
      });
      if (!sent.ok && sent.error.code === 'internal') throw new ToolError(sent.error);
      const message = sent.ok ? (sent.data as { status: string; statusDetail: string | null }) : { status: 'blocked', statusDetail: sent.error.message };
      const blocked = message.status === 'blocked' || message.status === 'failed';
      const counted = { ...before, repeats: Number(before['repeats']) + 1 };
      const next = blocked ? null : await planRepeat(db, context, counted, channelSettings, context.now());
      await changeRow(context, db, place, REQUEST, before, { repeats: counted.repeats, next_repeat_at: next });
      context.activity.event({
        type: 'reputation.review-request.repeated',
        schemaVersion: 1,
        recordKind: 'contact',
        recordId: String(before['contact_id']),
        data: { requestId: before.id, channel, repeats: counted.repeats, blocked },
      });
      return { requestId: before.id, status: blocked ? ('blocked' as const) : ('sent' as const) };
    },
  });

  const messageStatus = recordTool({
    name: MESSAGE_STATUS_TOOL,
    title: "Follow a review request's message",
    description:
      "The platform's own job on each change of a Contact's message status: a review request to them recorded as sent whose message never went (blocked, failed or cancelled as it left, such as a delayed text after the person opted out) reads blocked with the message's reason, and its reminders stop.",
    input: EventJobInput,
    output: z.object({ blocked: z.number().int() }),
    tables: ['review_requests'],
    actionClass: 'irreversible',
    undo: { none: 'What became of a message stands.' },
    principals: ['system'],
    platformCalls: [MESSAGE_READ],
    onEvents: [MESSAGE_STATUS_EVENT],
    permission: { module: REPUTATION, action: 'send' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'A message to one Contact.' },
    examples: [{ eventId: EXAMPLE_ID, type: MESSAGE_STATUS_EVENT, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordKind !== 'contact' || input.recordId === null) return kept(context, { blocked: 0 });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const waiting = await rows<Row>(
        db,
        `SELECT * FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status = 'sent' AND message_id IS NOT NULL
            AND sent_at > now() - interval '30 days' ORDER BY sent_at DESC LIMIT 20 FOR UPDATE`,
        [place.subAccountId, place.accountId, input.recordId],
      );
      let blocked = 0;
      for (const request of waiting) {
        const got = await context.tools.call(MESSAGE_READ, { id: String(request['message_id']) });
        if (!got.ok) {
          if (got.error.code === 'internal') throw new ToolError(got.error);
          continue;
        }
        const message = got.data as { status?: unknown; statusDetail?: unknown };
        if (message.status !== 'blocked' && message.status !== 'failed' && message.status !== 'cancelled') continue;
        const detail = typeof message.statusDetail === 'string' && message.statusDetail !== '' ? message.statusDetail : 'Not sent: the message was stopped as it left.';
        await changeRow(context, db, place, REQUEST, request, { status: 'blocked', status_detail: detail.slice(0, 1_000), next_repeat_at: null });
        context.activity.event({
          type: 'reputation.review-request.blocked',
          schemaVersion: 1,
          recordKind: 'contact',
          recordId: String(request['contact_id']),
          data: { requestId: request.id, contactId: String(request['contact_id']), channel: String(request['channel']), sourceId: (request['source_id'] as string | null) ?? null },
        });
        blocked++;
      }
      return blocked === 0 ? kept(context, { blocked }) : { blocked };
    },
  });

  const list = recordTool({
    name: 'review-requests.list',
    title: 'List review requests',
    description:
      'Review requests sent, newest first, with what each Contact did: opened the page, picked a site, left a review. By Contact, status, Channel (sent via), progress or a search of the Contact\'s name, email or phone. Each names its Contact as you may see them. Only requests to Contacts you may see. count is every match.',
    input: z.object({
      contactId: Id.optional(),
      status: z.enum(['sent', 'blocked']).optional(),
      channel: Channel.optional().describe('Sent via this Channel.'),
      progress: z.enum(['waiting', 'clicked', 'reviewed']).optional().describe('waiting: not clicked yet; clicked: a site was picked and no review came yet; reviewed: a review came from it.'),
      query: z.string().trim().max(200).optional().describe("Words of the Contact's name, email or phone."),
      from: Instant.optional(),
      to: Instant.optional(),
      reminders: queryBoolean().optional().describe('Only requests with reminders still to go (true), or none (false).'),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ requests: z.array(ReviewRequest), count: z.number().int().nonnegative(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: ['contacts.get', 'contacts.list', 'brands.theme.get'],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Messages to Contacts.' },
    examples: [{}, { status: 'sent' }, { channel: 'sms', progress: 'clicked' }, { query: 'Ana' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.from !== undefined && input.to !== undefined && Date.parse(input.to) < Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const limit = input.limit ?? 50;
      const key = listKey(['review-requests', { ...input, cursor: undefined, limit: undefined }]);
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const params: unknown[] = [place.subAccountId, place.accountId];
      const where = ['q.sub_account_id = $1', 'q.account_id = $2'];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replaceAll('?', `$${params.length}`));
      };
      if (input.contactId !== undefined) add('q.contact_id = ?', input.contactId);
      if (input.status !== undefined) add('q.status = ?', input.status);
      if (input.channel !== undefined) add('q.channel = ?', input.channel);
      if (input.progress === 'waiting') where.push('q.clicked_at IS NULL AND q.review_id IS NULL');
      if (input.progress === 'clicked') where.push('q.clicked_at IS NOT NULL AND q.review_id IS NULL');
      if (input.progress === 'reviewed') where.push('q.review_id IS NOT NULL');
      if (input.from !== undefined) add('q.sent_at >= ?::timestamptz', input.from);
      if (input.to !== undefined) add('q.sent_at < ?::timestamptz', input.to);
      if (input.reminders !== undefined) where.push(input.reminders ? 'q.next_repeat_at IS NOT NULL' : 'q.next_repeat_at IS NULL');
      if (input.query !== undefined && input.query !== '') {
        const value = input.query;
        const found = await context.tools.call('contacts.list', {
          filter: { any: ['firstName', 'lastName', 'email', 'phone'].map((field) => ({ field, op: 'contains', value })) },
          limit: 500,
        });
        const ids = found.ok ? (found.data as { contacts: { id: string }[] }).contacts.map((c) => c.id) : [];
        add('q.contact_id = ANY (?::uuid[])', ids);
      }
      const candidates = await rows<{ contact_id: string }>(db, `SELECT DISTINCT q.contact_id FROM review_requests q WHERE ${where.join(' AND ')}`, params);
      const hidden = await unseenIds(context, place, candidates.map((r) => r.contact_id));
      if (hidden.size > 0) add('NOT (q.contact_id = ANY (?::uuid[]))', [...hidden]);
      params.push(limit, offset);
      const found = await rows<Row & { total: string }>(
        db,
        `SELECT q.*, count(*) OVER () AS total FROM review_requests q WHERE ${where.join(' AND ')} ORDER BY q.sent_at DESC, q.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      const count = Number(found[0]?.total ?? 0);
      const contactIds = [...new Set(found.map((r) => String(r['contact_id'])))];
      const names = await recordNames(db, place.subAccountId, contactIds, context.visibility);
      const people = new Map<string, { name: string | null; email: string | null; phone: string | null }>();
      for (const id of contactIds) {
        const got = await context.tools.call('contacts.get', { id });
        const c = got.ok && got.data !== null && typeof got.data === 'object' ? (got.data as Record<string, unknown>) : {};
        people.set(id, { name: names.get(id) ?? null, email: typeof c['email'] === 'string' ? c['email'] : null, phone: typeof c['phone'] === 'string' ? c['phone'] : null });
      }
      const out = [];
      for (const r of found) out.push(await requestOut(context, db, place, r, people.get(String(r['contact_id'])) ?? null));
      return { requests: out, count, cursor: offset + found.length < count ? writeCursor(offset + found.length, key) : null };
    },
  });

  const TemplateInput = z.object({
    id: Id.optional().describe('Keep this template (its id); a template without one is new.'),
    name: z.string().trim().min(1).max(100),
    subject: z.string().trim().max(200).nullable().optional(),
    body: z.string().trim().min(1).max(1_600),
    live: z.boolean().optional(),
  });
  const ChannelInput = z.object({
    enabled: z.boolean().optional(),
    delay: ChannelSettings.shape.delay.optional(),
    repeat: ChannelSettings.shape.repeat.optional(),
    maxRetries: ChannelSettings.shape.maxRetries.optional(),
    sender: z.string().trim().min(1).max(320).nullable().optional().describe('SMS and WhatsApp: a Channel account id of that Channel; email: the address it comes from. null for the usual one.'),
    senderName: z.string().trim().min(1).max(100).nullable().optional(),
    templates: z.array(TemplateInput).max(20).optional().describe('The whole list: one is live (the first, unless one says live).'),
  });

  const SettingsOut = z.object({
    channel: Channel,
    message: z.string().nullable(),
    subject: z.string().nullable(),
    cooldownDays: z.number().int(),
    shares: z.record(z.string(), z.number().int()),
    notifyUserIds: z.array(Id),
    balancing: z.boolean(),
    primarySourceId: Id.nullable(),
    customLink: z.string().nullable(),
    sms: ChannelSettings,
    email: ChannelSettings,
    whatsapp: ChannelSettings,
  });

  const updateSettings = recordTool({
    name: 'review-requests.settings.update',
    title: 'Change the review request settings',
    description:
      "Changes how review requests go and who hears of new reviews: the default Channel, the default words ({{link}} is the review link; {{contact.first_name|there}} and other Contact fields take fallbacks) and email subject, the days before a Contact may be asked again (30 by default), the review link (balancing on spreads requests across the connected sites by their shares, by source id, 0 leaving a site out; off favours primarySourceId; customLink sends a web address instead of the review page), each Channel's requests (sms, email, whatsapp: on or off, the delay after a request is made, a reminder every so often until clicked, the most reminders, the sender, the templates with one live), and the Users notified of each new review.",
    input: z.object({
      channel: Channel.optional(),
      message: z.string().trim().min(1).max(1_600).nullable().optional(),
      subject: z.string().trim().min(1).max(200).nullable().optional(),
      cooldownDays: z.number().int().min(0).max(365).optional(),
      shares: z.record(Id, z.number().int().min(0).max(100)).optional(),
      notifyUserIds: z.array(Id).max(100).optional(),
      balancing: z.boolean().optional(),
      primarySourceId: Id.nullable().optional(),
      customLink: z.string().trim().max(2_048).nullable().optional(),
      sms: ChannelInput.optional(),
      email: ChannelInput.optional(),
      whatsapp: ChannelInput.optional(),
    }),
    output: SettingsOut,
    tables: ['reputation_settings', 'review_sources'],
    actionClass: 'reversible',
    includes: ['users.get', 'channel-accounts.list'],
    permission: { module: REPUTATION, action: 'manage-settings' },
    copy: { snapshots: 'copy', sharedItems: 'not-applicable', reason: 'How the Sub-account asks for reviews.' },
    examples: [{ cooldownDays: 30 }, { channel: 'email', subject: 'How did we do?' }, { balancing: false }, { sms: { enabled: true, repeat: { every: 2, unit: 'days' }, maxRetries: 2 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let changedAny = false;
      if (input.notifyUserIds !== undefined) {
        for (const [i, userId] of input.notifyUserIds.entries()) {
          const here = await context.tools.call('users.get', { id: userId });
          if (!here.ok) throw invalid(`notifyUserIds.${i}`, 'Not a User of this Sub-account.');
        }
      }
      const row = await loadSettingsRow(db, place, true);
      const current = settingsFrom(row);
      const values: Record<string, unknown> = {};
      if (input.channel !== undefined) values['request_channel'] = input.channel;
      if (input.message !== undefined) values['request_message'] = input.message;
      if (input.subject !== undefined) values['request_subject'] = input.subject;
      if (input.cooldownDays !== undefined) values['cooldown_days'] = input.cooldownDays;
      if (input.notifyUserIds !== undefined) values['notify_user_ids'] = [...new Set(input.notifyUserIds)].sort();
      if (input.balancing !== undefined) values['balancing'] = input.balancing;
      if (input.primarySourceId !== undefined) {
        if (input.primarySourceId !== null) {
          const source = await loadRow(db, place, SOURCE, input.primarySourceId);
          if (!source || source['status'] === 'disconnected') throw invalid('primarySourceId', 'Not a connected review site of this Sub-account.');
        }
        values['primary_source_id'] = input.primarySourceId;
      }
      if (input.customLink !== undefined) values['custom_link'] = input.customLink === null || input.customLink === '' ? null : webLink(input.customLink);
      const channels = { ...current.channels };
      let channelsChanged = false;
      for (const name of ['sms', 'email', 'whatsapp'] as const) {
        const given = input[name];
        if (given === undefined) continue;
        channels[name] = await channelFrom(context, name, channels[name], given);
        channelsChanged = true;
      }
      if (channelsChanged) values['request_channels'] = channels;
      if (Object.keys(values).length > 0) {
        if (!row) {
          const made = await insertUnlessDefault(db, place, SETTINGS, { id: uuidv7(), ...values }, settingsFrom);
          if (made) logChange(context, SETTINGS, null, made);
          changedAny = made !== null;
        } else {
          changedAny = (await changeRow(context, db, place, SETTINGS, row, values)).changed || changedAny;
        }
      }
      if (input.shares !== undefined) {
        for (const [id, share] of Object.entries(input.shares)) {
          const source = await loadRow(db, place, SOURCE, id, true);
          if (!source) throw invalid(`shares.${id}`, 'Not a review site of this Sub-account.');
          const { changed } = await changeRow(context, db, place, SOURCE, source, { share });
          changedAny = changed || changedAny;
        }
      }
      const out = await settingsAnswer(db, place);
      return changedAny ? out : kept(context, out);
    },
  });

  const getSettings = recordTool({
    name: 'review-requests.settings.get',
    title: 'Read the review request settings',
    description: "How review requests go and who hears of new reviews: the review link (balancing and each connected site's share, the favoured site, a custom link) and each Channel's requests (on or off, delay, reminders, sender, templates).",
    input: z.object({}),
    output: SettingsOut,
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{}],
    handler: async (_input, context) => settingsAnswer(dbOf(context), placeOf(context.tenant)),
  });

  return [send, repeat, messageStatus, list, updateSettings, getSettings];
}

function webLink(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return url.href;
  } catch {
  }
  throw invalid('customLink', 'Give a web address starting with https://.');
}

export async function channelFrom(context: ToolContext, name: RequestChannel, current: ChannelSettings, given: z.input<typeof ChannelSettings> | Record<string, unknown>): Promise<ChannelSettings> {
  const change = given as Partial<{ enabled: boolean; delay: ChannelSettings['delay']; repeat: ChannelSettings['repeat']; maxRetries: number; sender: string | null; senderName: string | null; templates: { id?: string; name: string; subject?: string | null; body: string; live?: boolean }[] }>;
  const next: ChannelSettings = {
    enabled: change.enabled ?? current.enabled,
    delay: change.delay ?? current.delay,
    repeat: change.repeat ?? current.repeat,
    maxRetries: change.maxRetries ?? current.maxRetries,
    sender: change.sender === undefined ? current.sender : change.sender,
    senderName: change.senderName === undefined ? current.senderName : change.senderName,
    templates: current.templates,
  };
  if (change.sender !== undefined && change.sender !== null) {
    if (name === 'email') {
      if (!z.email().safeParse(change.sender).success) throw invalid(`${name}.sender`, 'Give the email address requests come from.');
    } else {
      const accounts = await context.tools.call('channel-accounts.list', { channel: name });
      const held = accounts.ok ? (accounts.data as { channelAccounts: { id: string }[] }).channelAccounts : [];
      if (!held.some((a) => a.id === change.sender)) throw invalid(`${name}.sender`, `Not a ${CHANNEL_WORDS[name]} Channel account of this Sub-account.`);
    }
  }
  if (change.templates !== undefined) {
    if (change.templates.filter((t) => t.live === true).length > 1) throw invalid(`${name}.templates`, 'Only one template can be live at a time: mark one template live.');
    const liveAt = Math.max(0, change.templates.findIndex((t) => t.live === true));
    const ids = new Set<string>();
    next.templates = change.templates.map((t, i): RequestTemplate => {
      const same = current.templates.find((k) => !ids.has(k.id) && k.name === t.name && k.body === t.body);
      const id = t.id !== undefined && !ids.has(t.id) ? t.id : (same?.id ?? uuidv7());
      ids.add(id);
      return { id, name: t.name, subject: name === 'email' ? (t.subject ?? null) : null, body: t.body, live: i === liveAt };
    });
  }
  return next;
}

async function settingsAnswer(db: ClientBase, place: Place) {
  const s = await settingsOf(db, place);
  const sources = await rows<{ id: string; share: number }>(db, `SELECT id, share FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status <> 'disconnected' ORDER BY connected_at, id`, [
    place.subAccountId,
    place.accountId,
  ]);
  return {
    channel: s.channel,
    message: s.message,
    subject: s.subject,
    cooldownDays: s.cooldownDays,
    shares: Object.fromEntries(sources.map((r) => [r.id, Number(r.share)])),
    notifyUserIds: s.notifyUserIds,
    balancing: s.balancing,
    primarySourceId: s.primarySourceId,
    customLink: s.customLink,
    sms: s.channels.sms,
    email: s.channels.email,
    whatsapp: s.channels.whatsapp,
  };
}

export async function contactValues(context: ToolContext, contactId: string, words = ''): Promise<(field: string, spot?: MergeSpot) => string | undefined> {
  const used = mergeFieldsIn(words);
  const custom = await customValuesFor(context, used);
  const got = await context.tools.call('contacts.get', { id: contactId });
  const c = got.ok && got.data !== null && typeof got.data === 'object' ? got.data : null;
  const country = c === null ? undefined : await contactPhoneCountry(dbOf(context), placeOf(context.tenant), used);
  return (field, spot) => custom(field, spot) ?? (c === null ? undefined : (contactMergeText(c, field, { spot, country }) ?? undefined));
}
