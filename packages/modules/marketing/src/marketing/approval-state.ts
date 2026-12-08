// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { cancelEvents, scheduleEvent, type DispatchSender } from '@mados/engine';
import { Id, actingUser, dbOf, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { fixPage, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, loadRow, logChange, mustLoad, principalOf, sameStored, snapshotOf, text, undoTarget, type ObjectKind, type Row } from '../objects.ts';
import { CAMPAIGN, contentOf, keptSender, liveCampaign } from './common.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const APPROVAL: ObjectKind = {
  kind: 'campaign-approval',
  table: 'campaign_approvals',
  columns: ['campaign_id', 'content_version', 'status', 'approver_ids', 'message', 'requested_by', 'requested_by_user', 'requester', 'requested_at', 'decided_by', 'decider', 'decided_at', 'comment', 'client_review_email', 'staff_review'],
  remove: { status: 'withdrawn' },
};

export const OVERDUE_TOOL = 'campaigns.approval.overdue';
const overdueKey = (campaignId: string) => `campaign-approval-overdue:${campaignId}`;
export const overdueAttention = (campaignId: string) => `campaign-approval-overdue:campaign:${campaignId}`;

const Instant = BoundedOffsetInstant;
export const StaffReview = z.object({ name: z.string(), userId: Id, at: Instant, comment: z.string(), recommendation: z.enum(['approve', 'reject']), contentVersion: z.number().int() });

function previousClient(request: Row): string | null {
  if (typeof request['client_review_email'] === 'string') return request['client_review_email'];
  if ((request['approver_ids'] as string[] | null)?.length) return null;
  return String(request['decided_by']).startsWith('review-link:') ? text(request['decider']) || null : null;
}

export const shareReviewAttention = (campaignId: string) => `campaign-client-review-share:${campaignId}`;

function flagReviewLink(context: ToolContext, campaign: Row, email: string): void {
  context.activity.event({
    type: 'marketing.campaign.client-review-needed',
    schemaVersion: 1,
    data: {
      campaignId: campaign.id,
      attention: {
        key: shareReviewAttention(campaign.id),
        kind: 'campaign-client-review-share',
        title: 'Share the revised post for client approval',
        detail: `The post changed. Share a fresh review link with ${email} so they can approve this version.`,
        about: { kind: CAMPAIGN.kind, id: campaign.id },
        fix: { label: 'Share review link', tool: 'campaigns.review-links.create', input: { id: campaign.id, email }, url: fixPage(context.tenant.subAccountId, `marketing/posts/${campaign.id}`) },
        right: { module: 'marketing', action: 'create' },
      },
    },
  });
}

export async function refreshClientReview(context: ToolContext, db: ClientBase, place: Place, campaign: Row): Promise<void> {
  const open = await waitingRequest(db, place, campaign.id, true);
  if (!open || typeof open['client_review_email'] !== 'string' || Number(open['content_version']) === Number(campaign['content_version'])) return;
  await changeRow(context, db, place, APPROVAL, open, { status: 'withdrawn' });
  await askAs(context, db, place, campaign, open);
}


export const ReviewLink = z.object({ id: Id, email: z.string(), status: z.enum(['active', 'revoked']), expiresAt: Instant, expired: z.boolean() });

export function linkOut(row: Row, now: number): z.input<typeof ReviewLink> {
  const expiresAt = isoOrNull(row['expires_at']) ?? new Date(0).toISOString();
  return { id: row.id, email: String(row['email']), status: row['status'] === 'revoked' ? 'revoked' : 'active', expiresAt, expired: Date.parse(expiresAt) <= now };
}

export async function linksOf(db: ClientBase, place: Place, campaignId: string): Promise<Row[]> {
  return rows<Row>(db, 'SELECT * FROM campaign_review_links WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 ORDER BY created_at, id', [place.subAccountId, place.accountId, campaignId]);
}

export const ApprovalRequest = z
  .object({
    requestId: Id,
    status: z.enum(['waiting', 'approved', 'rejected', 'withdrawn']),
    contentVersion: z.number().int(),
    approverIds: z.array(Id),
    message: z.string(),
    requestedBy: z.string(),
    requestedAt: Instant,
    decidedBy: z.string().nullable(),
    decider: z.string().nullable(),
    decidedAt: Instant.nullable(),
    comment: z.string().nullable(),
    reviewLinks: z.array(ReviewLink),
    clientReviewEmail: z.string().nullable(),
    staffReview: StaffReview.nullable(),
  })
  .nullable();

