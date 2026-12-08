// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, cancelEvents, scheduleEvent, scheduledBy, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, placeOf, recordTool, rows, type Place, requireRight } from '@mados/record-core';
import { NeedsPerson, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { addDays, BoundedOffsetInstant, dateOf, instantAt, isTimeZone, weekdayOf } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { FeedItem, FeedReader } from '../feeds.ts';
import { answerOf } from '../outside.ts';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, principalOf, sameStored, text, type ObjectKind, type Row } from '../objects.ts';
import { CAMPAIGN, MARKETING, SCHEDULE_TOOL, postsActions, zoneHere, type Networks, type PostContent } from './common.ts';
import { POST_VALUE_READS, checkedAsSent, filledProblems, withValueNames } from './post-values.ts';
import { queuePost } from './posts.ts';

export const FEED: ObjectKind = {
  kind: 'social-feed',
  table: 'social_feeds',
  columns: ['url', 'title', 'account_ids', 'mode', 'format', 'slots', 'time_zone', 'active', 'scheduled_by', 'deleted_at'],
  remove: 'trash',
  stamped: true,
  jsonArrays: ['slots'],
  sends: {
    going: (row) => row['deleted_at'] === null && row['active'] === true && row['mode'] === 'schedule',
    carries: ['url', 'account_ids', 'mode', 'format', 'slots', 'time_zone'],
    ask: (row) => ({ kind: 'bulk-send', words: `Changing the feed ${text(row['url'])}, which schedules its new items as posts on its own, changes what goes out, where or when; it needs a person's approval, as scheduling a post does.` }),
  },
};

export const FEED_TOOL = 'social.feeds.check';

function askPersonToSchedule(context: ToolContext): void {
  if (context.approved !== true && notByAPerson(context)) {
    throw new NeedsPerson('bulk-send', 'A feed that schedules its items as posts on its own needs a person\'s approval.');
  }
}
const feedKey = (id: string) => `${FEED_TOOL}:${id}`;
const attentionKey = (id: string) => `social-feed-failing:social-feed:${id}`;
const EVERY_MS = 60 * 60_000;
const FAILING_MS = 24 * 60 * 60_000;
const Instant = BoundedOffsetInstant;
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own feeds for its own accounts." } as const;

