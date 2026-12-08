// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, invalid, kept, listParam, placeOf, recordTool, rows, type Place, requireRight } from '@mados/record-core';
import { ToolError, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, isoOrNull, loadRow, text, type Row } from '../objects.ts';
import { AD_SET, atNetworkRow, scheduleOntoAds } from './ads/levels.ts';
import { CAMPAIGN, CampaignStatus, MARKETING, ApprovalState, contentOf, liveCampaign, zoneHere } from './common.ts';
import { APPROVER_ME, ApprovalRequest, WAITS_FOR, approvalRequestOf, approverOf, overdueAttention, watchApproval } from './approval-state.ts';
import { holdTargets, queuePost } from './posts.ts';
import { BULK_CANCEL, BULK_GET, SEND_TOOL, jobsOf, unschedule } from './email-sends.ts';
import { BULK_STATUS, liveEmailStatuses } from './email-campaigns.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;
const Type = z.enum(['social', 'email', 'ad', 'profile-post']);
const StatusFilter = z.enum(['draft', 'waiting-approval', 'scheduled', 'sent', 'failed', 'cancelled', 'removed']);
const SENT = ['publishing', 'published', 'partly-published', 'sending', 'sent', 'paused'];

export const CalendarItem = z.object({
  id: Id,
  type: Type,
  name: z.string(),
  status: CampaignStatus,
  at: Instant,
  scheduledAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  accountIds: z.array(Id),
  tags: z.array(z.string()),
  approval: ApprovalState,
  outside: z.boolean(),
  summary: z.string(),
  seriesId: Id.nullable().describe('The repeating series a social post belongs to, null when it does not repeat.'),
});

export function itemOut(row: Row): z.input<typeof CalendarItem> {
  const type = Type.parse(row['type']);
  const at = isoOrNull(row['scheduled_at']) ?? isoOrNull(row['published_at']) ?? isoOrNull(row['created_at']) ?? new Date(0).toISOString();
  const words = type === 'social' || type === 'profile-post' ? contentOf(row).text : text((row['content'] as Record<string, unknown> | null)?.['subject']);
  return {
    id: row.id,
    type,
    name: text(row['name']),
    status: CampaignStatus.parse(row['status']),
    at,
    scheduledAt: isoOrNull(row['scheduled_at']),
    endsAt: isoOrNull(row['ends_at']),
    accountIds: (row['account_ids'] as string[] | null) ?? [],
    tags: (row['tags'] as string[] | null) ?? [],
    approval: ApprovalState.parse(row['approval']),
    outside: row['outside'] === true,
    summary: (text(row['name']) || words).slice(0, 140),
    seriesId: typeof row['series_id'] === 'string' ? row['series_id'] : null,
  };
}

export async function requeue(db: ClientBase, place: Place, post: Row, now: number): Promise<void> {
  if (post['type'] !== 'social' || post['status'] !== 'scheduled') return;
  await holdTargets(db, place, post.id);
  await queuePost(db, place, post, now);
}