export async function approvalRequestOf(context: ToolContext, db: ClientBase, place: Place, campaignId: string): Promise<z.input<typeof ApprovalRequest>> {
  const own = await waitingRequest(db, place, campaignId);
  const campaign = own ? undefined : await one<Row>(db, 'SELECT id, series_id, approval FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, campaignId]);
  const request = own ?? (campaign ? await seriesRequest(db, place, campaign) : undefined) ?? (await lastDecided(db, place, campaignId));
  if (!request) return null;
  const now = context.now();
  return {
    requestId: request.id,
    status: request['status'] as 'waiting' | 'approved' | 'rejected' | 'withdrawn',
    contentVersion: Number(request['content_version']),
    approverIds: (request['approver_ids'] as string[] | null) ?? [],
    message: text(request['message']),
    requestedBy: String(request['requested_by']),
    requestedAt: isoOrNull(request['requested_at']) ?? new Date(0).toISOString(),
    decidedBy: (request['decided_by'] as string | null) ?? null,
    decider: (request['decider'] as string | null) ?? null,
    decidedAt: isoOrNull(request['decided_at']),
    comment: (request['comment'] as string | null) ?? null,
    reviewLinks: (await linksOf(db, place, campaignId)).filter((l) => !request['client_review_email'] || l['approval_request_id'] === request.id && l['content_version'] === request['content_version']).map((l) => linkOut(l, now)),
    clientReviewEmail: typeof request['client_review_email'] === 'string' ? request['client_review_email'] : null,
    staffReview: StaffReview.nullable().parse(request['staff_review'] ?? null),
  };
}

export const APPROVER_ME = z.literal('me').describe('me lists only Campaigns whose open approval request waits for your decision.');

export function approverOf(context: ToolContext, approver: 'me' | undefined): string | null | false {
  if (approver === undefined) return null;
  return actingUser(context.tenant) ?? false;
}

export const WAITS_FOR = (param: string) => `(${param}::uuid IS NULL OR EXISTS (
  SELECT 1 FROM campaign_approvals a WHERE a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.campaign_id = c.id
    AND a.status = 'waiting' AND ${param}::uuid = ANY (a.approver_ids)))`;

export async function waitingRequest(db: ClientBase, place: Place, campaignId: string, lock = false): Promise<Row | undefined> {
  return one<Row>(
    db,
    `SELECT * FROM campaign_approvals WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status = 'waiting'
     ORDER BY requested_at DESC, id DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, campaignId],
  );
}

export async function seriesRequest(db: ClientBase, place: Place, campaign: Row, lock = false): Promise<Row | undefined> {
  const series = campaign['series_id'];
  if (typeof series !== 'string' || campaign['approval'] !== 'requested') return undefined;
  return one<Row>(
    db,
    `SELECT a.* FROM campaign_approvals a JOIN campaigns c ON c.sub_account_id = a.sub_account_id AND c.account_id = a.account_id AND c.id = a.campaign_id
      WHERE a.sub_account_id = $1 AND a.account_id = $2 AND a.status = 'waiting' AND c.series_id = $3 AND c.id <> $4 AND c.deleted_at IS NULL
      ORDER BY a.requested_at DESC, a.id DESC LIMIT 1 ${lock ? 'FOR UPDATE OF a' : ''}`,
    [place.subAccountId, place.accountId, series, campaign.id],
  );
}

export async function lockSeries(db: ClientBase, place: Place, seriesId: string): Promise<void> {
  await rows(db, 'SELECT id FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND series_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE', [place.subAccountId, place.accountId, seriesId]);
}

export async function lockedCampaignSeries(db: ClientBase, place: Place, id: string, type?: string): Promise<Row> {
  const series = (await liveCampaign(db, place, id, false, type))['series_id'];
  if (typeof series === 'string') await lockSeries(db, place, series);
  const campaign = await liveCampaign(db, place, id, true, type);
  if (typeof campaign['series_id'] === 'string' && campaign['series_id'] !== series) {
    throw new ToolError({ code: 'operation_in_progress', message: 'The post just joined a different series. Try again.' });
  }
  return campaign;
}

export async function seriesFollowers(db: ClientBase, place: Place, seriesId: string, except: readonly string[]): Promise<Row[]> {
  return rows<Row>(
    db,
    `SELECT c.* FROM campaigns c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.series_id = $3 AND c.deleted_at IS NULL AND c.approval = 'requested' AND NOT (c.id = ANY ($4::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM campaign_approvals a WHERE a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.campaign_id = c.id AND a.status = 'waiting')
     ORDER BY c.id FOR UPDATE OF c`,
    [place.subAccountId, place.accountId, seriesId, [...except]],
  );
}

export async function lastDecided(db: ClientBase, place: Place, campaignId: string): Promise<Row | undefined> {
  return one<Row>(
    db,
    `SELECT * FROM campaign_approvals WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status IN ('approved', 'rejected')
     ORDER BY decided_at DESC, id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, campaignId],
  );
}

export async function requestsOf(db: ClientBase, place: Place, campaignId: string): Promise<Row[]> {
  return rows<Row>(db, 'SELECT * FROM campaign_approvals WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 ORDER BY requested_at DESC, id DESC', [
    place.subAccountId,
    place.accountId,
    campaignId,
  ]);
}

export function campaignWords(campaign: Row): string {
  const type = String(campaign['type']);
  if (type === 'social' || type === 'profile-post') return contentOf(campaign).text.slice(0, 200);
  return (text(campaign['name']) || text((campaign['content'] as Record<string, unknown> | null)?.['subject'])).slice(0, 200);
}

export function kindWords(campaign: Row): string {
  switch (String(campaign['type'])) {
    case 'social':
      return 'social post';
    case 'email':
      return 'email Campaign';
    case 'ad':
      return 'ad';
    default:
      return 'business profile post';
  }
}

export async function fileRequest(context: ToolContext, db: ClientBase, place: Place, campaign: Row, approverIds: readonly string[], message: string, requester: DispatchSender | null, askedAs?: Row): Promise<Row> {
  const email = campaign['type'] === 'social' && askedAs ? previousClient(askedAs) : null;
  const row = await insertRow(db, place, APPROVAL, {
    id: uuidv7(),
    campaign_id: campaign.id,
    content_version: Number(campaign['content_version']),
    status: 'waiting',
    approver_ids: [...approverIds],
    client_review_email: email,
    message,
    requested_by: askedAs ? String(askedAs['requested_by']) : principalOf(context),
    requested_by_user: askedAs ? (askedAs['requested_by_user'] ?? null) : actingUser(context.tenant),
    requester,
    requested_at: new Date(context.now()).toISOString(),
  });
  logChange(context, APPROVAL, null, row);
  tellApprovers(context, campaign, row.id, approverIds);
  if (email) flagReviewLink(context, campaign, email);
  return row;
}

export function tellApprovers(context: ToolContext, campaign: Row, requestId: string, approverIds: readonly string[]): void {
  context.activity.event({
    type: 'marketing.campaign.approval-requested',
    schemaVersion: 1,
    data: {
      campaignId: campaign.id,
      requestId,
      ...(approverIds.length === 0
        ? {}
        : { notify: { userIds: [...approverIds], kind: 'record.assigned', title: `A ${kindWords(campaign)} waits for your approval`, body: campaignWords(campaign), recordId: campaign.id } }),
    },
  });
}

export async function askAgain(context: ToolContext, db: ClientBase, place: Place, campaign: Row, from?: string | null): Promise<void> {
  if (campaign['approval'] !== 'requested') return;
  const open = (await waitingRequest(db, place, campaign.id)) ?? (await seriesRequest(db, place, campaign));
  if (open) return;
  const prior = typeof campaign['approved_request_id'] === 'string' ? await loadRow(db, place, APPROVAL, campaign['approved_request_id']) : undefined;
  const last = prior ?? (await lastDecided(db, place, campaign.id)) ?? (from ? await lastDecided(db, place, from) : undefined);
  if (!last) return;
  await fileRequest(context, db, place, campaign, (last['approver_ids'] as string[] | null) ?? [], text(last['message']), keptSender(last['requester']), campaign['type'] === 'social' && previousClient(last) ? last : undefined);
}

export function sendsSame(a: Row, b: Row): boolean {
  const sent = (row: Row) => {
    const c = contentOf(row);
    return { text: c.text, media: c.media, link: c.link, firstComment: c.firstComment, versions: c.versions, accountIds: row['account_ids'] ?? [] };
  };
  return sameStored(sent(a), sent(b));
}

export async function askAs(context: ToolContext, db: ClientBase, place: Place, campaign: Row, from: Row): Promise<Row> {
  return fileRequest(context, db, place, campaign, (from['approver_ids'] as string[] | null) ?? [], text(from['message']), keptSender(from['requester']), from);
}

export async function keepDecidable(context: ToolContext, db: ClientBase, place: Place, seriesId: string | null, gone: readonly Row[], waitedOn: readonly Row[]): Promise<void> {
  const asked = (r: Row) => Date.parse(isoOrNull(r['requested_at']) ?? '') || 0;
  const from = [...waitedOn].sort((a, b) => asked(a) - asked(b) || (a.id < b.id ? -1 : 1)).at(-1);
  if (!from) return;
  if (seriesId !== null) {
    const first = await one<Row>(
      db,
      `SELECT c.* FROM campaigns c WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.series_id = $3 AND c.deleted_at IS NULL AND c.approval = 'requested'
         AND NOT EXISTS (SELECT 1 FROM campaign_approvals a WHERE a.sub_account_id = c.sub_account_id AND a.account_id = c.account_id AND a.campaign_id = c.id AND a.status = 'waiting')
       ORDER BY c.scheduled_at NULLS LAST, c.id LIMIT 1`,
      [place.subAccountId, place.accountId, seriesId],
    );
    if (first && !(await seriesRequest(db, place, first))) {
      if (gone.some((post) => post.id === from['campaign_id'])) await changeRow(context, db, place, APPROVAL, from, { campaign_id: first.id });
      else await askAs(context, db, place, first, from);
    }
  }
  for (const post of gone) {
    if (post['deleted_at'] !== null || post['approval'] !== 'requested' || (await waitingRequest(db, place, post.id))) continue;
    await askAs(context, db, place, post, from);
  }
}

function requestHolder(state: unknown): string | null {
  return state && typeof state === 'object' && 'campaign_id' in state && typeof state.campaign_id === 'string' ? state.campaign_id : null;
}

export function approvalUndoTarget(): RecordUndoTarget {
  const ordinary = undoTarget(APPROVAL);
  return {
    ...ordinary,
    after: [CAMPAIGN.kind],
    async restore(db, place, id, state, was) {
      const destination = requestHolder(state);
      const previous = requestHolder(was);
      if (destination && previous && destination !== previous) {
        const open = await mustLoad(db, place, APPROVAL, id);
        const campaign = await loadRow(db, place, CAMPAIGN, destination);
        if (open['status'] === 'waiting' && (!campaign || campaign['deleted_at'] !== null || campaign['approval'] !== 'requested')) {
          const held = snapshotOf(open, APPROVAL);
          return { version: Number(open.version), put: { before: held, after: held } };
        }
      }
      return ordinary.restore(db, place, id, state, was);
    },
    async afterUndo(context, place, items) {
      const db = dbOf(context);
      for (const item of items) {
        const request = await loadRow(db, place, APPROVAL, item.recordId);
        if (!request) continue;
        const holders = new Set([requestHolder(item.was), requestHolder(request)]);
        for (const id of holders) {
          if (!id) continue;
          const campaign = await loadRow(db, place, CAMPAIGN, id, true);
          if (!campaign || campaign['type'] !== 'social' || campaign['deleted_at'] !== null || campaign['approval'] !== 'requested') continue;
          if (!(await waitingRequest(db, place, id)) && !(await seriesRequest(db, place, campaign))) await askAs(context, db, place, campaign, request);
        }
      }
    },
  };
}

export async function watchApproval(db: ClientBase, campaign: Row, now: number): Promise<void> {
  const at = campaign['scheduled_at'];
  if (campaign['status'] === 'waiting-approval' && campaign['deleted_at'] === null && at instanceof Date) {
    await scheduleEvent(db, { key: overdueKey(campaign.id), type: 'marketing.campaign.approval-due', data: { campaignId: campaign.id }, at, now, tool: OVERDUE_TOOL });
  } else {
    await cancelEvents(db, overdueKey(campaign.id));
  }
}
