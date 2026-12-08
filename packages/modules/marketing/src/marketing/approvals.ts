// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { addPublicToken, secrets } from '@mados/db';
import { DueEvent, scheduledBy, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, forbidden, invalid, kept, notFound, one, placeOf, recordTool, userAccess, userInSubAccount, type Place } from '@mados/record-core';
import { appLink, bearerText, fixPage, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, sameStored, insertRow, isoOrNull, logChange, principalOf, text, type ObjectKind, type Row } from '../objects.ts';
import { APPROVAL, OVERDUE_TOOL, ReviewLink, shareReviewAttention, askAs, campaignWords, linkOut, linksOf, fileRequest, kindWords, lastDecided, lockedCampaignSeries, overdueAttention, sendsSame, seriesFollowers, seriesRequest, tellApprovers, waitingRequest, watchApproval } from './approval-state.ts';
import { CalendarItem, itemOut } from './calendar.ts';
import { ApprovalState, CAMPAIGN, CampaignStatus, MARKETING, SCHEDULE_TOOL, StoredMedia, accountsHere, checkPost, contentOf, keptSender, liveCampaign, versionFor, type Networks } from './common.ts';
import { holdTargets, queuePost } from './posts.ts';
import { POST_VALUE_READS, filledPost, filledProblems } from './post-values.ts';
import { emailContentOf, read, TEMPLATE_RENDER } from './email-campaigns.ts';
import { BULK_CANCEL, BULK_GET, jobsOf, unschedule, versionOf } from './email-sends.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

export const REVIEW_LINK: ObjectKind = {
  kind: 'campaign-review-link',
  table: 'campaign_review_links',
  columns: ['campaign_id', 'email', 'status', 'expires_at', 'created_by', 'content_version', 'approval_request_id'],
  remove: { status: 'revoked' },
};

export const LINK_TOKEN = 'marketing.campaign-review';
const LINK_SECRET = 'marketing.review-link';
const LINK_DAYS = 7;
const EXPIRED_GRACE_DAYS = 30;
const DAY = 86_400_000;

const Instant = BoundedOffsetInstant;
const Token = z.string().min(22).max(512);
const COPY = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "A Sub-account's own Campaigns, not configuration." } as const;
const NOT_GONE = ['draft', 'scheduled', 'waiting-approval', 'failed'];