export function calendarTools(now: () => number): AnyTool[] {
  const list = recordTool({
    name: 'campaigns.list',
    title: 'See Campaigns on the calendar',
    description:
      "Every Campaign of the Sub-account between two times (social posts, email campaigns, ads and business profile posts, including posts made directly on the networks), for the calendar by day, week or month or the list: by type, status (draft, waiting-approval, scheduled, sent, failed), social account, tag and approval (approval requested, or approver me: those whose open request waits for the calling User). Times are instants; timeZone is the Sub-account's, which the calendar shows them in. Ads span their days.",
    input: z.object({
      from: Instant,
      to: Instant,
      types: listParam(Type).optional(),
      statuses: listParam(StatusFilter).optional(),
      accountId: Id.optional(),
      tag: z.string().optional(),
      approval: ApprovalState.optional().describe('Only Campaigns whose approval is in this state; requested lists those waiting for a decision.'),
      approver: APPROVER_ME.optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional(),
    }),
    output: z.object({ timeZone: z.string(), campaigns: z.array(CalendarItem) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: ['settings.get', BULK_STATUS],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ from: '2027-01-18T00:00:00.000Z', to: '2027-01-25T00:00:00.000Z' }, { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z', types: ['social'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (Date.parse(input.to) <= Date.parse(input.from)) throw invalid('to', 'The period ends before it starts.');
      const wanted = input.statuses === undefined ? null : input.statuses.flatMap((s) => (s === 'sent' ? SENT : [s]));
      const statuses = wanted;
      const approver = approverOf(context, input.approver);
      if (approver === false) return { timeZone: await zoneHere(context), campaigns: [] };
      const found = await rows<Row>(
        db,
        `SELECT * FROM campaigns c WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
           AND coalesce(scheduled_at, published_at, created_at) < $4
           AND coalesce(ends_at, scheduled_at, published_at, created_at) >= $3
           AND ($5::text[] IS NULL OR type = ANY ($5))
           AND ($6::text[] IS NULL OR status = ANY ($6) OR (type = 'email' AND status IN ('scheduled', 'sending') AND cardinality(bulk_job_ids) > 0))
           AND ($7::uuid IS NULL OR $7 = ANY (account_ids))
           AND ($8::text IS NULL OR $8 = ANY (tags))
           AND ($10::text IS NULL OR approval = $10)
           AND ${WAITS_FOR('$11')}
         ORDER BY coalesce(scheduled_at, published_at, created_at), id LIMIT $9`,
        [place.subAccountId, place.accountId, input.from, input.to, input.types ?? null, statuses, input.accountId ?? null, input.tag ?? null, input.limit ?? 500, input.approval ?? null, approver],
      );
      const live = await liveEmailStatuses(context, db, place, found);
      const campaigns = found.map((row) => ({ ...itemOut(row), status: live.get(row.id) ?? CampaignStatus.parse(row['status']) })).filter((c) => wanted === null || wanted.includes(c.status));
      return { timeZone: await zoneHere(context), campaigns };
    },
  });

  const get = recordTool({
    name: 'campaigns.get',
    title: 'Read a Campaign',
    description: 'One Campaign of any type as the calendar shows it: its type, status, time, accounts, tags and approval, with its open approval request (who may approve it, and the review links) or else the last one decided.',
    input: z.object({ id: Id }),
    output: CalendarItem.extend({ approvalRequest: ApprovalRequest }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    includes: [BULK_STATUS],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await liveCampaign(db, place, input.id);
      const status = (await liveEmailStatuses(context, db, place, [row])).get(row.id) ?? CampaignStatus.parse(row['status']);
      return { ...itemOut(row), status, approvalRequest: await approvalRequestOf(context, db, place, row.id) };
    },
  });

  const reschedule = recordTool({
    name: 'campaigns.reschedule',
    title: 'Move a Campaign on the calendar',
    description:
      "Moves a Campaign that has not gone yet to another time, by dragging or by editing its time: it keeps its approval, and the move is logged and can be undone. A Campaign that went cannot be moved; a scheduled email Campaign's send is taken back before it starts and sent again at the new time, its recipients fixed again, in the same batches, inside its send window and, with recipientTimeZone, at that time in each recipient's zone. A draft ad's start is its Ad set's, so moving it moves the Ad set and every ad in it; one whose Ad set is at its network is refused. An internal agent's move of a scheduled Campaign waits for a person, as scheduling it does.",
    input: z.object({ id: Id, scheduledAt: Instant }),
    output: CalendarItem,
    tables: ['campaigns', 'campaign_targets', 'ad_sets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'edit' },
    includes: [BULK_GET, BULK_CANCEL, SEND_TOOL],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ id: EXAMPLE_ID, scheduledAt: '2027-01-19T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true);
      if (before['outside'] === true || !['draft', 'waiting-approval', 'scheduled', 'failed'].includes(String(before['status']))) {
        throw invalid('id', 'A Campaign that went out cannot be moved.');
      }
      if ((before['status'] === 'scheduled' || before['status'] === 'waiting-approval') && Date.parse(input.scheduledAt) < context.now() - 60_000) throw invalid('scheduledAt', 'That time has passed; choose a later one.');
      if (before['type'] === 'email' && jobsOf(before).length > 0) {
        if (new Date(String(before['scheduled_at'])).getTime() === Date.parse(input.scheduledAt)) return kept(context, itemOut(before));
        await requireRight(context, place, MARKETING, 'send', 'moving a scheduled email Campaign');
        const { batch } = await unschedule(context, db, place, before);
        const sent = await context.tools.call(SEND_TOOL, { id: before.id, at: input.scheduledAt, ...(batch === null ? {} : { batch }) });
        if (!sent.ok) throw new ToolError(sent.error);
        const row = await liveCampaign(db, place, before.id);
        context.activity.event({ type: 'marketing.campaign.rescheduled', schemaVersion: 1, data: { campaignId: row.id, scheduledAt: input.scheduledAt } });
        return itemOut(row);
      }
      if (before['type'] === 'ad') {
        const held = await rows<{ ad_set_id: string | null }>(db, 'SELECT ad_set_id FROM ads WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, before.id]);
        const setId = held[0]?.ad_set_id ?? null;
        const set = setId === null ? undefined : await loadRow(db, place, AD_SET, setId, true);
        if (set) {
          if (atNetworkRow(set)) throw invalid('scheduledAt', "Its Ad set is at its network, where its start is fixed: duplicate it with ad-sets.duplicate to run it at another time.");
          const ends = isoOrNull(set['ends_at']);
          if (ends !== null && Date.parse(ends) <= Date.parse(input.scheduledAt)) throw invalid('scheduledAt', "That is after its Ad set ends; move the end first with ad-sets.update.");
          const moved = await changeRow(context, db, place, AD_SET, set, { starts_at: input.scheduledAt });
          if (!moved.changed) return kept(context, itemOut(before));
          await scheduleOntoAds(context, db, place, moved.row);
          const row = await liveCampaign(db, place, before.id);
          context.activity.event({ type: 'marketing.campaign.rescheduled', schemaVersion: 1, data: { campaignId: row.id, scheduledAt: input.scheduledAt, adSetId: set.id } });
          return itemOut(row);
        }
      }
      const { row, changed } = await changeRow(context, db, place, CAMPAIGN, before, { scheduled_at: input.scheduledAt });
      if (!changed) return kept(context, itemOut(row));
      await requeue(db, place, row, now());
      await watchApproval(db, row, now());
      const waits = row['status'] === 'waiting-approval';
      context.activity.event({ type: 'marketing.campaign.rescheduled', schemaVersion: 1, data: { campaignId: row.id, scheduledAt: input.scheduledAt, ...(waits ? { attentionResolved: overdueAttention(row.id) } : {}) } });
      return itemOut(row);
    },
  });

  return [list, get, reschedule];
}