const Slot = z.object({ weekday: z.number().int().min(0).max(6).describe('0 is Sunday, 6 Saturday.'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time as HH:MM.') });
type Slot = z.infer<typeof Slot>;

const Feed = z.object({
  id: Id,
  url: z.string(),
  title: z.string(),
  accountIds: z.array(Id),
  mode: z.enum(['draft', 'schedule']),
  format: z.string(),
  slots: z.array(Slot),
  timeZone: z.string(),
  active: z.boolean(),
  checkedAt: Instant.nullable(),
  failingSince: Instant.nullable(),
  lastError: z.string().nullable(),
});

function feedOut(row: Row): z.input<typeof Feed> {
  return {
    id: row.id,
    url: String(row['url']),
    title: text(row['title']),
    accountIds: (row['account_ids'] as string[] | null) ?? [],
    mode: row['mode'] === 'schedule' ? 'schedule' : 'draft',
    format: text(row['format']),
    slots: (row['slots'] as Slot[] | null) ?? [],
    timeZone: text(row['time_zone']),
    active: row['active'] === true,
    checkedAt: isoOrNull(row['checked_at']),
    failingSince: isoOrNull(row['failing_since']),
    lastError: (row['last_error'] as string | null) ?? null,
  };
}

function nextSlot(slots: readonly Slot[], zone: string, after: number): number | null {
  const tz = isTimeZone(zone) ? zone : 'UTC';
  const today = dateOf(after, tz);
  let best: number | null = null;
  for (let d = 0; d <= 7; d++) {
    const date = addDays(today, d);
    for (const slot of slots) {
      if (weekdayOf(date) !== slot.weekday) continue;
      const at = instantAt(date, slot.time, tz);
      if (at > after && (best === null || at < best)) best = at;
    }
  }
  return best;
}

function wordsOf(format: string, item: FeedItem): string {
  return format
    .replace(/\{\{\s*title\s*\}\}/g, item.title)
    .replace(/\{\{\s*link\s*\}\}/g, item.link ?? '')
    .replace(/\{\{\s*summary\s*\}\}/g, item.summary)
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function readsHourly(row: Row | undefined): boolean {
  return row?.['active'] === true && row['deleted_at'] === null;
}

async function keepReading(db: ClientBase, row: Row, nowMs: number, at = nowMs + EVERY_MS): Promise<void> {
  if (readsHourly(row)) await scheduleEvent(db, { key: feedKey(row.id), type: 'social.feeds.check-due', data: { feedId: row.id }, at: new Date(at), now: nowMs, tool: FEED_TOOL });
  else await cancelEvents(db, feedKey(row.id));
}

export async function planFeed(db: ClientBase, before: Row | undefined, row: Row, nowMs: number): Promise<void> {
  if (readsHourly(before) !== readsHourly(row)) await keepReading(db, row, nowMs);
}

async function seenKeys(db: ClientBase, place: Place, feedId: string): Promise<Set<string>> {
  const found = await rows<{ item_key: string }>(db, 'SELECT item_key FROM social_feed_items WHERE sub_account_id = $1 AND account_id = $2 AND feed_id = $3', [place.subAccountId, place.accountId, feedId]);
  return new Set(found.map((r) => r.item_key));
}

async function markSeen(db: ClientBase, place: Place, feedId: string, key: string, campaignId: string | null): Promise<void> {
  await db.query('INSERT INTO social_feed_items (sub_account_id, account_id, feed_id, item_key, campaign_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [
    place.subAccountId,
    place.accountId,
    feedId,
    key.slice(0, 2_000),
    campaignId,
  ]);
}

export function feedTools(networks: Networks, feeds: FeedReader): AnyTool[] {
  async function accountsHere(db: ClientBase, place: Place, ids: readonly string[]): Promise<Row[]> {
    const unique = [...new Set(ids)];
    const found = await rows<Row>(db, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND status <> 'disconnected'`, [place.subAccountId, place.accountId, unique]);
    if (found.length !== unique.length) throw notFound();
    return found;
  }

  /** @outside */
  async function readForCall(url: string): Promise<{ title: string; items: FeedItem[] }> {
    const got = await feeds.read(url);
    if (!got.ok) throw invalid('url', got.reason);
    return got;
  }

  const FeedInput = {
    accountIds: z.array(Id).min(1).max(50),
    mode: z.enum(['draft', 'schedule']).optional().describe('draft: each new item becomes a draft; schedule: it is scheduled at the next free slot.'),
    format: z.string().max(2_000).optional().describe('What each post says: {{title}}, {{link}} and {{summary}} take the item\'s. By default "{{title}} {{link}}".'),
    slots: z.array(Slot).max(50).optional().describe("Weekly slots in the Sub-account's time zone, for schedule."),
  };

  const create = recordTool({
    name: 'social.feeds.create',
    title: 'Link an RSS feed to social accounts',
    description:
      "Links an RSS or Atom feed (its https address) to chosen social accounts: each new item becomes a post with its title, link and image, as a draft or scheduled at the next free weekly slot. The feed is read at once: an address that answers a web page, or points at a private or internal address, is refused. Items it already holds are not posted; it is read every hour.",
    input: z.object({ url: z.url().max(2_000), ...FeedInput }),
    output: Feed,
    tables: ['social_feeds', 'social_feed_items'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: ['settings.get'],
    copy: COPY,
    performs: (input) => postsActions({ schedule: input.mode === 'schedule' }),
    examples: [{ url: 'https://blog.example.com/feed.xml', accountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      await accountsHere(db, place, input.accountIds);
      const mode = input.mode ?? 'draft';
      if (mode === 'schedule') askPersonToSchedule(context);
      if (mode === 'schedule' && (input.slots ?? []).length === 0) throw invalid('slots', 'Choose at least one weekly slot to schedule the posts at, or make them drafts.');
      const url = new URL(input.url).href;
      const accountIds = [...new Set(input.accountIds)].sort();
      const linked = await rows<Row>(db, 'SELECT * FROM social_feeds WHERE sub_account_id = $1 AND account_id = $2 AND url = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, url]);
      const same = linked.find(
        (f) =>
          sameStored([...((f['account_ids'] as string[] | null) ?? [])].sort(), accountIds) &&
          f['mode'] === mode &&
          f['format'] === (input.format ?? '{{title}} {{link}}') &&
          sameStored(f['slots'], input.slots ?? []),
      );
      if (same) return kept(context, feedOut(same));
      const feed = await context.outside(() => readForCall(url), { again: 'reads' });
      db = dbOf(context);
      const row = await insertRow(db, place, FEED, {
        id: uuidv7(),
        url,
        title: feed.title.slice(0, 500),
        account_ids: accountIds,
        mode,
        format: input.format ?? '{{title}} {{link}}',
        slots: input.slots ?? [],
        time_zone: await zoneHere(context),
        checked_at: new Date(context.now()).toISOString(),
        ...(mode === 'schedule' ? { scheduled_by: scheduledBy(context.tenant, SCHEDULE_TOOL) } : {}),
        created_by: principalOf(context),
      });
      logChange(context, FEED, null, row);
      for (const item of feed.items) await markSeen(db, place, row.id, item.key, null);
      await keepReading(db, row, context.now());
      return feedOut(row);
    },
  });

  const update = recordTool({
    name: 'social.feeds.update',
    title: 'Change a linked RSS feed',
    description: "Changes a linked feed: its accounts, drafts or scheduling, the words of its posts, its slots, or pauses it (active false) and starts it again. An internal agent's change to a feed that schedules its posts waits for a person, as scheduling a post does.",
    input: z.object({ id: Id, accountIds: FeedInput.accountIds.optional(), mode: FeedInput.mode, format: FeedInput.format, slots: FeedInput.slots, active: z.boolean().optional() }),
    output: Feed,
    tables: ['social_feeds'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: ['settings.get'],
    copy: COPY,
    performs: (input) => postsActions({ schedule: input.mode === 'schedule' }),
    examples: [{ id: EXAMPLE_ID, active: false }, { id: EXAMPLE_ID, format: '{{title}}: {{summary}} {{link}}' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, FEED, input.id, true);
      if (!before || before['deleted_at'] !== null) throw notFound();
      const values: Record<string, unknown> = {};
      if (input.accountIds !== undefined) {
        await accountsHere(db, place, input.accountIds);
        values['account_ids'] = [...new Set(input.accountIds)];
      }
      if (input.mode !== undefined) values['mode'] = input.mode;
      if (input.format !== undefined) values['format'] = input.format;
      if (input.slots !== undefined) {
        values['slots'] = input.slots;
        values['time_zone'] = await zoneHere(context);
      }
      if (input.active !== undefined) values['active'] = input.active;
      const mode = input.mode ?? before['mode'];
      if (mode === 'schedule' && input.mode === 'schedule') askPersonToSchedule(context);
      const slots = input.slots ?? ((before['slots'] as Slot[] | null) ?? []);
      if (mode === 'schedule' && slots.length === 0) throw invalid('slots', 'Choose at least one weekly slot to schedule the posts at, or make them drafts.');
      if (mode === 'schedule' && Object.keys(values).length > 0) {
        await requireRight(context, placeOf(context.tenant), MARKETING, 'publish', 'a feed that schedules its posts');
        values['scheduled_by'] = scheduledBy(context.tenant, SCHEDULE_TOOL);
      }
      const { row, changed } = await changeRow(context, db, place, FEED, before, values);
      if (!changed) return kept(context, feedOut(row));
      await planFeed(db, before, row, context.now());
      return feedOut(row);
    },
  });

  const remove = recordTool({
    name: 'social.feeds.delete',
    title: 'Remove a linked RSS feed',
    description: 'Puts a linked feed in the trash: it is read no more; posts it made stay. Undo brings it back.',
    input: z.object({ id: Id }),
    output: Feed,
    tables: ['social_feeds'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await loadRow(db, place, FEED, input.id, true);
      if (!before) throw notFound();
      if (before['deleted_at'] !== null) return kept(context, feedOut(before));
      const { row } = await changeRow(context, db, place, FEED, before, { deleted_at: new Date(context.now()).toISOString() });
      await keepReading(db, row, context.now());
      context.activity.event({ type: 'marketing.social-feed.removed', schemaVersion: 1, data: { feedId: row.id, attentionResolved: attentionKey(row.id) } });
      return feedOut(row);
    },
  });

  const get = recordTool({
    name: 'social.feeds.get',
    title: 'Read a linked RSS feed',
    description: 'One linked feed: its address, accounts, how its posts are made, and when it was last read or since when it fails.',
    input: z.object({ id: Id }),
    output: Feed,
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await loadRow(dbOf(context), placeOf(context.tenant), FEED, input.id);
      if (!row || row['deleted_at'] !== null) throw notFound();
      return feedOut(row);
    },
  });

  const list = recordTool({
    name: 'social.feeds.list',
    title: 'List linked RSS feeds',
    description: "The Sub-account's linked feeds, each with when it was last read or since when it fails.",
    input: z.object({}),
    output: z.object({ feeds: z.array(Feed) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<Row>(dbOf(context), 'SELECT * FROM social_feeds WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [place.subAccountId, place.accountId]);
      return { feeds: found.map(feedOut) };
    },
  });

  async function postItem(context: ToolContext, db: ClientBase, place: Place, feed: Row, item: FeedItem, nowMs: number): Promise<string | null> {
    const accounts = await rows<Row>(db, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND status <> 'disconnected'`, [
      place.subAccountId,
      place.accountId,
      feed['account_ids'] ?? [],
    ]);
    if (accounts.length === 0) return null;
    const base: PostContent = { text: wordsOf(text(feed['format']), item), media: [], link: item.link, firstComment: null, versions: {} };
    const withImage: PostContent = item.image === null ? base : { ...base, media: [{ fileId: null, url: item.image, kind: 'image', seconds: null, bytes: null, name: '' }] };
    const chosen = (await filledProblems(context, withImage, accounts, networks)).length === 0 ? withImage : base;
    const checked = await checkedAsSent(context, chosen, accounts, networks);
    const content = withValueNames(chosen, checked.valueNames);
    let status = 'draft';
    let at: string | null = null;
    if (feed['mode'] === 'schedule' && checked.problems.length === 0) {
      const last = feed['last_slot_at'] instanceof Date ? feed['last_slot_at'].getTime() : 0;
      const slot = nextSlot((feed['slots'] as Slot[] | null) ?? [], text(feed['time_zone']), Math.max(nowMs, last));
      if (slot !== null) {
        status = 'scheduled';
        at = new Date(slot).toISOString();
        feed['last_slot_at'] = new Date(slot);
      }
    }
    const post = await insertRow(db, place, CAMPAIGN, {
      id: uuidv7(),
      type: 'social',
      status,
      scheduled_at: at,
      content,
      account_ids: accounts.map((a) => a.id),
      notes: `From the feed ${text(feed['title']) || text(feed['url'])}.`,
      ...(status === 'scheduled' ? { scheduled_by: feed['scheduled_by'] ?? null } : {}),
      created_by: text(feed['created_by']),
    });
    logChange(context, CAMPAIGN, null, post);
    if (status === 'scheduled') await queuePost(db, place, post, nowMs);
    return post.id;
  }

  const check = recordTool({
    name: FEED_TOOL,
    title: 'Read a linked RSS feed again',
    description: "For the platform's timers only: every hour a linked feed is read; each new item becomes a post, and a feed failing to load for a day goes to Needs attention.",
    input: DueEvent,
    output: z.object({ feedId: Id.nullable(), posted: z.number().int(), failing: z.boolean() }),
    tables: ['social_feeds', 'social_feed_items', 'campaigns', 'campaign_targets'],
    platformCalls: POST_VALUE_READS,
    actionClass: 'irreversible',
    undo: { none: "What the feed held stands; delete a post it made if it should not go." },
    principals: ['system'],
    permission: { module: MARKETING, action: 'create' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'social.feeds.check-due', recordKind: null, recordId: null, data: { feedId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T10:00:00.000Z' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { feedId: null, posted: 0, failing: false };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['feedId'] === 'string' && Id.safeParse(input.data['feedId']).success ? input.data['feedId'] : null;
      if (id === null) return kept(context, none);
      const first = await loadRow(db, place, FEED, id);
      if (!first || first['deleted_at'] !== null || first['active'] !== true) return kept(context, { feedId: id, posted: 0, failing: false });
      const nowMs = context.now();
      const url = text(first['url']);
      const got = await context.outside(() => answerOf(() => feeds.read(url)), { again: 'reads' });
      db = dbOf(context);
      const feed = await loadRow(db, place, FEED, id, true);
      if (!feed || feed['deleted_at'] !== null || feed['active'] !== true) return kept(context, { feedId: id, posted: 0, failing: false });
      await keepReading(db, feed, nowMs);
      if (!got.ok) {
        const since = feed['failing_since'] instanceof Date ? feed['failing_since'].getTime() : nowMs;
        await db.query('UPDATE social_feeds SET failing_since = $4, last_error = $5, checked_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
          place.subAccountId,
          place.accountId,
          feed.id,
          new Date(since).toISOString(),
          got.reason,
          new Date(nowMs).toISOString(),
        ]);
        const failing = nowMs - since >= FAILING_MS;
        context.activity.event({
          type: 'marketing.social-feed.failed',
          schemaVersion: 1,
          data: {
            feedId: feed.id,
            reason: got.reason,
            ...(failing
              ? {
                  attention: {
                    key: attentionKey(feed.id),
                    kind: 'social-feed-failing',
                    title: `The feed ${text(feed['title']) || text(feed['url'])} has not loaded for a day`,
                    detail: `${got.reason} No posts are made from it until it loads again. Fix its address, or remove it.`,
                    about: { kind: FEED.kind, id: feed.id },
                    fix: { label: 'Remove the feed', tool: 'social.feeds.delete', input: { id: feed.id }, url: null },
                    right: { module: MARKETING, action: 'delete' },
                  },
                }
              : {}),
          },
        });
        return { feedId: feed.id, posted: 0, failing };
      }
      const seen = await seenKeys(db, place, feed.id);
      let posted = 0;
      for (const item of [...got.items].reverse()) {
        if (seen.has(item.key.slice(0, 2_000))) continue;
        const postId = await postItem(context, db, place, feed, item, nowMs);
        await markSeen(db, place, feed.id, item.key, postId);
        seen.add(item.key.slice(0, 2_000));
        if (postId !== null) posted++;
      }
      const wasFailing = feed['failing_since'] !== null;
      await db.query('UPDATE social_feeds SET failing_since = NULL, last_error = NULL, checked_at = $4, last_slot_at = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        feed.id,
        new Date(nowMs).toISOString(),
        isoOrNull(feed['last_slot_at']),
      ]);
      if (posted > 0 || wasFailing) {
        context.activity.event({ type: 'marketing.social-feed.read', schemaVersion: 1, data: { feedId: feed.id, posted, ...(wasFailing ? { attentionResolved: attentionKey(feed.id) } : {}) } });
      }
      return posted > 0 || wasFailing ? { feedId: feed.id, posted, failing: false } : kept(context, { feedId: feed.id, posted, failing: false });
    },
  });

  return [create, update, remove, get, list, check];
}