const CampaignApproval = z.object({
  id: Id,
  requestId: Id,
  campaignId: Id,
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
  campaign: CalendarItem,
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const normalEmail = (email: string) => email.trim().toLowerCase();

async function approvalOut(context: ToolContext, db: ClientBase, place: Place, request: Row, campaign: Row): Promise<z.input<typeof CampaignApproval>> {
  const now = context.now();
  return {
    id: request.id,
    requestId: request.id,
    campaignId: campaign.id,
    status: request['status'] as z.input<typeof CampaignApproval>['status'],
    contentVersion: Number(request['content_version']),
    approverIds: (request['approver_ids'] as string[] | null) ?? [],
    message: text(request['message']),
    requestedBy: String(request['requested_by']),
    requestedAt: isoOrNull(request['requested_at']) ?? new Date(0).toISOString(),
    decidedBy: (request['decided_by'] as string | null) ?? null,
    decider: (request['decider'] as string | null) ?? null,
    decidedAt: isoOrNull(request['decided_at']),
    comment: (request['comment'] as string | null) ?? null,
    reviewLinks: (await linksOf(db, place, campaign.id)).map((l) => linkOut(l, now)),
    campaign: itemOut(campaign),
  };
}

async function linkUrl(context: ToolContext, token: string): Promise<string> {
  const theme = await context.tools.call('brands.theme.get', {});
  const host = theme.ok ? (theme.data as { appHost?: unknown }).appHost : null;
  return appLink(typeof host === 'string' && host !== '' ? host : 'review.invalid', `/campaign-review/${token}`);
}

function linkShowsVersion(link: Row, campaign: Row, request: Row | undefined): boolean {
  if (campaign['type'] !== 'social') return true;
  if (request?.['client_review_email']) {
    return link['approval_request_id'] === request.id && link['email'] === request['client_review_email'] && link['content_version'] === campaign['content_version'];
  }
  if (request && link['approval_request_id'] === request.id) return true;
  if (link['content_version'] !== null && link['content_version'] !== campaign['content_version']) return false;
  const requestId = request?.id ?? campaign['approved_request_id'];
  return !requestId || link['approval_request_id'] === null || requestId === link['approval_request_id'];
}

async function requestForSharing(db: ClientBase, place: Place, campaign: Row): Promise<Row | undefined> {
  const own = await waitingRequest(db, place, campaign.id, true);
  if (own) return own;
  const shared = await seriesRequest(db, place, campaign, true);
  return shared?.['client_review_email'] ? shared : undefined;
}

async function linkByToken(db: ClientBase, place: Place, token: string, lock = false): Promise<Row | null> {
  const row = await one<Row>(db, `SELECT * FROM campaign_review_links WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    sha256(token),
  ]);
  return row && row['status'] === 'active' ? row : null;
}

function expiredLink(row: Row, now: number): ToolError | null {
  const end = row['expires_at'] instanceof Date ? row['expires_at'].getTime() : Date.parse(String(row['expires_at']));
  if (end > now) return null;
  return forbidden(`This review link expired on ${new Date(end).toISOString().slice(0, 10)}. Ask whoever sent it for a new one.`);
}

async function approversOk(db: ClientBase, place: Place, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  for (const [i, id] of ids.entries()) {
    const user = await userInSubAccount(db, place, id);
    const access = user.ok ? await userAccess(db, place, id) : null;
    if (access === null) throw invalid(`approverIds.${i}`, 'There is no such User in this Sub-account.');
    if (!access.may(MARKETING, 'view')) throw invalid(`approverIds.${i}`, `${user.name} cannot see this Campaign: their Role has no view in Marketing, so they cannot approve it.`);
  }
  return unique;
}

async function approvable(context: ToolContext, db: ClientBase, place: Place, networks: Networks, campaign: Row): Promise<void> {
  if (campaign['outside'] === true) throw invalid('id', 'Posts made directly on the network went out already; there is nothing to approve.');
  if (!NOT_GONE.includes(String(campaign['status']))) throw invalid('id', 'This Campaign went out already; there is nothing to approve.');
  if (campaign['type'] !== 'social') return;
  const accounts = await accountsHere(db, place, (campaign['account_ids'] as string[] | null) ?? []);
  if (accounts.length === 0) throw invalid('id', 'Choose at least one social account before sending the post for approval.');
  const problems = await filledProblems(context, contentOf(campaign), accounts, networks);
  if (problems.length > 0) {
    throw new ToolError({ code: 'invalid_input', message: `Fix the post before sending it for approval: ${problems.map((p) => p.message).join(' ')}`, fields: problems.map((p) => ({ path: p.path, message: p.message })) });
  }
}

async function markRequested(context: ToolContext, db: ClientBase, place: Place, campaign: Row): Promise<Row> {
  const values: Record<string, unknown> = { approval: 'requested', approval_comment: null };
  if (campaign['type'] === 'email' && jobsOf(campaign).length > 0) {
    await unschedule(context, db, place, campaign);
    values['status'] = 'draft';
  } else if (campaign['status'] === 'scheduled') values['status'] = 'waiting-approval';
  const { row } = await changeRow(context, db, place, CAMPAIGN, campaign, values);
  if (campaign['status'] === 'scheduled') await holdTargets(db, place, campaign.id);
  await watchApproval(db, row, context.now());
  return row;
}

export function approvalTools(networks: Networks): AnyTool[] {
  const request = recordTool({
    name: 'campaigns.approval.request',
    title: 'Send a Campaign for approval',
    description:
      "Sends a Campaign to chosen approvers (Users of the Sub-account who may view Marketing, such as the client's Owner), who each get a Notification, see each network's version and approve or reject it. Asking again adds approvers to the open request. A scheduled Campaign waits until approved; one still waiting at its time is not sent, and Needs attention says so. A scheduled email Campaign's send is taken back before it starts, and it is sent again once approved. A change to what goes out after approval asks the same approvers again. Agents can ask for approval but never give it. For someone outside the Sub-account, use campaigns.review-links.create.",
    input: z.object({
      id: Id,
      approverIds: z.array(Id).min(1).max(20),
      message: z.string().max(2_000).optional().describe('A note to the approvers.'),
    }),
    output: CampaignApproval,
    tables: ['campaigns', 'campaign_approvals', 'campaign_targets', 'email_ab_tests'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    includes: [BULK_GET, BULK_CANCEL, ...POST_VALUE_READS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, approverIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await liveCampaign(db, place, input.id, true);
      const approverIds = await approversOk(db, place, input.approverIds);
      await approvable(context, db, place, networks, before);
      const open = await requestForSharing(db, place, before);
      if (!open && before['approval'] === 'approved' && Number(before['approved_version']) === Number(before['content_version'])) {
        const last = await lastDecided(db, place, before.id);
        if (last) return kept(context, await approvalOut(context, db, place, last, before));
      }
      if (open) {
        const had = (open['approver_ids'] as string[] | null) ?? [];
        const added = approverIds.filter((id) => !had.includes(id));
        const values: Record<string, unknown> = {};
        if (added.length > 0) values['approver_ids'] = [...had, ...added];
        if (input.message !== undefined && input.message !== text(open['message'])) values['message'] = input.message;
        if (Number(open['content_version']) !== Number(before['content_version'])) values['content_version'] = Number(before['content_version']);
        const { row, changed } = await changeRow(context, db, place, APPROVAL, open, values);
        const campaign = before['approval'] === 'requested' ? before : await markRequested(context, db, place, before);
        if (!changed && campaign === before) return kept(context, await approvalOut(context, db, place, row, campaign));
        if (added.length > 0) tellApprovers(context, campaign, row.id, added);
        return approvalOut(context, db, place, row, campaign);
      }
      const campaign = await markRequested(context, db, place, before);
      const row = await fileRequest(context, db, place, campaign, approverIds, input.message ?? '', scheduledBy(context.tenant, SCHEDULE_TOOL));
      return approvalOut(context, db, place, row, campaign);
    },
  });

  const linkCreate = recordTool({
    name: 'campaigns.review-links.create',
    title: 'Make a review link for an outside reviewer',
    description:
      "Makes a review link for someone outside the Sub-account (by their email), which opens only this Campaign, with each network's version, and lets them approve or reject it, for 7 days. It sends the Campaign for approval if it is not waiting already. The answer's url is the link to send them, answered only to a person whose Role may make review links (null to code), as whoever holds it approves the Campaign; asking again for the same email while its link works answers the same link. Only a person makes review links.",
    input: z.object({ id: Id, email: z.email().max(320) }),
    output: z.object({ id: Id, campaignId: Id, email: z.string(), url: bearerText().nullable(), expiresAt: Instant }),
    bearer: { paths: ['url'], right: 'create' },
    tables: ['campaigns', 'campaign_approvals', 'campaign_review_links', 'campaign_targets'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    principals: ['user'],
    includes: ['brands.theme.get', ...POST_VALUE_READS],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, email: 'owner@acme.example' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const before = await liveCampaign(db, place, input.id, true);
      await approvable(context, db, place, networks, before);
      const email = normalEmail(input.email);
      const open = await requestForSharing(db, place, before);
      const version = before['type'] === 'social' ? Number(before['content_version']) : null;
      if (open?.['client_review_email'] && email !== open['client_review_email']) throw invalid('email', 'Share this revised post with the client who approved the previous version.');
      const live = (await linksOf(db, place, before.id)).find((l) => l['email'] === email && l['status'] === 'active' && (l['expires_at'] as Date).getTime() > now && (version === null || (open && linkShowsVersion(l, before, open))));
      if (live && open) {
        const token = await secrets.get(db, String(live['link_secret_id']), LINK_SECRET);
        if (token !== null) return kept(context, { id: live.id, campaignId: before.id, email, url: await linkUrl(context, token), expiresAt: linkOut(live, now).expiresAt });
      }
      const campaign = before['approval'] === 'requested' ? before : await markRequested(context, db, place, before);
      const request = open ?? await fileRequest(context, db, place, campaign, [], '', scheduledBy(context.tenant, SCHEDULE_TOOL));
      let link = live;
      let token: string | null = live ? await secrets.get(db, String(live['link_secret_id']), LINK_SECRET) : null;
      if (!link || token === null) {
        const expiresAt = new Date(now + LINK_DAYS * DAY);
        token = await addPublicToken(db, { kind: LINK_TOKEN, expiresAt: new Date(now + (LINK_DAYS + EXPIRED_GRACE_DAYS) * DAY) });
        const secretId = await secrets.put(db, { purpose: LINK_SECRET, value: token });
        link = await insertRow(db, place, REVIEW_LINK, {
          id: uuidv7(),
          campaign_id: campaign.id,
          content_version: version,
          approval_request_id: version === null ? null : request.id,
          email,
          link_sha256: sha256(token),
          link_secret_id: secretId,
          status: 'active',
          expires_at: expiresAt.toISOString(),
          created_by: principalOf(context),
        });
        logChange(context, REVIEW_LINK, null, link);
      }
      context.activity.event({ type: 'marketing.campaign.review-link-made', schemaVersion: 1, data: { campaignId: campaign.id, linkId: link.id, email, ...(open?.['client_review_email'] ? { attentionResolved: shareReviewAttention(campaign.id) } : {}) } });
      return { id: link.id, campaignId: campaign.id, email, url: await linkUrl(context, token), expiresAt: linkOut(link, now).expiresAt };
    },
  });

  const linkRevoke = recordTool({
    name: 'campaigns.review-links.revoke',
    title: "Revoke an outside reviewer's link",
    description:
      'Revokes a review link: from now on it opens nothing, exactly as an unknown link, and its reviewer can no longer approve or reject. The rest of the approval request stays as it is. Undo makes the link work again until its end. Only a person revokes review links.',
    input: z.object({ id: Id }),
    output: ReviewLink,
    tables: ['campaign_review_links'],
    actionClass: 'reversible',
    permission: { module: MARKETING, action: 'create' },
    principals: ['user'],
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await one<Row>(db, 'SELECT * FROM campaign_review_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, input.id]);
      if (!before) throw notFound();
      await liveCampaign(db, place, String(before['campaign_id']));
      const { row, changed } = await changeRow(context, db, place, REVIEW_LINK, before, { status: 'revoked' });
      if (changed) context.activity.event({ type: 'marketing.campaign.review-link-revoked', schemaVersion: 1, data: { campaignId: String(row['campaign_id']), linkId: row.id } });
      const out = linkOut(row, context.now());
      return changed ? out : kept(context, out);
    },
  });

  const AccountVersion = z.object({
    accountId: Id,
    network: z.string(),
    networkLabel: z.string(),
    name: z.string(),
    text: z.string(),
    media: z.array(StoredMedia),
    firstComment: z.string().nullable(),
    link: z.string().nullable(),
    options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).describe("The network's own settings this version goes with (a title, a privacy level); empty when none."),
  });

  const EmailVersion = z.object({ subject: z.string(), html: z.string(), text: z.string() });

  const linkOpen = recordTool({
    name: 'campaigns.review-links.open',
    title: 'Open a Campaign from its review link',
    description:
      "What an outside reviewer's link opens, with no sign-in: the one Campaign it was made for, with its saved email or each social network's version, its time and whether it waits for a decision. An expired link says so.",
    input: z.object({ link: Token }),
    output: z.object({
      email: z.string(),
      expiresAt: Instant,
      campaign: z.object({ id: Id, type: z.string(), name: z.string(), status: CampaignStatus, scheduledAt: Instant.nullable(), contentVersion: z.number().int(), approval: ApprovalState, versions: z.array(AccountVersion), email: EmailVersion.extend({ variantB: EmailVersion.nullable() }).nullable() }),
      waiting: z.boolean(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MARKETING, action: 'view' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: LINK_TOKEN, value: input.link }), mayCall: [TEMPLATE_RENDER] },
    includes: [TEMPLATE_RENDER],
    copy: COPY,
    examples: [{ link: 'cr-0123456789abcdefghijklmnop' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const link = await linkByToken(db, place, input.link);
      if (!link) throw notFound();
      const expired = expiredLink(link, context.now());
      if (expired) throw expired;
      const campaign = await liveCampaign(db, place, String(link['campaign_id']));
      const open = (await waitingRequest(db, place, campaign.id)) ?? (await seriesRequest(db, place, campaign));
      if (!linkShowsVersion(link, campaign, open)) throw invalid('link', 'This review link is for an earlier version. Ask for the current review link.');
      const accounts = campaign['type'] === 'social' ? await accountsHere(db, place, (campaign['account_ids'] as string[] | null) ?? []) : [];
      const content = contentOf(campaign);
      let email = null;
      if (campaign['type'] === 'email') {
        const saved = emailContentOf(campaign);
        const render = async (version: 'a' | 'b') => {
          const { templateId, subject, previewText } = versionOf(saved, version);
          const result = await read<z.infer<typeof EmailVersion>>(context, TEMPLATE_RENDER, { id: templateId, ...(subject === '' ? {} : { subject }), previewText });
          return EmailVersion.parse(result);
        };
        email = { ...await render('a'), variantB: saved.abTest === null ? null : await render('b') };
      }
      return {
        email: String(link['email']),
        expiresAt: linkOut(link, context.now()).expiresAt,
        campaign: {
          id: campaign.id,
          type: String(campaign['type']),
          name: text(campaign['name']),
          status: CampaignStatus.parse(campaign['status']),
          scheduledAt: isoOrNull(campaign['scheduled_at']),
          contentVersion: Number(campaign['content_version']),
          approval: ApprovalState.parse(campaign['approval']),
          email,
          versions: accounts.map((a) => {
            const v = versionFor(content, a.id, networks.get(String(a['network']))?.rules.firstComment ?? false);
            return { accountId: a.id, network: String(a['network']), networkLabel: networks.get(String(a['network']))?.label ?? String(a['network']), name: String(a['name']), text: v.text, media: v.media, firstComment: v.firstComment, link: v.link, options: v.options ?? {} };
          }),
        },
        waiting: open !== undefined,
      };
    },
  });

  const Decision = z.object({
    id: Id,
    campaignId: Id,
    status: z.enum(['waiting', 'approved', 'rejected', 'withdrawn']),
    decidedAt: Instant.nullable(),
    comment: z.string().nullable(),
    campaignStatus: CampaignStatus,
    scheduledAt: Instant.nullable(),
  });
  const decisionOut = (request: Row, campaign: Row): z.input<typeof Decision> => ({
    id: request.id,
    campaignId: campaign.id,
    status: request['status'] as z.input<typeof Decision>['status'],
    decidedAt: isoOrNull(request['decided_at']),
    comment: (request['comment'] as string | null) ?? null,
    campaignStatus: CampaignStatus.parse(campaign['status']),
    scheduledAt: isoOrNull(campaign['scheduled_at']),
  });

  const decide = recordTool({
    name: 'campaigns.approval.decide',
    title: 'Approve or reject a Campaign',
    description:
      "An approver's decision on a Campaign waiting for approval: approve (a draft or a post waiting at its time is then scheduled, at its time or now if that passed), or reject with a comment (it goes back to a draft with the comment, and whoever asked gets a Notification). Give contentVersion, the version you were shown: if the Campaign changed since, the decision is refused with what it says now. Only the Users it was sent to decide, or an outside reviewer with its review link (link); agents never give approval. A repeating post's series waits on one request: deciding it, from any of its posts, decides every post of the series waiting on it that sends what you were shown (the post you decide from); a post changed since is not decided and is asked again on its own, its approvers told of the change. On a revised social post waiting specifically for its previous outside reviewer, staff feedback leaves the request waiting for that client's decision. A decision cannot be undone; send it for approval again.",
    input: z.object({
      id: Id,
      decision: z.enum(['approve', 'reject']),
      comment: z.string().trim().max(2_000).optional(),
      contentVersion: z.number().int().positive().optional(),
      link: Token.optional().describe("An outside reviewer's review link token."),
    }),
    output: Decision,
    tables: ['campaigns', 'campaign_approvals', 'campaign_targets'],
    includes: POST_VALUE_READS,
    actionClass: 'irreversible',
    undo: { none: 'A decision stands; send the Campaign for approval again (campaigns.approval.request).' },
    permission: { module: MARKETING, action: 'view' },
    principals: ['user', 'visitor'],
    visitor: { token: (input) => (input.link === undefined ? null : { kind: LINK_TOKEN, value: input.link }) },
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, decision: 'approve' }, { id: EXAMPLE_ID, decision: 'reject', comment: 'too long' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const before = await lockedCampaignSeries(db, place, input.id);
      const visitor = context.tenant.principal.kind === 'visitor';
      let decidedBy: string;
      let decider: string;
      let reviewedLink: Row | null = null;
      if (visitor) {
        const link = input.link === undefined ? null : await linkByToken(db, place, input.link, true);
        if (!link || link['campaign_id'] !== before.id) throw notFound();
        const expired = expiredLink(link, now);
        if (expired) throw expired;
        reviewedLink = link;
        decidedBy = `review-link:${link.id}`;
        decider = String(link['email']);
      } else {
        const userId = context.tenant.principal.id;
        decidedBy = `user:${userId}`;
        decider = (await userInSubAccount(db, place, userId)).name;
      }
      const approve = input.decision === 'approve';
      const open = (await waitingRequest(db, place, before.id, true)) ?? (await seriesRequest(db, place, before, true));
      if (reviewedLink && !linkShowsVersion(reviewedLink, before, open)) throw invalid('link', 'This review link is for an earlier version. Ask for the current review link.');
      if (!open) {
        const last = await lastDecided(db, place, before.id);
        const holds = last !== undefined && last['status'] === (approve ? 'approved' : 'rejected') && before['approval'] === (approve ? 'approved' : 'rejected') && last['decided_by'] === decidedBy;
        if (last && holds) return kept(context, decisionOut(last, before));
        throw invalid('id', 'This Campaign is not waiting for approval.');
      }
      const requiredClient = typeof open['client_review_email'] === 'string' ? open['client_review_email'] : null;
      const requesterReview = requiredClient && open['requested_by_user'] === context.tenant.principal.id;
      if (!visitor && !requesterReview && !((open['approver_ids'] as string[] | null) ?? []).includes(context.tenant.principal.id)) {
        throw forbidden('Only the Users this Campaign was sent to for approval decide it.');
      }
      const version = Number(before['content_version']);
      if (input.contentVersion !== undefined && input.contentVersion !== version) {
        throw invalid('contentVersion', `This ${kindWords(before)} changed since the version you were shown (${input.contentVersion}; it is at version ${version} now). It now reads: "${campaignWords(before)}". Look at it again before deciding.`);
      }
      if (requiredClient && !visitor) {
        const review = { userId: context.tenant.principal.id, name: decider, recommendation: input.decision, contentVersion: version, comment: input.comment ?? '' };
        const saved = open['staff_review'] as (typeof review & { at: string }) | null;
        if (saved && saved.userId === review.userId && saved.contentVersion === version && saved.comment === review.comment && saved.recommendation === review.recommendation) return kept(context, decisionOut(open, before));
        const { row } = await changeRow(context, db, place, APPROVAL, open, { staff_review: { ...review, at: new Date(now).toISOString() } });
        return decisionOut(row, before);
      }
      const decided = await changeRow(context, db, place, APPROVAL, open, {
        status: approve ? 'approved' : 'rejected',
        decided_by: decidedBy,
        decider,
        decided_at: new Date(now).toISOString(),
        comment: input.comment ?? null,
        content_version: version,
      });
      const settle = async (campaign: Row): Promise<Row> => {
        const values: Record<string, unknown> = { approval: approve ? 'approved' : 'rejected', approval_comment: input.comment ?? null };
        if (approve) {
          values['approved_version'] = Number(campaign['content_version']);
          if (campaign['type'] === 'social') values['approved_request_id'] = open.id;
          if (['draft', 'waiting-approval', 'failed'].includes(String(campaign['status'])) && (await goesOut(context, db, place, networks, campaign))) {
            values['status'] = 'scheduled';
            if (keptSender(campaign['scheduled_by']) === null) values['scheduled_by'] = keptSender(open['requester']);
            const at = campaign['scheduled_at'] instanceof Date ? campaign['scheduled_at'].getTime() : null;
            if (at === null || at < now) values['scheduled_at'] = new Date(now).toISOString();
            if (campaign['type'] === 'social' && context.tenant.principal.kind !== 'visitor') {
              const kept = contentOf(campaign);
              const { valueNames } = await filledPost(context, kept, (campaign['account_ids'] as string[] | null) ?? []);
              if (Object.keys(valueNames).length > 0 && !sameStored(kept.valueNames ?? {}, valueNames)) values['content'] = { ...(campaign['content'] as object), valueNames };
            }
          }
        } else if (['scheduled', 'waiting-approval'].includes(String(campaign['status']))) {
          values['status'] = 'draft';
        }
        const { row: settled } = await changeRow(context, db, place, CAMPAIGN, campaign, values);
        if (settled['status'] === 'scheduled' && settled['type'] === 'social') await queuePost(db, place, settled, now);
        if (settled['status'] === 'draft') await holdTargets(db, place, settled.id);
        await watchApproval(db, settled, now);
        return settled;
      };
      const row = await settle(before);
      if (typeof before['series_id'] === 'string') {
        const unseen: Row[] = [];
        for (const follower of await seriesFollowers(db, place, before['series_id'], [before.id])) {
          if (!sendsSame(follower, before)) {
            unseen.push(follower);
            continue;
          }
          const settled = await settle(follower);
          context.activity.event({
            type: approve ? 'marketing.campaign.approved' : 'marketing.campaign.rejected',
            schemaVersion: 1,
            data: { campaignId: settled.id, requestId: open.id, decidedBy, comment: input.comment ?? null, attentionResolved: overdueAttention(settled.id) },
          });
        }
        const time = (r: Row) => (r['scheduled_at'] instanceof Date ? r['scheduled_at'].getTime() : Number.MAX_SAFE_INTEGER);
        const first = unseen.sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : 1))[0];
        if (first) await askAs(context, db, place, first, decided.row);
      }
      const requester = (open['requested_by_user'] as string | null) ?? null;
      context.activity.event({
        type: approve ? 'marketing.campaign.approved' : 'marketing.campaign.rejected',
        schemaVersion: 1,
        data: {
          campaignId: row.id,
          requestId: open.id,
          decidedBy,
          comment: input.comment ?? null,
          attentionResolved: overdueAttention(row.id),
          ...(requester === null
            ? {}
            : {
                notify: {
                  userIds: [requester],
                  kind: 'record.changed',
                  title: approve ? `${decider} approved your ${kindWords(row)}` : `${decider} did not approve your ${kindWords(row)}`,
                  body: input.comment ?? campaignWords(row),
                  recordId: row.id,
                },
              }),
        },
      });
      return decisionOut(decided.row, row);
    },
  });

  const overdue = recordTool({
    name: OVERDUE_TOOL,
    title: 'Say a Campaign waits for approval past its time',
    description: "For the platform's timers only: when a Campaign's time comes while it still waits for approval, nothing goes, and Needs attention lists it with a way to reschedule.",
    input: DueEvent,
    output: z.object({ campaignId: Id.nullable(), overdue: z.boolean() }),
    tables: ['campaigns'],
    actionClass: 'irreversible',
    undo: { none: 'It only says what happened; deciding or moving the Campaign clears it.' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'view' },
    copy: COPY,
    examples: [{ eventId: EXAMPLE_ID, type: 'marketing.campaign.approval-due', recordKind: null, recordId: null, data: { campaignId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { campaignId: null, overdue: false };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['campaignId'] === 'string' && Id.safeParse(input.data['campaignId']).success ? input.data['campaignId'] : null;
      if (id === null) return kept(context, none);
      const campaign = await one<Row>(db, 'SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      const at = campaign?.['scheduled_at'];
      if (!campaign || campaign['deleted_at'] !== null || campaign['status'] !== 'waiting-approval' || !(at instanceof Date) || at.getTime() > context.now() + 1_000) return kept(context, { campaignId: id, overdue: false });
      const what = kindWords(campaign);
      context.activity.event({
        type: 'marketing.campaign.approval-overdue',
        schemaVersion: 1,
        data: {
          campaignId: campaign.id,
          attention: {
            key: overdueAttention(campaign.id),
            kind: 'campaign-approval-overdue',
            title: `A ${what} missed its time waiting for approval`,
            detail: `It was due at ${at.toISOString()} and still waits for approval, so nothing went out. Ask the approvers again, or choose a new time.`,
            about: { kind: CAMPAIGN.kind, id: campaign.id },
            fix: { label: 'Choose a new time', tool: 'campaigns.reschedule', input: { id: campaign.id }, url: fixPage(context.tenant.subAccountId, `marketing/${String(campaign['type']) === 'email' ? 'emails' : 'posts'}/${campaign.id}`) },
            right: { module: MARKETING, action: 'edit' },
          },
        },
      });
      return { campaignId: campaign.id, overdue: true };
    },
  });

  return [request, linkCreate, linkRevoke, linkOpen, decide, overdue];
}

async function goesOut(context: ToolContext, db: ClientBase, place: Place, networks: Networks, campaign: Row): Promise<boolean> {
  if (campaign['type'] === 'email') return false;
  if (campaign['type'] === 'ad') return false;
  if (campaign['type'] !== 'social') return true;
  const accounts = await accountsHere(db, place, (campaign['account_ids'] as string[] | null) ?? []);
  if (accounts.length === 0) return false;
  if (context.tenant.principal.kind === 'visitor') return checkPost(contentOf(campaign), accounts, networks).length === 0;
  return (await filledProblems(context, contentOf(campaign), accounts, networks)).length === 0;
}
