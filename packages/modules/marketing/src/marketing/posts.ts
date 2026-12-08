// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { enqueueSend, scheduledBy } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { NeedsPerson, notByAPerson, queryBoolean, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { BoundedOffsetInstant, addDays, addMonths, dateOf, instantAt, isTimeZone, offsetAt } from '@mados/shared/local-time';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { closedToOutsideAgents, holdOutsideAgents, isOutsideAgent } from '../agents.ts';
import { changeRow, insertRow, loadRow, logChange, principalOf, sameStored, sendingAsk, text, type Row } from '../objects.ts';
import type { SocialNetwork } from '../providers.ts';
import { secrets } from '@mados/db';
import {
  ACCOUNT,
  ApprovalState,
  CAMPAIGN,
  MARKETING,
  MediaItem,
  Problem,
  SOCIAL_CHANNEL,
  SOCIAL_MODULE,
  SOCIAL_TOKEN,
  SocialPost,
  TARGET,
  Version,
  accountsHere,
  checkPost,
  commentTakers,
  commentFailedKey,
  contentOf,
  keptSender,
  liveCampaign,
  PostNotes,
  PostTag,
  postAnswer,
  targetsOf,
  type Media,
  type MediaIn,
  type Networks,
  type PostContent,
  zoneHere,
} from './common.ts';
import { APPROVER_ME, ApprovalRequest, WAITS_FOR, approvalRequestOf, approverOf, askAgain, keepDecidable, refreshClientReview, lockedCampaignSeries, overdueAttention, seriesRequest, waitingRequest, watchApproval } from './approval-state.ts';
import { postsAsk, readPosts, syncAccount, type PostsAsk, type PostsRead } from './sync.ts';
import { POST_VALUE_READS, filledPost } from './post-values.ts';

const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own posts, not configuration." } as const;
const Instant = BoundedOffsetInstant;
export const MEDIA_READ = 'media.files.get';

export async function resolveMedia(context: ToolContext, items: readonly MediaIn[] | undefined, path: string): Promise<Media[] | undefined> {
  if (items === undefined) return undefined;
  const out: Media[] = [];
  for (const [i, item] of items.entries()) {
    if (item.fileId !== undefined) {
      const got = await context.tools.call(MEDIA_READ, { id: item.fileId });
      if (!got.ok) throw invalid(`${path}.${i}.fileId`, got.error.code === 'not_found' ? 'That file is not in the media library (it may have been deleted).' : got.error.message);
      const file = got.data as { name: string; kind: string; size: number; publicUrl: string; deletedAt: string | null };
      if (file.deletedAt !== null) throw invalid(`${path}.${i}.fileId`, `${file.name} is in the media library's trash; restore it or pick another file.`);
      if (file.kind !== 'image' && file.kind !== 'video') throw invalid(`${path}.${i}.fileId`, `${file.name} is not an image or a video.`);
      out.push({ fileId: item.fileId, url: file.publicUrl, kind: file.kind, seconds: item.seconds ?? null, bytes: file.size, name: file.name });
    } else if (item.url !== undefined) {
      if (item.kind === undefined) throw invalid(`${path}.${i}.kind`, 'An outside file needs its kind: image or video.');
      out.push({ fileId: null, url: item.url, kind: item.kind, seconds: item.seconds ?? null, bytes: item.bytes ?? null, name: '' });
    } else throw invalid(`${path}.${i}`, 'A media item is a media library file (fileId) or an https address (url).');
  }
  return out;
}

