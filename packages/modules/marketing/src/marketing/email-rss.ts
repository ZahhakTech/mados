// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, scheduledBy, takeDue } from '@mados/engine';
import { cleanHtml } from '@mados/pages';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, unseenIds, type Place, type RecordUndoTarget } from '@mados/record-core';
import { escapeHtml, safeUrl } from '@mados/shared';
import { addDays, BoundedOffsetInstant, dateOf, instantAt, isTimeZone, weekdayOf } from '@mados/shared/local-time';
import { NeedsPerson, notByAPerson, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { FeedItem, FeedReader } from '../feeds.ts';
import { answerOf } from '../outside.ts';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, undoTarget, type ObjectKind, type Row } from '../objects.ts';
import { MARKETING, keptSender, zoneHere } from './common.ts';
import { AudienceIn, DOMAINS_READ, LIST_READ, PREVIEW, Purpose, TEMPLATE_READ, audienceOf, chosenIn, keptAudience, read, recipientsOf, senderOk, shownAudience, type Audience } from './email-campaigns.ts';
import { BULK_START, BUSINESSES, needsPostalAddress } from './email-sends.ts';

export const RSS: ObjectKind = {
  kind: 'email-rss-campaign',
  table: 'email_rss_campaigns',
  columns: ['name', 'feed_url', 'feed_title', 'template_id', 'template_name', 'subject', 'from_address', 'from_name', 'audience', 'purpose', 'mode', 'every', 'weekday', 'at_time', 'time_zone', 'status', 'scheduled_by', 'deleted_at'],
  remove: 'trash',
  stamped: true,
  sends: {
    going: (row) => row['deleted_at'] === null && row['status'] === 'active',
    carries: ['feed_url', 'template_id', 'subject', 'from_address', 'from_name', 'audience', 'purpose', 'mode', 'every', 'weekday', 'at_time', 'time_zone'],
    ask: (row) => ({ kind: 'bulk-send', words: `Changing the RSS email Campaign "${text(row['name'])}", which sends its feed's new items to its audience on its own, changes what it sends, to whom or when; it needs a person's approval.` }),
  },
};

export const RSS_TOOL = 'email-campaigns.rss.check';
const SEND_TOOL = 'email-campaigns.schedule';
const checkKey = (id: string) => `${RSS_TOOL}:${id}`;
const attentionKey = (id: string) => `email-rss-failing:email-rss-campaign:${id}`;
const MAX_ITEMS = 20;
const Instant = BoundedOffsetInstant;
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time as HH:MM.');
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "Sends a Sub-account's own feed to its own Contacts." } as const;

const Schedule = z.object({
  every: z.enum(['day', 'week']),
  weekday: z.number().int().min(0).max(6).optional().describe('For every week: 0 is Sunday, 6 Saturday; Monday when absent.'),
  time: Time.describe("In the Sub-account's time zone."),
});
type Schedule = z.infer<typeof Schedule>;

const PartOut = z.object({ smartLists: z.array(z.object({ id: Id, name: z.string() })), tags: z.array(z.string()), contactIds: z.array(Id) });
const RssCampaign = z.object({
  id: Id,
  name: z.string(),
  feedUrl: z.string(),
  feedTitle: z.string(),
  templateId: Id,
  templateName: z.string(),
  subject: z.string().describe("The emails' subject; the template's when empty. {{rss.title}} is the feed's title, {{rss.item.title}} an item's (one email per item)."),
  from: z.string().nullable(),
  fromName: z.string().nullable(),
  audience: PartOut.extend({ exclude: PartOut }),
  purpose: z.string(),
  mode: z.enum(['digest', 'each']),
  schedule: z.object({ every: z.enum(['day', 'week']), weekday: z.number().int().nullable(), time: z.string(), timeZone: z.string() }),
  status: z.enum(['active', 'paused', 'waiting-approval']).describe('active or paused (update with active); waiting-approval is not used now: an agent\'s Campaign is approved by a person before it is made.'),
  lastCheckedAt: Instant.nullable(),
  lastSentAt: Instant.nullable(),
  nextCheckAt: Instant.nullable(),
  failingSince: Instant.nullable(),
  lastError: z.string().nullable(),
  bulkJobIds: z.array(Id).describe('Each send, oldest first (records.bulk.get reads one).'),
  createdAt: Instant,
  updatedAt: Instant,
});

const emptyPart = { smartLists: [], tags: [], contactIds: [] };

function audienceIn(row: Row): Audience {
  const a = (row['audience'] ?? {}) as Partial<Audience>;
  const part = (p: Partial<Audience['exclude']> | undefined) => ({ smartLists: Array.isArray(p?.smartLists) ? p.smartLists : [], tags: Array.isArray(p?.tags) ? p.tags : [], contactIds: Array.isArray(p?.contactIds) ? p.contactIds : [] });
  return { ...part(a), exclude: part(a.exclude ?? emptyPart) };
}

async function rssOut(context: ToolContext, found: readonly Row[]): Promise<z.input<typeof RssCampaign>[]> {
  const hidden = await unseenIds(context, placeOf(context.tenant), found.flatMap((row) => chosenIn(audienceIn(row))));
  return found.map((row) => rssShown(row, hidden));
}

async function oneRssOut(context: ToolContext, row: Row): Promise<z.input<typeof RssCampaign>> {
  const [out] = await rssOut(context, [row]);
  if (!out) throw new Error(`RSS email Campaign ${row.id} has no answer`);
  return out;
}

function rssShown(row: Row, hidden: ReadonlySet<string>): z.input<typeof RssCampaign> {
  const status = row['status'];
  return {
    id: row.id,
    name: text(row['name']),
    feedUrl: text(row['feed_url']),
    feedTitle: text(row['feed_title']),
    templateId: String(row['template_id']),
    templateName: text(row['template_name']),
    subject: text(row['subject']),
    from: (row['from_address'] as string | null) ?? null,
    fromName: (row['from_name'] as string | null) ?? null,
    audience: shownAudience(audienceIn(row), hidden),
    purpose: text(row['purpose']) || 'marketing',
    mode: row['mode'] === 'each' ? 'each' : 'digest',
    schedule: { every: row['every'] === 'week' ? 'week' : 'day', weekday: typeof row['weekday'] === 'number' ? row['weekday'] : null, time: text(row['at_time']), timeZone: text(row['time_zone']) },
    status: status === 'paused' || status === 'waiting-approval' ? status : 'active',
    lastCheckedAt: isoOrNull(row['last_checked_at']),
    lastSentAt: isoOrNull(row['last_sent_at']),
    nextCheckAt: isoOrNull(row['next_check_at']),
    failingSince: isoOrNull(row['failing_since']),
    lastError: (row['last_error'] as string | null) ?? null,
    bulkJobIds: (row['bulk_job_ids'] as string[] | null) ?? [],
    createdAt: isoOrNull(row['created_at']) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row['updated_at']) ?? new Date(0).toISOString(),
  };
}

export function nextCheck(schedule: { every: string; weekday: number | null; time: string }, zone: string, after: number): number {
  const tz = isTimeZone(zone) ? zone : 'UTC';
  const today = dateOf(after, tz);
  for (let d = 0; d <= 8; d++) {
    const date = addDays(today, d);
    if (schedule.every === 'week' && weekdayOf(date) !== (schedule.weekday ?? 1)) continue;
    const at = instantAt(date, schedule.time, tz);
    if (at > after) return at;
  }
  return after + 7 * 86_400_000;
}

function pollTimingChanged(before: Row | undefined, row: Row): boolean {
  return !before || ['status', 'deleted_at', 'every', 'weekday', 'at_time', 'time_zone'].some((key) => !sameStored(before[key], row[key]));
}