const PostInput = {
  text: z.string().max(10_000).optional(),
  media: z.array(MediaItem).max(20).optional(),
  link: z.string().regex(/^https?:\/\//, 'An http or https address.').max(2_000).nullable().optional(),
  firstComment: z.string().max(2_200).nullable().optional(),
  versions: z.record(Id, Version).optional().describe("Each account's tailored version, by social account id: its own text, media, first comment or its network's own settings (options)."),
  notes: PostNotes.optional().describe('Internal notes: they stay on the post and are never published.'),
  tags: z.array(PostTag).max(50).optional(),
  scheduledAt: Instant.nullable().optional().describe('The time it is planned for, while it is a draft; social.posts.schedule sets it to go.'),
};

async function chosenAccounts(db: ClientBase, place: Place, accountIds: readonly string[] | undefined, groupId: string | undefined): Promise<string[] | undefined> {
  if (accountIds === undefined && groupId === undefined) return undefined;
  const ids = [...(accountIds ?? [])];
  if (groupId !== undefined) {
    const group = (await rows<Row>(db, 'SELECT * FROM social_account_groups WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, groupId]))[0];
    if (!group) throw new ToolError({ code: 'not_found', message: 'Not found.' });
    for (const entry of ((group['account_ids'] as string[] | null) ?? [])) ids.push(entry);
  }
  const unique = [...new Set(ids)];
  await accountsHere(db, place, unique);
  return unique;
}

async function versionsOf(context: ToolContext, versions: Record<string, z.infer<typeof Version>> | undefined, accountIds: readonly string[]): Promise<PostContent['versions'] | undefined> {
  if (versions === undefined) return undefined;
  const out: PostContent['versions'] = {};
  for (const [id, v] of Object.entries(versions)) {
    if (!accountIds.includes(id)) throw invalid(`versions.${id}`, 'A tailored version is for one of the post\'s accounts.');
    const media = await resolveMedia(context, v.media, `versions.${id}.media`);
    out[id] = {
      ...(v.text === undefined ? {} : { text: v.text }),
      ...(media === undefined ? {} : { media }),
      ...(v.firstComment === undefined ? {} : { firstComment: v.firstComment }),
      ...(v.options === undefined || Object.keys(v.options).length === 0 ? {} : { options: v.options }),
    };
  }
  return out;
}

export interface DraftInput {
  accountIds?: string[] | undefined;
  groupId?: string | undefined;
  text?: string | undefined;
  media?: MediaIn[] | undefined;
  link?: string | null | undefined;
  firstComment?: string | null | undefined;
  versions?: Record<string, z.infer<typeof Version>> | undefined;
  notes?: string | undefined;
  tags?: string[] | undefined;
  scheduledAt?: string | null | undefined;
  templateId?: string | undefined;
}

export async function draftPost(context: ToolContext, db: ClientBase, place: Place, input: DraftInput): Promise<Row> {
  const accountIds = (await chosenAccounts(db, place, input.accountIds, input.groupId)) ?? [];
  const content: PostContent = {
    text: input.text ?? '',
    media: (await resolveMedia(context, input.media, 'media')) ?? [],
    link: input.link ?? null,
    firstComment: input.firstComment ?? null,
    versions: (await versionsOf(context, input.versions, accountIds)) ?? {},
  };
  const row = await insertRow(db, place, CAMPAIGN, {
    id: uuidv7(),
    type: 'social',
    status: 'draft',
    scheduled_at: input.scheduledAt ?? null,
    content,
    account_ids: accountIds,
    tags: [...new Set(input.tags ?? [])],
    notes: input.notes ?? '',
    template_id: input.templateId ?? null,
    created_by: principalOf(context),
  });
  logChange(context, CAMPAIGN, null, row);
  context.activity.event({ type: 'marketing.social-post.drafted', schemaVersion: 1, data: { postId: row.id, ...(input.templateId === undefined ? {} : { templateId: input.templateId }) } });
  return row;
}


export function reopened(before: Row, contentChanged: boolean): Record<string, unknown> {
  if (!contentChanged) return {};
  const values: Record<string, unknown> = { content_version: Number(before['content_version']) + 1 };
  if (before['approval'] === 'approved') {
    values['approval'] = 'requested';
    if (before['status'] === 'scheduled') values['status'] = 'waiting-approval';
  }
  return values;
}

export async function holdTargets(db: ClientBase, place: Place, campaignId: string): Promise<void> {
  await db.query(`UPDATE campaign_targets SET status = 'pending', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status IN ('queued', 'waiting-reconnect')`, [
    place.subAccountId,
    place.accountId,
    campaignId,
  ]);
}

export async function queuePost(db: ClientBase, place: Place, post: Row, now: number, only?: readonly string[]): Promise<void> {
  const accountIds = ((post['account_ids'] as string[] | null) ?? []).filter((id) => only === undefined || only.includes(id));
  const accounts = await accountsHere(db, place, accountIds);
  const existing = await targetsOf(db, place, post.id, true);
  const at = post['scheduled_at'] instanceof Date ? post['scheduled_at'].getTime() : now;
  const after = Math.max(0, (at - now) / 1000);
  for (const account of accounts) {
    const target = existing.find((t) => t['social_account_id'] === account.id);
    if (target && (target['status'] === 'published' || target['status'] === 'queued' || target['status'] === 'unknown')) continue;
    const waits = account['status'] !== 'connected';
    let id: string;
    if (target) {
      id = target.id;
      await db.query(`UPDATE campaign_targets SET status = $4, reason = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
        place.subAccountId,
        place.accountId,
        id,
        waits ? 'waiting-reconnect' : 'queued',
        waits ? `${String(account['name'])} needs to reconnect.` : null,
      ]);
      if (!waits) {
        const fresh = uuidv7();
        await db.query('UPDATE campaign_targets SET id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, fresh]);
        id = fresh;
      }
    } else {
      id = uuidv7();
      await insertRow(db, place, TARGET, { id, campaign_id: post.id, social_account_id: account.id, status: waits ? 'waiting-reconnect' : 'queued', reason: waits ? `${String(account['name'])} needs to reconnect.` : null });
    }
    if (!waits) await enqueueSend(db, { id, module: SOCIAL_MODULE, channel: SOCIAL_CHANNEL, purpose: 'marketing', afterSeconds: after, sender: keptSender(post['scheduled_by']) });
  }
}

export function askPerson(context: ToolContext, accounts: readonly Row[]): void {
  if (context.approved !== true && notByAPerson(context)) {
    throw new NeedsPerson('bulk-send', `Publishing a social post to ${accounts.map((a) => String(a['name'])).join(', ')} needs a person's approval.`);
  }
}

export function outsideAgentRule(context: ToolContext, networks: Networks, accounts: readonly Row[]): string | null {
  if (!isOutsideAgent(context)) return null;
  for (const account of accounts) {
    const network = networks.get(String(account['network']));
    if (network?.closedToOutsideAgents && account['own_credentials'] !== true) throw closedToOutsideAgents(network.label, 'publishing');
  }
  const draftOnly = accounts.map((a) => networks.get(String(a['network']))).filter((n) => n?.outsideAgentsDraftOnly === true);
  if (draftOnly.length === 0) return null;
  const labels = [...new Set(draftOnly.map((n) => n?.label ?? ''))].join(', ');
  return `${labels} let outside agents only draft posts: the post stays a draft for a person to publish.`;
}

async function sameRepeat(db: ClientBase, place: Place, post: Row, at: string, repeat: { every: 'day' | 'week' | 'month' | 'year'; count: number }, zone: string): Promise<string[] | null> {
  const series = post['series_id'];
  if (typeof series !== 'string' || !(post['scheduled_at'] instanceof Date) || post['scheduled_at'].getTime() !== Date.parse(at)) return null;
  const others = await rows<Row>(
    db,
    `SELECT id, scheduled_at FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'social' AND series_id = $3 AND id <> $4 AND deleted_at IS NULL ORDER BY scheduled_at, id`,
    [place.subAccountId, place.accountId, series, post.id],
  );
  const expected = Array.from({ length: repeat.count - 1 }, (_, i) => shift(at, repeat.every, i + 1, zone));
  const found = others.map((r) => (r['scheduled_at'] instanceof Date ? r['scheduled_at'].toISOString() : ''));
  return found.length === expected.length && found.every((t, i) => t === expected[i]) ? others.map((r) => r.id) : null;
}

const NOT_GONE = ['draft', 'scheduled', 'waiting-approval'];

const SeriesScope = z.enum(['this', 'following']);

async function laterOccurrences(db: ClientBase, place: Place, post: Row): Promise<Row[]> {
  const series = post['series_id'];
  if (typeof series !== 'string' || !(post['scheduled_at'] instanceof Date)) return [];
  const found = await rows<Row>(
    db,
    `SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'social' AND series_id = $3 AND id <> $4 AND deleted_at IS NULL
       AND status = ANY ($5::text[]) AND scheduled_at IS NOT NULL AND (scheduled_at > $6 OR (scheduled_at = $6 AND id > $4))
     ORDER BY id FOR UPDATE`,
    [place.subAccountId, place.accountId, series, post.id, NOT_GONE, post['scheduled_at']],
  );
  return found.sort((a, b) => (a['scheduled_at'] as Date).getTime() - (b['scheduled_at'] as Date).getTime() || (a.id < b.id ? -1 : 1));
}

const Occurrence = z.object({ id: Id, scheduledAt: Instant.nullable(), status: z.string() });
const Series = z
  .object({ id: Id, occurrences: z.array(Occurrence).describe('Every post of the series not in the trash, by time: at most 60.') })
  .nullable()
  .describe('The repeating series the post belongs to, null when it does not repeat (or was changed on its own, which takes it out of its series).');

async function seriesOf(db: ClientBase, place: Place, post: Row): Promise<z.input<typeof Series>> {
  const series = post['series_id'];
  if (typeof series !== 'string') return null;
  const found = await rows<Row>(
    db,
    `SELECT id, scheduled_at, status FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND type = 'social' AND series_id = $3 AND deleted_at IS NULL ORDER BY scheduled_at NULLS LAST, id LIMIT 60`,
    [place.subAccountId, place.accountId, series],
  );
  return { id: series, occurrences: found.map((r) => ({ id: r.id, scheduledAt: r['scheduled_at'] instanceof Date ? r['scheduled_at'].toISOString() : null, status: String(r['status']) })) };
}

interface PostChange {
  accountIds?: string[];
  text?: string;
  media?: Media[];
  link?: string | null;
  firstComment?: string | null;
  versions?: PostContent['versions'];
  notes?: string;
  tags?: string[];
  scheduledAt?: string | null;
}

function planChange(before: Row, change: PostChange, detach: boolean): Record<string, unknown> {
  const current = contentOf(before);
  const accountIds = change.accountIds ?? ((before['account_ids'] as string[] | null) ?? []);
  const versions = change.versions ?? Object.fromEntries(Object.entries(current.versions).filter(([id]) => accountIds.includes(id)));
  const next: PostContent = {
    text: change.text ?? current.text,
    media: change.media ?? current.media,
    link: change.link === undefined ? current.link : change.link,
    firstComment: change.firstComment === undefined ? current.firstComment : change.firstComment,
    versions,
    ...(current.valueNames === undefined ? {} : { valueNames: current.valueNames }),
  };
  const contentChanged = !sameStored(next, current) || !sameStored(accountIds, before['account_ids'] ?? []);
  const values: Record<string, unknown> = { content: next, account_ids: accountIds, ...reopened(before, contentChanged) };
  if (change.notes !== undefined) values['notes'] = change.notes;
  if (change.tags !== undefined) values['tags'] = [...new Set(change.tags)];
  if (change.scheduledAt !== undefined) values['scheduled_at'] = change.scheduledAt;
  if (detach && contentChanged && before['series_id'] !== null) values['series_id'] = null;
  return values;
}

function changedOn(before: Row, change: PostChange): PostChange {
  const current = contentOf(before);
  const out: PostChange = {};
  if (change.accountIds !== undefined && !sameStored(before['account_ids'] ?? [], change.accountIds)) out.accountIds = change.accountIds;
  if (change.text !== undefined && change.text !== current.text) out.text = change.text;
  if (change.media !== undefined && !sameStored(current.media, change.media)) out.media = change.media;
  if (change.link !== undefined && change.link !== current.link) out.link = change.link;
  if (change.firstComment !== undefined && change.firstComment !== current.firstComment) out.firstComment = change.firstComment;
  if (change.versions !== undefined && !sameStored(current.versions, change.versions)) out.versions = change.versions;
  if (change.notes !== undefined && change.notes !== text(before['notes'])) out.notes = change.notes;
  if (change.tags !== undefined && !sameStored(before['tags'] ?? [], [...new Set(change.tags)])) out.tags = change.tags;
  return out;
}

async function applyChange(context: ToolContext, db: ClientBase, place: Place, before: Row, values: Record<string, unknown>, askFrom: string | null): Promise<{ row: Row; changed: boolean }> {
  const { row, changed } = await changeRow(context, db, place, CAMPAIGN, before, values);
  if (!changed) return { row, changed };
  if (row['status'] === 'waiting-approval' && before['status'] === 'scheduled') {
    await holdTargets(db, place, row.id);
    context.activity.event({ type: 'marketing.campaign.approval-needed-again', schemaVersion: 1, data: { campaignId: row.id } });
  }
  if (before['approval'] === 'approved' && row['approval'] === 'requested') await askAgain(context, db, place, row, askFrom);
  if (before['approval'] === 'requested' && row['content_version'] !== before['content_version']) await refreshClientReview(context, db, place, row);
  if (row['status'] !== before['status'] || String(row['scheduled_at']) !== String(before['scheduled_at'])) await watchApproval(db, row, context.now());
  return { row, changed };
}

async function trashUnsent(context: ToolContext, db: ClientBase, place: Place, before: Row): Promise<Row> {
  await holdTargets(db, place, before.id);
  await db.query(`UPDATE campaign_targets SET status = 'cancelled', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status = 'pending'`, [place.subAccountId, place.accountId, before.id]);
  const { row } = await changeRow(context, db, place, CAMPAIGN, before, { status: before['status'] === 'removed' ? 'removed' : 'cancelled', deleted_at: new Date(context.now()).toISOString() });
  await watchApproval(db, row, context.now());
  context.activity.event({ type: 'marketing.social-post.deleted', schemaVersion: 1, data: { postId: row.id, ...(before['status'] === 'waiting-approval' ? { attentionResolved: overdueAttention(row.id) } : {}) } });
  return row;
}

export function postTools(networks: Networks): AnyTool[] {
  const create = recordTool({
    name: 'social.posts.create',
    title: 'Draft a social post',
    description:
      "Drafts a social post for one or more social accounts (or a group of them): text, images or video from the media library, a link and a first comment, with each account's version tailored where it differs. Internal notes stay on the post and are never published. It is a draft until scheduled; social.posts.validate checks each version against its network's rules.",
    input: z.object({ accountIds: z.array(Id).max(50).optional(), groupId: Id.optional(), ...PostInput }),
    output: SocialPost,
    tables: ['campaigns'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [MEDIA_READ],
    copy: COPY,
    examples: [{ text: 'Our new menu is out!' }, { accountIds: [EXAMPLE_ID], text: 'Open late on Fridays.', notes: 'check price with client' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return postAnswer(db, place, await draftPost(context, db, place, input));
    },
  });

  const update = recordTool({
    name: 'social.posts.update',
    title: 'Change a social post',
    description:
      "Changes a post that has not gone yet: its accounts, text, media, link, first comment, tailored versions, notes, tags or planned time. A change to what goes out after the post was approved asks for approval again, and it is not published at its time until approved. An internal agent's change to what a scheduled post says, where or when waits for a person, as scheduling it does. A post made directly on its network is read-only here but for notes and tags. On a repeating post, series 'following' makes the same change to every later post of its series not yet gone, only in the fields it changes on this post, so each keeps its own of the rest (alsoChanged names them; their times stay), in one Activity log entry; an internal agent's such change asks a person once, naming the whole series and how many posts change, and a change after approval asks the approvers once for the series; changed alone (series 'this', the default), a change to what it sends takes the post out of its series, so a later change to the series passes it by; one waiting for approval then waits on a request of its own to the same approvers, who are told of its change, and the series' posts that waited on its request keep that request.",
    input: z.object({
      id: Id,
      accountIds: z.array(Id).max(50).optional(),
      groupId: Id.optional(),
      ...PostInput,
      series: SeriesScope.optional().describe("On a repeating post: 'this' (the default) changes this post alone, taking it out of its series when what it sends changes; 'following' changes it and every later post of its series not yet gone."),
    }),
    output: SocialPost.extend({ alsoChanged: z.array(Id).describe("The series' later posts the same change reached (series 'following').") }),
    tables: ['campaigns', 'campaign_targets', 'campaign_approvals'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    includes: [MEDIA_READ],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, text: 'Our new spring menu is out!' }, { id: EXAMPLE_ID, notes: 'client asked for a softer tone', tags: ['spring'] }, { id: EXAMPLE_ID, text: 'Fresh bread every Monday from 7.', series: 'following' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockedCampaignSeries(db, place, input.id, 'social');
      const touchesContent =
        input.accountIds !== undefined || input.groupId !== undefined || input.text !== undefined || input.media !== undefined || input.link !== undefined || input.firstComment !== undefined || input.versions !== undefined || input.scheduledAt !== undefined;
      if (before['outside'] === true && touchesContent) throw invalid('id', 'Posts made directly on the network are read-only here; only their notes and tags change.');
      const gone = ['published', 'partly-published', 'publishing', 'removed', 'cancelled'].includes(String(before['status']));
      if (gone && touchesContent) throw invalid('id', 'This post has gone out already; publishing cannot be undone. Delete it to ask the network to remove it.');
      const accountIds = await chosenAccounts(db, place, input.accountIds, input.groupId);
      const versions = await versionsOf(context, input.versions, accountIds ?? ((before['account_ids'] as string[] | null) ?? []));
      const media = await resolveMedia(context, input.media, 'media');
      const change: PostChange = {
        ...(accountIds === undefined ? {} : { accountIds }),
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(media === undefined ? {} : { media }),
        ...(input.link === undefined ? {} : { link: input.link }),
        ...(input.firstComment === undefined ? {} : { firstComment: input.firstComment }),
        ...(versions === undefined ? {} : { versions }),
        ...(input.notes === undefined ? {} : { notes: input.notes }),
        ...(input.tags === undefined ? {} : { tags: input.tags }),
      };
      const series = input.series ?? 'this';
      const seriesId = typeof before['series_id'] === 'string' ? before['series_id'] : null;
      const askFrom = seriesId === null ? null : ((await rows<{ id: string }>(db, `SELECT id FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND series_id = $3 ORDER BY scheduled_at NULLS LAST, id LIMIT 1`, [place.subAccountId, place.accountId, seriesId]))[0]?.id ?? seriesId);
      const later = series === 'following' && !gone ? await laterOccurrences(db, place, before) : [];
      const theirs = changedOn(before, change);
      const plans = [
        { post: before, values: planChange(before, { ...change, ...(input.scheduledAt === undefined ? {} : { scheduledAt: input.scheduledAt }) }, series === 'this') },
        ...later.map((post) => ({ post, values: planChange(post, theirs, false) })),
      ];
      if (later.length > 0 && plans.some((p) => sendingAsk(context, CAMPAIGN, p.post, p.values) !== null)) {
        const changing = plans.filter((p) => Object.entries(p.values).some(([column, value]) => !sameStored(p.post[column], value)));
        const words = contentOf(before).text.slice(0, 200);
        const when = (p: Row) => (p['scheduled_at'] instanceof Date ? p['scheduled_at'].toISOString() : 'no time');
        throw new NeedsPerson(
          'bulk-send',
          `Changing the repeating post${words === '' ? '' : ` "${words}"`} for its whole series from ${when(before)} on: ${changing.length} posts that go out on their own (${changing.map((p) => when(p.post)).join(', ')}) change the same way. It needs a person's approval, as scheduling them does.`,
          changing.length,
        );
      }
      const waited = series === 'this' && seriesId !== null && before['approval'] === 'requested' ? ((await waitingRequest(db, place, before.id, true)) ?? (await seriesRequest(db, place, before))) : undefined;
      const first = await applyChange(context, db, place, before, plans[0]?.values ?? {}, askFrom);
      if (seriesId !== null && first.row['series_id'] === null) await keepDecidable(context, db, place, seriesId, [first.row], waited ? [waited] : []);
      const alsoChanged: string[] = [];
      for (const p of plans.slice(1)) {
        const done = await applyChange(context, db, place, p.post, p.values, askFrom);
        if (done.changed) alsoChanged.push(p.post.id);
      }
      const answer = { ...(await postAnswer(db, place, first.row)), alsoChanged };
      return first.changed || alsoChanged.length > 0 ? answer : kept(context, answer);
    },
  });

  const validate = recordTool({
    name: 'social.posts.validate',
    title: "Check a post against its networks' rules",
    description:
      "Checks each account's version of a post against its network's rules (length, media kind, count, size and video length), with the Sub-account's custom values filled in as they will go out: each problem names the account and the limit, or one of a post's merge fields with nothing to fill it (a custom value this Sub-account does not hold, business hours or a phone it has none of); other words between double braces go out as written. A post with problems cannot be scheduled.",
    input: z.object({ id: Id }),
    output: z.object({ ok: z.boolean(), problems: z.array(Problem) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: POST_VALUE_READS,
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const post = await liveCampaign(db, place, input.id, false, 'social');
      const accounts = await accountsHere(db, place, (post['account_ids'] as string[] | null) ?? []);
      const filled = await filledPost(context, contentOf(post), accounts.map((a) => a.id), undefined, commentTakers(networks, accounts));
      const problems = [...filled.problems, ...checkPost(filled.content, accounts, networks)];
      if (accounts.length === 0) problems.unshift({ accountId: null, path: 'accountIds', message: 'Choose at least one social account.' });
      return { ok: problems.length === 0, problems };
    },
  });

  async function goLive(context: ToolContext, db: ClientBase, place: Place, before: Row, at: string, tool: string) {
    const accounts = await accountsHere(db, place, (before['account_ids'] as string[] | null) ?? []);
    if (accounts.length === 0) throw invalid('accountIds', 'Choose at least one social account before scheduling.');
    const filled = await filledPost(context, contentOf(before), accounts.map((a) => a.id), undefined, commentTakers(networks, accounts));
    const problems = [...filled.problems, ...checkPost(filled.content, accounts, networks)];
    if (problems.length > 0) throw new ToolError({ code: 'invalid_input', message: `The post cannot be scheduled: ${problems.map((p) => p.message).join(' ')}`, fields: problems.map((p) => ({ path: p.path, message: p.message })) });
    const draftOnly = outsideAgentRule(context, networks, accounts);
    if (draftOnly !== null) return { row: before, draftOnly };
    askPerson(context, accounts);
    const waiting = before['approval'] === 'requested' || before['approval'] === 'rejected';
    const kept = contentOf(before);
    const named = Object.keys(filled.valueNames).length === 0 || sameStored(kept.valueNames ?? {}, filled.valueNames) ? {} : { content: { ...(before['content'] as object), valueNames: filled.valueNames } };
    const { row } = await changeRow(context, db, place, CAMPAIGN, before, {
      ...named,
      status: waiting ? 'waiting-approval' : 'scheduled',
      scheduled_at: at,
      scheduled_by: scheduledBy(context.tenant, tool),
      ...(before['approval'] === 'rejected' ? { approval: 'requested' } : {}),
    });
    if (before['approval'] === 'rejected') await askAgain(context, db, place, row);
    if (!waiting) await queuePost(db, place, row, context.now());
    await watchApproval(db, row, context.now());
    context.activity.event({ type: waiting ? 'marketing.social-post.waiting-approval' : 'marketing.social-post.scheduled', schemaVersion: 1, data: { postId: row.id, scheduledAt: at } });
    return { row, draftOnly: null };
  }

  const Repeat = z.object({ every: z.enum(['day', 'week', 'month', 'year']), count: z.number().int().min(2).max(52) });
  const schedule = recordTool({
    name: 'social.posts.schedule',
    title: 'Schedule a social post',
    description:
      "Schedules a post for a time, or repeats it (every day, week, month or year, so many times, at the same time of day in the Sub-account's time zone: each occurrence its own post on the calendar at its own time, all of one series, which social.posts.update and social.posts.delete change or delete from one occurrence on with series 'following'). At its time each account's version goes out on its own, with its own result and link. A post with problems against its networks' rules (its custom values filled in as they will go out) or a custom value or business field with nothing to fill it is refused, naming them; one waiting for approval waits at its time, and its occurrences wait on its one request: deciding it decides them all. A post already part of a series is not repeated again. An internal agent's schedule needs a person's approval; some networks let outside agents only draft, and business profiles are closed to them.",
    input: z.object({ id: Id, at: Instant, repeat: Repeat.optional() }),
    output: z.object({ post: SocialPost, repeats: z.array(Id), note: z.string().nullable() }),
    tables: ['campaigns', 'campaign_targets', 'campaign_approvals'],
    actionClass: 'irreversible',
    undo: { none: 'Take it back to a draft with social.posts.update before its time, or delete it; once published it cannot be undone.' },
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: ['settings.get', ...POST_VALUE_READS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, at: '2027-01-19T09:00:00.000Z' }, { id: EXAMPLE_ID, at: '2027-01-18T09:00:00.000Z', repeat: { every: 'week', count: 4 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'social');
      if (before['outside'] === true) throw invalid('id', 'Posts made directly on the network are read-only here.');
      if (!['draft', 'scheduled', 'waiting-approval', 'failed'].includes(String(before['status']))) throw invalid('id', 'This post has gone out already; publishing cannot be undone.');
      if (Date.parse(input.at) < context.now() - 60_000) throw invalid('at', 'That time has passed; choose a later one, or publish it now.');
      if (input.repeat && typeof before['series_id'] === 'string') {
        const same = await sameRepeat(db, place, before, input.at, input.repeat, await zoneHere(context));
        if (same !== null) return kept(context, { post: await postAnswer(db, place, before), repeats: same, note: null });
        throw invalid('repeat', 'This post already repeats as part of a series. Change the series from one of its posts, or delete its later posts, before repeating it again.');
      }
      if (before['status'] === 'scheduled' && before['scheduled_at'] instanceof Date && before['scheduled_at'].getTime() === Date.parse(input.at) && input.repeat === undefined) {
        return kept(context, { post: await postAnswer(db, place, before), repeats: [], note: null });
      }
      if (before['status'] === 'scheduled') await holdTargets(db, place, before.id);
      const done = await goLive(context, db, place, before, input.at, 'social.posts.schedule');
      if (done.draftOnly !== null) return kept(context, { post: await postAnswer(db, place, before), repeats: [], note: done.draftOnly });
      const repeats: string[] = [];
      if (input.repeat) {
        const named = await rows<{ id: string }>(db, `SELECT id FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND series_id = $3 AND id <> $3 LIMIT 1`, [place.subAccountId, place.accountId, before.id]);
        const seriesId = named.length > 0 ? uuidv7() : before.id;
        await db.query('UPDATE campaigns SET series_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id, seriesId]);
        const zone = await zoneHere(context);
        for (let n = 1; n < input.repeat.count; n++) {
          const at = shift(input.at, input.repeat.every, n, zone);
          const copy = await insertRow(db, place, CAMPAIGN, {
            id: uuidv7(),
            type: 'social',
            status: done.row['status'],
            scheduled_at: at,
            content: done.row['content'],
            content_version: done.row['content_version'],
            account_ids: done.row['account_ids'],
            tags: done.row['tags'],
            notes: done.row['notes'],
            approval: done.row['approval'],
            approved_version: done.row['approved_version'],
            series_id: seriesId,
            scheduled_by: done.row['scheduled_by'],
            created_by: principalOf(context),
          });
          logChange(context, CAMPAIGN, null, copy);
          if (copy['status'] === 'scheduled') await queuePost(db, place, copy, context.now());
          await watchApproval(db, copy, context.now());
          repeats.push(copy.id);
        }
      }
      const fresh = await liveCampaign(db, place, before.id);
      return { post: await postAnswer(db, place, fresh), repeats, note: null };
    },
  });

  const publish = recordTool({
    name: 'social.posts.publish',
    title: 'Publish a social post now',
    description:
      "Publishes a post now: each account's version goes out on its own. With accountIds, only those accounts go again (a retry of the ones that failed). Publishing cannot be undone. An internal agent's publish needs a person's approval; some networks let outside agents only draft (the post stays a draft for a person, and the answer names the network's rule), and business profiles are closed to them.",
    input: z.object({ id: Id, accountIds: z.array(Id).max(50).optional() }),
    output: z.object({ post: SocialPost, note: z.string().nullable() }),
    tables: ['campaigns', 'campaign_targets'],
    actionClass: 'irreversible',
    undo: { none: 'Publishing cannot be undone; delete the post to ask the network to remove it.' },
    permission: { module: MARKETING, action: 'publish' },
    sensitive: { kind: 'bulk-send', agentsOnly: true, agentsAtRunTime: true },
    includes: POST_VALUE_READS,
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true, 'social');
      if (before['outside'] === true) throw invalid('id', 'Posts made directly on the network are read-only here.');
      const retry = input.accountIds !== undefined;
      if (retry) {
        const failed = (await targetsOf(db, place, before.id)).filter((t) => t['status'] === 'failed').map((t) => String(t['social_account_id']));
        const wanted = (input.accountIds ?? []).filter((id) => failed.includes(id));
        if (wanted.length === 0) return kept(context, { post: await postAnswer(db, place, before), note: 'Nothing failed on those accounts.' });
        const accounts = await accountsHere(db, place, wanted);
        const draftOnly = outsideAgentRule(context, networks, accounts);
        if (draftOnly !== null) return kept(context, { post: await postAnswer(db, place, before), note: draftOnly });
        askPerson(context, accounts);
        const { row } = await changeRow(context, db, place, CAMPAIGN, before, { status: 'publishing', scheduled_by: scheduledBy(context.tenant, 'social.posts.publish') });
        await queuePost(db, place, row, context.now(), wanted);
        return { post: await postAnswer(db, place, row), note: null };
      }
      if (!['draft', 'scheduled', 'waiting-approval', 'failed'].includes(String(before['status']))) return kept(context, { post: await postAnswer(db, place, before), note: null });
      if (before['status'] === 'scheduled') await holdTargets(db, place, before.id);
      const done = await goLive(context, db, place, before, new Date(context.now()).toISOString(), 'social.posts.publish');
      if (done.draftOnly !== null) return kept(context, { post: await postAnswer(db, place, before), note: done.draftOnly });
      return { post: await postAnswer(db, place, await liveCampaign(db, place, before.id)), note: null };
    },
  });

  const remove = recordTool({
    name: 'social.posts.delete',
    title: 'Delete a social post',
    description:
      "Deletes a post: one not yet gone is taken off the calendar and nothing goes; a published one is removed from each network (the network is asked to remove it) and shows as removed. On a repeating post, series 'following' also takes every later post of its series not yet gone off the calendar (alsoDeleted names them), so the series stops there; the posts that went stay. The series' posts still waiting for approval on a request a deleted post held keep that request. Logged with who deleted it; it cannot be undone.",
    input: z.object({ id: Id, series: SeriesScope.optional().describe("On a repeating post: 'this' (the default) deletes this post alone; 'following' deletes it and every later post of its series not yet gone.") }),
    output: SocialPost.extend({ alsoDeleted: z.array(Id).describe("The series' later posts taken off the calendar with it (series 'following').") }),
    tables: ['campaigns', 'campaign_targets', 'campaign_approvals'],
    actionClass: 'irreversible',
    undo: { none: 'A deleted post cannot be brought back; draft it again.' },
    permission: { module: MARKETING, action: 'delete' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await lockedCampaignSeries(db, place, input.id, 'social');
      const seriesId = typeof before['series_id'] === 'string' ? before['series_id'] : null;
      const gone: Row[] = [];
      const waitedOn: Row[] = [];
      const noteRequest = async (post: Row): Promise<void> => {
        if (seriesId === null || post['approval'] !== 'requested') return;
        const request = (await waitingRequest(db, place, post.id, true)) ?? (await seriesRequest(db, place, post));
        if (request) waitedOn.push(request);
      };
      const following = async (): Promise<string[]> => {
        if (input.series !== 'following') return [];
        const later = await laterOccurrences(db, place, before);
        for (const occurrence of later) {
          await noteRequest(occurrence);
          gone.push(await trashUnsent(context, db, place, occurrence));
        }
        return later.map((r) => r.id);
      };
      await noteRequest(before);
      const targets = await targetsOf(db, place, before.id, true);
      if (targets.some((t) => t['status'] === 'unknown' || (t['status'] === 'published' && t['external_id'] === null))) {
        throw invalid('id', 'The network has not returned a post ID for every delivery. Check the connected accounts and remove any public copy there. The post stays in the planner.');
      }
      const live = targets.filter((t) => t['status'] === 'published' && t['external_id'] !== null);
      if (live.length === 0 && before['outside'] !== true) {
        const alsoDeleted = await following();
        const row = await trashUnsent(context, db, place, before);
        await keepDecidable(context, db, place, seriesId, [...gone, row], waitedOn);
        return { ...(await postAnswer(db, place, row)), alsoDeleted };
      }
      if (before['outside'] === true && before['external_id'] !== null) {
        throw invalid('id', 'Posts made directly on the network are read-only here; remove them on the network.');
      }
      const asks: { target: string; accountId: string; network: SocialNetwork; token: string; ref: string; postId: string }[] = [];
      for (const t of live) {
        const account = (await accountsHere(db, place, [String(t['social_account_id'])]))[0];
        const network = account ? networks.get(String(account['network'])) : undefined;
        const token = account && typeof account['token_secret_id'] === 'string' ? await secrets.get(db, account['token_secret_id'], SOCIAL_TOKEN) : null;
        if (!account || !network || token === null) throw invalid('id', `${account ? String(account['name']) : 'Its account'} is not connected now; connect it again to remove the post from the network.`);
        asks.push({ target: t.id, accountId: account.id, network, token, ref: String(account['external_ref']), postId: String(t['external_id']) });
      }
      await context.outside(async () => {
        for (const a of asks) {
          const answer = await a.network.remove(a.token, a.ref, a.postId);
          if (!answer.ok && !answer.gone) throw invalid('id', `${a.network.label} refused to remove the post: ${answer.reason}`);
        }
      }, { again: 'checks-first' });
      db = dbOf(context);
      const now = await liveCampaign(db, place, input.id, true, 'social');
      const after = await targetsOf(db, place, now.id, true);
      for (const a of asks) {
        const t = after.find((x) => x.id === a.target);
        if (t) await changeRow(context, db, place, TARGET, t, { status: 'removed' });
        context.activity.event({ type: 'marketing.social-post.attention-cleared', schemaVersion: 1, data: { postId: now.id, attentionResolved: commentFailedKey(now.id, a.accountId) } });
      }
      const { row } = await changeRow(context, db, place, CAMPAIGN, now, { status: 'removed' });
      context.activity.event({ type: 'marketing.social-post.removed', schemaVersion: 1, data: { postId: row.id } });
      const alsoDeleted = await following();
      await keepDecidable(context, db, place, seriesId, [...gone, row], waitedOn);
      return { ...(await postAnswer(db, place, row)), alsoDeleted };
    },
  });

  const get = recordTool({
    name: 'social.posts.get',
    title: 'Read a social post',
    description: "One social post with each account's version, its result and link per account, notes, approval (with its open request, who may approve it, or else the last one decided), figures, and the repeating series it belongs to with each of its posts' time and status.",
    input: z.object({ id: Id }),
    output: SocialPost.extend({ approvalRequest: ApprovalRequest, series: Series }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveCampaign(db, place, input.id, false, 'social');
      return { ...(await postAnswer(db, place, row)), approvalRequest: await approvalRequestOf(context, db, place, row.id), series: await seriesOf(db, place, row) };
    },
  });

  const list = recordTool({
    name: 'social.posts.list',
    title: 'List social posts',
    description:
      'Social posts, by time: those planned, scheduled, published from here and made directly on the networks, by account, status, made outside the app, or approval (approval requested, or approver me: those whose open request waits for the calling User). At most 200 a page.',
    input: z.object({
      from: Instant.optional(),
      to: Instant.optional(),
      accountId: Id.optional(),
      status: z.string().optional(),
      outside: queryBoolean().optional(),
      approval: ApprovalState.optional().describe('Only posts whose approval is in this state; requested lists those waiting for a decision.'),
      approver: APPROVER_ME.optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ posts: z.array(SocialPost) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}, { outside: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const approver = approverOf(context, input.approver);
      if (approver === false) return { posts: [] };
      const found = await rows<Row>(
        db,
        `SELECT * FROM campaigns c WHERE sub_account_id = $1 AND account_id = $2 AND type = 'social' AND deleted_at IS NULL
           AND ($3::timestamptz IS NULL OR coalesce(scheduled_at, published_at, created_at) >= $3)
           AND ($4::timestamptz IS NULL OR coalesce(scheduled_at, published_at, created_at) < $4)
           AND ($5::uuid IS NULL OR $5 = ANY (account_ids))
           AND ($6::text IS NULL OR status = $6)
           AND ($7::boolean IS NULL OR outside = $7)
           AND ($9::text IS NULL OR approval = $9)
           AND ${WAITS_FOR('$10')}
         ORDER BY coalesce(scheduled_at, published_at, created_at), id LIMIT $8`,
        [place.subAccountId, place.accountId, input.from ?? null, input.to ?? null, input.accountId ?? null, input.status ?? null, input.outside ?? null, input.limit ?? 100, input.approval ?? null, approver],
      );
      const out = [];
      for (const row of found) out.push(await postAnswer(db, place, row));
      return { posts: out };
    },
  });

  const syncNow = recordTool({
    name: 'social.posts.sync',
    title: "Read a social account's posts now",
    description: "Reads the posts of one connected social account (or every one) at its network now, as the 15-minute read does: posts made directly on the network join the calendar as published outside the app, figures update, and removed posts show as removed.",
    input: z.object({ accountId: Id.optional() }),
    output: z.object({ captured: z.number().int(), updated: z.number().int(), removed: z.number().int() }),
    tables: ['campaigns', 'campaign_targets', 'social_accounts'],
    actionClass: 'irreversible',
    undo: { none: "What the network holds stands; its next read changes it." },
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{}],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const first = dbOf(context);
      const found =
        input.accountId === undefined
          ? await rows<Row>(first, `SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected' ORDER BY id`, [place.subAccountId, place.accountId])
          : await accountsHere(first, place, [input.accountId]);
      const accounts = found.filter((account) => {
        const network = networks.get(String(account['network']));
        const rule = { label: network?.label ?? String(account['network']), closed: network?.closedToOutsideAgents === true, ownCredentials: account['own_credentials'] === true };
        if (input.accountId !== undefined) {
          holdOutsideAgents(context, rule, 'its posts');
          return true;
        }
        try {
          holdOutsideAgents(context, rule, 'its posts');
          return true;
        } catch {
          return false;
        }
      });
      const asks: PostsAsk[] = [];
      for (const account of accounts) {
        const ask = await postsAsk(first, networks, account);
        if (ask) asks.push(ask);
      }
      const answers = asks.length === 0 ? new Map<string, PostsRead>() : await context.outside(() => readPosts(asks), { again: 'reads' });
      const db = dbOf(context);
      const total = { captured: 0, updated: 0, removed: 0 };
      for (const account of accounts) {
        const now = await loadRow(db, place, ACCOUNT, account.id, true);
        if (!now) continue;
        const got = await syncAccount(context, db, place, networks, now, answers.get(account.id));
        total.captured += got.captured;
        total.updated += got.updated;
        total.removed += got.removed;
      }
      return context.activity.recorded ? total : kept(context, total);
    },
  });

  return [create, update, validate, schedule, publish, remove, get, list, syncNow];
}

function shift(at: string, every: 'day' | 'week' | 'month' | 'year', n: number, zone: string): string {
  const tz = isTimeZone(zone) ? zone : 'UTC';
  const anchor = Date.parse(at);
  const date = dateOf(anchor, tz);
  const sinceMidnight = anchor + offsetAt(anchor, tz) - Date.parse(`${date}T00:00:00Z`);
  const minutes = Math.floor(sinceMidnight / 60_000);
  const time = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const day = every === 'day' ? addDays(date, n) : every === 'week' ? addDays(date, 7 * n) : addMonths(date, (every === 'year' ? 12 : 1) * n);
  return new Date(instantAt(day, time, tz) + (sinceMidnight % 60_000)).toISOString();
}