async function keepChecking(db: ClientBase, place: Place, row: Row, nowMs: number): Promise<void> {
  if (row['status'] !== 'active' || row['deleted_at'] !== null) {
    await cancelEvents(db, checkKey(row.id));
    await db.query('UPDATE email_rss_campaigns SET next_check_at = NULL WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
    return;
  }
  const at = nextCheck({ every: String(row['every']), weekday: typeof row['weekday'] === 'number' ? row['weekday'] : null, time: text(row['at_time']) }, text(row['time_zone']), nowMs);
  await scheduleEvent(db, { key: checkKey(row.id), type: 'email-campaigns.rss.check-due', data: { campaignId: row.id }, at: new Date(at), now: nowMs, tool: RSS_TOOL });
  await db.query('UPDATE email_rss_campaigns SET next_check_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, new Date(at).toISOString()]);
}

export function rssUndo(now: () => number): RecordUndoTarget {
  return undoTarget(RSS, {
    async after(db, place, was, row, state) {
      if (!row) return;
      if (was && was['feed_url'] !== row['feed_url'] && state && typeof state === 'object' && !('feed_title' in state)) {
        await db.query("UPDATE email_rss_campaigns SET feed_title = '' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3", [place.subAccountId, place.accountId, row.id]);
      }
      if (pollTimingChanged(was, row)) await keepChecking(db, place, row, now());
    },
  });
}

async function markSeen(db: ClientBase, place: Place, campaignId: string, keys: readonly string[], jobId: string | null): Promise<void> {
  for (const key of keys) {
    await db.query(
      `INSERT INTO email_rss_items (sub_account_id, account_id, campaign_id, item_key, bulk_job_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sub_account_id, account_id, campaign_id, item_key) DO NOTHING`,
      [place.subAccountId, place.accountId, campaignId, key.slice(0, 2_000), jobId],
    );
  }
}

async function seenKeys(db: ClientBase, place: Place, campaignId: string): Promise<Set<string>> {
  const found = await rows<{ item_key: string }>(db, 'SELECT item_key FROM email_rss_items WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3', [place.subAccountId, place.accountId, campaignId]);
  return new Set(found.map((r) => r.item_key));
}

/** @outside */
async function readNow(feeds: FeedReader, url: string): Promise<{ title: string; items: FeedItem[] }> {
  const got = await feeds.read(url);
  if (!got.ok) throw invalid('feedUrl', got.reason);
  return { title: got.title, items: got.items };
}

const linkOf = (item: FeedItem): string | null => (item.link === null ? null : safeUrl(item.link));

function itemHtml(item: FeedItem): string {
  const link = linkOf(item);
  const title = escapeHtml(item.title || link || 'New post');
  const body = cleanHtml(item.html).trim();
  return [
    `<h3>${link === null ? title : `<a href="${escapeHtml(link)}">${title}</a>`}</h3>`,
    body !== '' ? body : item.summary !== '' ? `<p>${escapeHtml(item.summary)}</p>` : '',
    link === null ? '' : `<p><a href="${escapeHtml(link)}">Read more</a></p>`,
  ]
    .filter((part) => part !== '')
    .join('\n');
}

const itemText = (item: FeedItem): string => [item.title, item.summary, linkOf(item)].filter((part): part is string => part !== null && part !== '').join('\n');

function variablesOf(feedTitle: string, feedUrl: string, items: readonly FeedItem[]): Record<string, string> {
  const out: Record<string, string> = {
    'rss.title': feedTitle.slice(0, 1_000),
    'rss.link': feedUrl,
    'rss.count': String(items.length),
    'rss.items': items.map(itemText).join('\n\n').slice(0, 200_000),
    'rss.items.html': items.map(itemHtml).join('\n<hr>\n').slice(0, 200_000),
  };
  const only = items.length === 1 ? items[0] : undefined;
  if (only !== undefined) {
    out['rss.item.title'] = only.title.slice(0, 1_000);
    out['rss.item.link'] = linkOf(only) ?? '';
    out['rss.item.summary'] = only.summary;
    out['rss.item.html'] = itemHtml(only).slice(0, 200_000);
  }
  return out;
}

const isAgent = (context: ToolContext): boolean => notByAPerson(context);

export function emailRssTools(feeds: FeedReader): AnyTool[] {
  const Fields = {
    name: z.string().trim().min(1).max(200),
    feedUrl: z.url().max(2_000),
    templateId: Id,
    subject: z.string().trim().max(998).optional(),
    from: z.email().max(320).nullable().optional(),
    fromName: z.string().trim().max(200).nullable().optional(),
    audience: AudienceIn,
    purpose: Purpose.optional(),
    mode: z.enum(['digest', 'each']).describe('digest: one email listing the new items; each: one email per item.'),
    schedule: Schedule,
  };
  const sends = () => [{ tool: SEND_TOOL, input: { id: EXAMPLE_ID } }];

  const create = recordTool({
    name: 'email-campaigns.rss.create',
    title: 'Create an RSS email Campaign',
    description:
      "Creates an RSS email Campaign: a feed checked every day or every week (a weekday) at a time in the Sub-account's zone, whose new items go to an audience through an Email template, one digest or one email per item ({{rss.items}} as text, {{rss.items.html}} in a Custom HTML block, {{rss.title}}, {{rss.item.title}}...). The feed is read now (refused, naming why, when it is no feed or its address is private), and what it holds now is not sent. Nothing is sent or charged when nothing is new, and an item is never sent twice. An internal agent's waits for a person's approval before it is set up.",
    input: z.object(Fields),
    output: RssCampaign,
    tables: ['email_rss_campaigns', 'email_rss_items'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    performs: sends,
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: [TEMPLATE_READ, DOMAINS_READ, LIST_READ, BUSINESSES, 'settings.get'],
    copy: COPY,
    examples: [
      {
        name: 'Weekly blog digest',
        feedUrl: 'https://blog.example.com/feed.xml',
        templateId: EXAMPLE_ID,
        audience: { tags: ['newsletter'] },
        mode: 'digest',
        schedule: { every: 'week', weekday: 1, time: '09:00' },
      },
    ],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      if (isAgent(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `The RSS email Campaign "${input.name}" sends the new items of ${input.feedUrl} to its audience ${input.schedule.every === 'day' ? 'every day' : 'every week'} on its own; setting it up needs a person's approval.`);
      }
      const template = await read<{ id: string; name: string }>(context, TEMPLATE_READ, { id: input.templateId });
      if (input.from) await senderOk(context, input.from);
      await needsPostalAddress(context, input.purpose ?? 'marketing');
      const audience = await audienceOf(context, input.audience);
      const feed = await context.outside(() => readNow(feeds, input.feedUrl), { again: 'reads' });
      const db = dbOf(context);
      const nowMs = context.now();
      const row = await insertRow(db, place, RSS, {
        id: uuidv7(),
        name: input.name,
        feed_url: input.feedUrl,
        feed_title: feed.title,
        template_id: template.id,
        template_name: text(template.name),
        subject: input.subject ?? '',
        from_address: input.from ?? null,
        from_name: input.fromName ?? null,
        audience,
        purpose: input.purpose ?? 'marketing',
        mode: input.mode,
        every: input.schedule.every,
        weekday: input.schedule.every === 'week' ? (input.schedule.weekday ?? 1) : null,
        at_time: input.schedule.time,
        time_zone: await zoneHere(context),
        status: 'active',
        scheduled_by: scheduledBy(context.tenant, SEND_TOOL),
        created_by: principalOf(context),
      });
      logChange(context, RSS, null, row);
      await markSeen(db, place, row.id, feed.items.map((i) => i.key), null);
      await keepChecking(db, place, row, nowMs);
      context.activity.event({ type: 'marketing.email-rss.created', schemaVersion: 1, data: { campaignId: row.id, status: String(row['status']) } });
      return oneRssOut(context, (await loadRow(db, place, RSS, row.id)) ?? row);
    },
  });

  const update = recordTool({
    name: 'email-campaigns.rss.update',
    title: 'Change an RSS email Campaign',
    description:
      "Changes an RSS email Campaign: its feed (read now, and what it holds now is not sent), template, subject, sender, audience, Purpose, digest or one per item, schedule, or sets it going or pauses it (active). An internal agent's setting it going, or changing what an active one sends, to whom or when, waits for a person. Logged and undone.",
    input: z.object({
      id: Id,
      name: Fields.name.optional(),
      feedUrl: Fields.feedUrl.optional(),
      templateId: Id.optional(),
      subject: Fields.subject,
      from: Fields.from,
      fromName: Fields.fromName,
      audience: AudienceIn.optional(),
      purpose: Purpose.optional(),
      mode: Fields.mode.optional(),
      schedule: Schedule.optional(),
      active: z.boolean().optional().describe('true sets it going (or back on), false pauses it.'),
    }),
    output: RssCampaign,
    tables: ['email_rss_campaigns', 'email_rss_items'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    performs: (input) => (input.active === true ? sends() : []),
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: [TEMPLATE_READ, DOMAINS_READ, LIST_READ, BUSINESSES, 'settings.get'],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, active: false }, { id: EXAMPLE_ID, schedule: { every: 'day', time: '08:00' } }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      let before = await loadRow(db, place, RSS, input.id, true);
      if (!before || before['deleted_at'] !== null) throw notFound();
      if (input.active === true && isAgent(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `Setting the RSS email Campaign "${text(before['name'])}" going sends its feed's new items to its audience on its own; it needs a person's approval.`);
      }
      const values: Record<string, unknown> = {};
      if (input.name !== undefined) values['name'] = input.name;
      if (input.templateId !== undefined && input.templateId !== before['template_id']) {
        const template = await read<{ id: string; name: string }>(context, TEMPLATE_READ, { id: input.templateId });
        values['template_id'] = template.id;
        values['template_name'] = text(template.name);
      }
      if (input.subject !== undefined) values['subject'] = input.subject;
      if (input.from !== undefined) {
        if (input.from !== null && input.from !== before['from_address']) await senderOk(context, input.from);
        values['from_address'] = input.from;
      }
      if (input.fromName !== undefined) values['from_name'] = input.fromName;
      if (input.audience !== undefined) values['audience'] = await keptAudience(context, await audienceOf(context, input.audience, audienceIn(before)), audienceIn(before));
      if (input.purpose !== undefined) values['purpose'] = input.purpose;
      if (input.mode !== undefined) values['mode'] = input.mode;
      if (input.schedule !== undefined) {
        values['every'] = input.schedule.every;
        values['weekday'] = input.schedule.every === 'week' ? (input.schedule.weekday ?? 1) : null;
        values['at_time'] = input.schedule.time;
      }
      let feed: { title: string; items: FeedItem[] } | null = null;
      if (input.feedUrl !== undefined && input.feedUrl !== before['feed_url']) {
        const url = input.feedUrl;
        feed = await context.outside(() => readNow(feeds, url), { again: 'reads' });
        db = dbOf(context);
        const again = await loadRow(db, place, RSS, input.id, true);
        if (!again || again['deleted_at'] !== null) throw notFound();
        before = again;
        values['feed_url'] = input.feedUrl;
        values['feed_title'] = feed.title;
      }
      if (input.active !== undefined) {
        const going = input.active ? 'active' : 'paused';
        if (going !== before['status']) {
          if (going === 'active') {
            await needsPostalAddress(context, String(values['purpose'] ?? before['purpose']));
            values['scheduled_by'] = scheduledBy(context.tenant, SEND_TOOL);
          }
          values['status'] = going;
        }
      } else if (Object.keys(values).some((k) => k !== 'name') && before['status'] === 'active') {
        values['scheduled_by'] = scheduledBy(context.tenant, SEND_TOOL) ?? keptSender(before['scheduled_by']);
      }
      const { row, changed } = await changeRow(context, db, place, RSS, before, values);
      if (feed !== null) {
        await markSeen(db, place, row.id, feed.items.map((i) => i.key), null);
      }
      if (!changed) return kept(context, await oneRssOut(context, row));
      if (pollTimingChanged(before, row)) await keepChecking(db, place, row, context.now());
      return oneRssOut(context, (await loadRow(db, place, RSS, row.id)) ?? row);
    },
  });

  const get = recordTool({
    name: 'email-campaigns.rss.get',
    title: 'Read an RSS email Campaign',
    description: 'One RSS email Campaign: its feed, template, audience, schedule, status, its last and next check, its sends, and the feed\'s error when it is failing.',
    input: z.object({ id: Id }),
    output: RssCampaign,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await loadRow(dbOf(context), placeOf(context.tenant), RSS, input.id);
      if (!row || row['deleted_at'] !== null) throw notFound();
      return oneRssOut(context, row);
    },
  });

  const list = recordTool({
    name: 'email-campaigns.rss.list',
    title: 'List RSS email Campaigns',
    description: "The Sub-account's RSS email Campaigns, newest first.",
    input: z.object({ status: z.enum(['active', 'paused', 'waiting-approval']).optional() }),
    output: z.object({ campaigns: z.array(RssCampaign) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<Row>(dbOf(context), 'SELECT * FROM email_rss_campaigns WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR status = $3) ORDER BY created_at DESC, id DESC LIMIT 200', [
        place.subAccountId,
        place.accountId,
        input.status ?? null,
      ]);
      return { campaigns: await rssOut(context, found) };
    },
  });

  const check = recordTool({
    name: RSS_TOOL,
    title: "Send an RSS email Campaign's new items",
    description:
      "For the platform's timers only: at each scheduled time the feed is read and its items never sent go to the audience (one digest, or one email per item), through the bulk send for whoever set the Campaign going; nothing new sends nothing. A feed that cannot be read sends nothing and goes to Needs attention with its error.",
    input: DueEvent,
    output: z.object({ campaignId: Id.nullable(), items: z.number().int(), bulkJobIds: z.array(Id), failing: z.boolean() }),
    tables: ['email_rss_campaigns', 'email_rss_items'],
    actionClass: 'irreversible',
    undo: { none: 'Emails that went cannot be taken back; pause the Campaign to send no more.' },
    principals: ['system'],
    platformCalls: [PREVIEW, LIST_READ, TEMPLATE_READ, BULK_START],
    permission: { module: MARKETING, action: 'send' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'email-campaigns.rss.check-due', recordKind: null, recordId: null, data: { campaignId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { campaignId: null, items: 0, bulkJobIds: [], failing: false };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['campaignId'] === 'string' && Id.safeParse(input.data['campaignId']).success ? input.data['campaignId'] : null;
      if (id === null) return kept(context, none);
      const first = await loadRow(db, place, RSS, id);
      if (!first || first['deleted_at'] !== null || first['status'] !== 'active') return kept(context, { ...none, campaignId: id });
      const nowMs = context.now();
      const nowIso = new Date(nowMs).toISOString();
      const url = text(first['feed_url']);
      const got = await context.outside(() => answerOf(() => feeds.read(url)), { again: 'reads' });
      db = dbOf(context);
      const row = await loadRow(db, place, RSS, id, true);
      if (!row || row['deleted_at'] !== null || row['status'] !== 'active') return kept(context, { ...none, campaignId: id });
      if (row['feed_url'] !== url) {
        await keepChecking(db, place, row, context.now());
        return kept(context, { ...none, campaignId: id });
      }
      const name = text(row['name']);
      if (!got.ok) {
        await db.query('UPDATE email_rss_campaigns SET last_checked_at = $4, failing_since = coalesce(failing_since, $4), last_error = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, nowIso, got.reason]);
        context.activity.event({
          type: 'marketing.email-rss.failed',
          schemaVersion: 1,
          data: {
            campaignId: id,
            reason: got.reason,
            attention: {
              key: attentionKey(id),
              kind: 'email-rss-failing',
              title: `The feed of the RSS email Campaign "${name}" could not be read`,
              detail: `${got.reason} Nothing was sent; the next check tries again. Fix its feed address, or pause it.`,
              about: { kind: RSS.kind, id },
              fix: { label: 'Pause it', tool: 'email-campaigns.rss.update', input: { id, active: false }, url: null },
              right: { module: MARKETING, action: 'edit' },
            },
          },
        });
        await keepChecking(db, place, row, nowMs);
        return { campaignId: id, items: 0, bulkJobIds: [], failing: true };
      }
      const wasFailing = row['failing_since'] !== null;
      const seen = await seenKeys(db, place, id);
      const fresh = got.items.filter((item) => !seen.has(item.key.slice(0, 2_000))).slice(0, MAX_ITEMS).reverse();
      const jobIds: string[] = [];
      let failed: string | null = null;
      if (fresh.length > 0) {
        try {
          const ids = await recipientsOf(context, audienceIn(row));
          if (ids.length > 0) {
            const batches = row['mode'] === 'each' ? fresh.map((item) => [item]) : [fresh];
            for (const items of batches) {
              const jobId = await startRssSend(context, row, ids, got.title || text(row['feed_title']), items);
              jobIds.push(jobId);
              await markSeen(db, place, id, items.map((i) => i.key), jobId);
            }
          } else {
            await markSeen(db, place, id, fresh.map((i) => i.key), null);
          }
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          failed = error.message;
        }
      }
      await db.query(
        `UPDATE email_rss_campaigns SET last_checked_at = $4, last_sent_at = CASE WHEN $5::int > 0 THEN $4 ELSE last_sent_at END,
           failing_since = CASE WHEN $6::text IS NULL THEN NULL ELSE coalesce(failing_since, $4) END, last_error = $6,
           bulk_job_ids = bulk_job_ids || $7::uuid[]
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, id, nowIso, jobIds.length, failed, jobIds],
      );
      await keepChecking(db, place, row, nowMs);
      if (failed !== null) {
        context.activity.event({
          type: 'marketing.email-rss.failed',
          schemaVersion: 1,
          data: {
            campaignId: id,
            reason: failed,
            attention: {
              key: attentionKey(id),
              kind: 'email-rss-failing',
              title: `The RSS email Campaign "${name}" could not send its new items`,
              detail: `${failed} Its new items wait for the next check.`,
              about: { kind: RSS.kind, id },
              fix: { label: 'Pause it', tool: 'email-campaigns.rss.update', input: { id, active: false }, url: null },
              right: { module: MARKETING, action: 'edit' },
            },
          },
        });
        return { campaignId: id, items: 0, bulkJobIds: jobIds, failing: true };
      }
      if (fresh.length === 0 && !wasFailing) return kept(context, { campaignId: id, items: 0, bulkJobIds: [], failing: false });
      context.activity.event({
        type: 'marketing.email-rss.sent',
        schemaVersion: 1,
        data: { campaignId: id, items: fresh.length, bulkJobIds: jobIds, ...(wasFailing ? { attentionResolved: attentionKey(id) } : {}) },
      });
      return { campaignId: id, items: fresh.length, bulkJobIds: jobIds, failing: false };
    },
  });

  return [create, update, get, list, check];
}

async function startRssSend(context: ToolContext, row: Row, ids: readonly string[], feedTitle: string, items: readonly FeedItem[]): Promise<string> {
  const templateId = String(row['template_id']);
  const template = await read<{ id: string; version?: number }>(context, TEMPLATE_READ, { id: templateId });
  const subject = text(row['subject']);
  const sender = keptSender(row['scheduled_by']);
  const job = await read<{ id: string }>(context, BULK_START, {
    kind: 'contact',
    selection: { ids: [...ids] },
    action: {
      type: 'send',
      channel: 'email',
      body: '',
      ...(subject === '' ? {} : { subject }),
      emailTemplateId: templateId,
      ...(typeof template.version === 'number' && template.version > 0 ? { emailTemplateVersion: template.version } : {}),
      ...(typeof row['from_address'] === 'string' ? { from: row['from_address'] } : {}),
      ...(typeof row['from_name'] === 'string' ? { fromName: row['from_name'] } : {}),
      purpose: text(row['purpose']) || 'marketing',
      variables: variablesOf(feedTitle, text(row['feed_url']), items),
    },
    ...(sender === null ? {} : { sender }),
    source: { module: MARKETING, id: row.id },
  });
  return job.id;
}

export async function rssRow(db: ClientBase, place: Place, id: string): Promise<Row | undefined> {
  return one<Row>(db, 'SELECT * FROM email_rss_campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
}
