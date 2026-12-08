// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { LinkCreate as ShortLinkCreate, LinkUpdate as ShortLinkUpdate, ShortLink } from './platform.ts';
import { Instant, Money } from './shared-stage3.ts';
import { Id, contract, listParam, z } from './shared.ts';

const Bool = z.boolean();
const Str = z.string();

export const ReviewSource = z.object({
  id: Id,
  site: Str,
  siteLabel: Str,
  kind: z.enum(['review-site', 'business-profile']),
  name: Str,
  reviewUrl: Str,
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: Str.nullable(),
  share: z.number().int(),
  ownCredentials: Bool,
  takesReports: Bool,
  connectedAt: Instant,
  syncedAt: Instant.nullable(),
});

export const SourceConnect = contract({
  name: 'review-sources.connect',
  input: z.object({ site: Str, code: Str.optional(), state: Str.optional(), pending: Str.optional(), refs: z.array(Str).optional(), ownCredentials: Bool.optional() }),
  output: z.object({
    source: ReviewSource.nullable(),
    sources: z.array(ReviewSource),
    signInUrl: Str.nullable(),
    imported: z.number().int().nonnegative(),
    choices: z.array(z.object({ ref: Str, name: Str })),
    leftOut: z.array(z.object({ name: Str, why: Str })),
    notConnected: z.array(Str),
    pending: Str.nullable(),
  }),
  errors: {
    invalid_input:
      "an unknown site (site); the site refused the sign-in or granted no access to reviews (code, or pending for a choice), naming the right; a state that is missing, ended or not from this sign-in, for a site whose link differs each time (state); a pending with no refs, none or more than 25 (refs); a pending for a site that offers no choice, or a choice the site answered with no location (pending)", approval_required: 'an internal agent connecting with a code (it stores a key)',
  },
});

export const SourceDisconnect = contract({
  name: 'review-sources.disconnect',
  input: z.object({ id: Id }),
  output: ReviewSource,
  errors: { not_found: "another Sub-account's source, as a missing one" },
});

export const SourceList = contract({
  name: 'review-sources.list',
  input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
  output: z.object({ sources: z.array(ReviewSource) }),
  errors: {},
});

export const SourceGet = contract({ name: 'review-sources.get', input: z.object({ id: Id }), output: ReviewSource, errors: {} });

export const ReportStatus = z.enum(['none', 'reported', 'to-report-outside', 'reported-outside', 'removed', 'kept']);

export const Review = z.object({
  id: Id,
  sourceId: Id.nullable(),
  site: Str,
  siteLabel: Str,
  rating: z.number().int().min(1).max(5),
  body: Str,
  author: Str,
  leftAt: Instant,
  addedByHand: Bool,
  edited: Bool,
  editedAt: Instant.nullable(),
  removed: Bool,
  removedAt: Instant.nullable(),
  contactId: Id.nullable(),
  requestId: Id.nullable(),
  replied: Bool,
  reply: z.object({ body: Str, at: Instant, by: Str.nullable() }).nullable(),
  replyDraft: Str.nullable(),
  report: z.object({ status: ReportStatus, reason: Str.nullable(), at: Instant.nullable() }),
});

export const ReviewList = contract({
  name: 'reviews.list',
  input: z.object({
    site: Str.optional(),
    sourceId: Id.optional(),
    minRating: z.number().int().optional(),
    maxRating: z.number().int().optional(),
    replied: Bool.optional(),
    reported: Bool.optional(),
    contactId: Id.optional(),
    query: Str.optional(),
    includeRemoved: Bool.optional(),
    cursor: Str.optional(),
    limit: z.number().int().optional(),
  }),
  output: z.object({ reviews: z.array(Review), count: z.number().int().nonnegative(), cursor: Str.nullable(), closedSites: z.array(Str) }),
  errors: { invalid_input: 'a site that is not connected here (site), naming it', closed_to_surface: "a Connected assistant asking for a closed site's reviews, saying the provider closes them" },
});

export const ReviewGet = contract({ name: 'reviews.get', input: z.object({ id: Id }), output: Review, errors: { closed_to_surface: "a Connected assistant reading a closed site's review" } });

export const ReviewCreate = contract({
  name: 'reviews.create',
  input: z.object({ rating: z.number().int(), body: Str.optional(), author: Str.optional(), leftAt: Instant.optional(), contactId: Id.optional() }),
  output: Review,
  errors: { invalid_input: 'a rating outside 1 to 5 (rating: "Ratings run from 1 to 5."), a date in the future (leftAt)' },
});

export const ReviewUpdate = contract({
  name: 'reviews.update',
  input: z.object({ id: Id, rating: z.number().int().optional(), body: Str.optional(), author: Str.optional(), leftAt: Instant.optional() }),
  output: Review,
  errors: { invalid_input: "a site's review (only hand-added ones change here)" },
});

export const ReviewDelete = contract({ name: 'reviews.delete', input: z.object({ id: Id }), output: z.object({ id: Id, deleted: Bool }), errors: {} });

export const ReviewLinkContact = contract({ name: 'reviews.link-contact', input: z.object({ id: Id, contactId: Id.nullable() }), output: Review, errors: {} });

export const ReviewReply = contract({
  name: 'reviews.reply',
  input: z.object({ id: Id, body: Str }),
  output: Review,
  errors: { invalid_input: 'a review its author or the site removed (id), saying it no longer exists', closed_to_surface: 'a Connected assistant replying on a closed site' },
});

export const ReplyUpdate = contract({ name: 'reviews.reply.update', input: z.object({ id: Id, body: Str }), output: Review, errors: {} });
export const ReplyDelete = contract({ name: 'reviews.reply.delete', input: z.object({ id: Id }), output: Review, errors: {} });
export const ReplyDraft = contract({ name: 'reviews.reply.draft', input: z.object({ id: Id, body: Str.nullable() }), output: Review, errors: {} });

export const ReviewReport = contract({
  name: 'reviews.report',
  input: z.object({ id: Id, reason: Str }),
  output: z.object({ review: Review, reportUrl: Str.nullable(), reasons: z.array(Str) }),
  errors: { invalid_input: 'a review already reported (id), giving the date; a reason the site does not take (reason)', closed_to_surface: 'a Connected assistant reporting on a closed site' },
});

export const ReportUpdate = contract({
  name: 'reviews.report.update',
  input: z.object({ id: Id, status: z.enum(['reported-outside', 'removed', 'kept']), reason: Str.optional() }),
  output: Review,
  errors: {},
});

export const RequestChannel = z.enum(['sms', 'email', 'whatsapp']);

export const ReviewRequest = z.object({
  id: Id,
  contactId: Id,
  sourceId: Id.nullable(),
  channel: RequestChannel,
  status: z.enum(['sent', 'blocked']),
  statusDetail: Str.nullable(),
  messageId: Id.nullable(),
  link: Str,
  sentAt: Instant,
  openedAt: Instant.nullable(),
  clickedAt: Instant.nullable(),
  clickedSourceId: Id.nullable(),
  reviewId: Id.nullable(),
});

export const RequestSend = contract({
  name: 'review-requests.send',
  input: z.object({ contactId: Id, channel: RequestChannel.optional(), override: Bool.optional(), message: Str.optional(), purpose: Str.optional() }),
  output: z.object({ status: z.enum(['sent', 'blocked', 'skipped']), statusDetail: Str.nullable(), request: ReviewRequest.nullable() }),
  errors: { not_found: "another Sub-account's Contact, as a missing one", approval_required: 'an agent sending under the Send limit to someone who is not a User' },
});

export const RequestList = contract({
  name: 'review-requests.list',
  input: z.object({ contactId: Id.optional(), status: z.enum(['sent', 'blocked']).optional(), limit: z.number().int().optional() }),
  output: z.object({ requests: z.array(ReviewRequest) }),
  errors: {},
});

export const ReviewSettings = z.object({
  channel: RequestChannel,
  message: Str.nullable(),
  subject: Str.nullable(),
  cooldownDays: z.number().int(),
  shares: z.record(Str, z.number().int()),
  notifyUserIds: z.array(Id),
});

export const SettingsUpdate = contract({
  name: 'review-requests.settings.update',
  input: z.object({
    channel: RequestChannel.optional(),
    message: Str.nullable().optional(),
    subject: Str.nullable().optional(),
    cooldownDays: z.number().int().optional(),
    shares: z.record(Id, z.number().int()).optional(),
    notifyUserIds: z.array(Id).optional(),
  }),
  output: ReviewSettings,
  errors: { invalid_input: 'a share for a source not here (shares.<id>), a User not here (notifyUserIds.<n>)' },
});

export const SettingsGet = contract({ name: 'review-requests.settings.get', input: z.object({}), output: ReviewSettings, errors: {} });

export const PublicSite = z.object({ sourceId: Id, site: Str, label: Str, name: Str, url: Str, favoured: Bool });
export const ReviewPage = z.object({
  id: Id,
  slug: Str,
  status: z.enum(['draft', 'published']),
  title: Str,
  intro: Str,
  askRating: Bool,
  feedback: Bool,
  url: Str,
  sites: z.array(PublicSite),
});

export const PageBusiness = z.object({ name: Str, logoUrl: Str.nullable(), website: Str.nullable() });

export const PageGet = contract({
  name: 'review-pages.get',
  input: z.object({ page: Str.optional(), request: Str.optional() }),
  output: ReviewPage.extend({ business: PageBusiness }),
  errors: { not_found: 'a visitor without the page, a draft (unpublished) page to a visitor, or a page of another Sub-account' },
});

export const PageUpdate = contract({
  name: 'review-pages.update',
  input: z.object({ title: Str.optional(), intro: Str.optional(), askRating: Bool.optional(), feedback: Bool.optional() }),
  output: ReviewPage,
  errors: {},
});

export const PagePublish = contract({
  name: 'review-pages.publish',
  input: z.object({}),
  output: ReviewPage,
  errors: {},
});

export const PageUnpublish = contract({
  name: 'review-pages.unpublish',
  input: z.object({}),
  output: ReviewPage,
  errors: { forbidden: 'no edit in Reputation' },
});

export const PageClick = contract({
  name: 'review-pages.click',
  input: z.object({ page: Str, request: Str.optional(), sourceId: Id }),
  output: z.object({ url: Str, recorded: Bool }),
  errors: { not_found: 'another page, or a source not connected here' },
});

export const SocialAccount = z.object({
  id: Id,
  network: Str,
  networkLabel: Str,
  kind: z.enum(['page', 'profile', 'business-profile', 'short-video']),
  name: Str,
  status: z.enum(['connected', 'needs-reconnect', 'disconnected']),
  statusReason: Str.nullable(),
  ownCredentials: Bool,
  connectedAt: Instant,
});

export const AccountConnect = contract({
  name: 'social-accounts.connect',
  input: z.object({ network: Str, code: Str.optional(), state: Str.optional(), ownCredentials: Bool.optional() }),
  output: z.object({ accounts: z.array(SocialAccount), account: SocialAccount.nullable(), signInUrl: Str.nullable() }),
  errors: { invalid_input: 'an unknown network, or a sign-in that did not grant posting (code), naming the right; a state missing, expired or made for another Sub-account or network (state)', approval_required: 'an internal agent connecting with a code' },
});

export const AccountDisconnect = contract({ name: 'social-accounts.disconnect', input: z.object({ id: Id }), output: SocialAccount, errors: {} });

export const AccountGroup = z.object({ id: Id, name: Str, accountIds: z.array(Id) });

export const AccountList = contract({
  name: 'social-accounts.list',
  input: z.object({ status: z.enum(['connected', 'needs-reconnect', 'disconnected']).optional() }),
  output: z.object({ accounts: z.array(SocialAccount), groups: z.array(AccountGroup) }),
  errors: {},
});

export const AccountGet = contract({ name: 'social-accounts.get', input: z.object({ id: Id }), output: SocialAccount, errors: {} });

export const GroupUpdate = contract({
  name: 'social-accounts.groups.update',
  input: z.object({ id: Id.optional(), name: Str.optional(), accountIds: z.array(Id).optional(), deleted: Bool.optional() }),
  output: AccountGroup.extend({ deleted: Bool }),
  errors: { not_found: "an account of another Sub-account, as a missing one" },
});

export const Invite = z.object({
  id: Id,
  email: Str,
  status: z.enum(['active', 'revoked']),
  expired: Bool,
  expiresAt: Instant,
  requestedBy: Str,
  requesterName: Str,
  emailStatus: Str.nullable(),
  emailDetail: Str.nullable(),
  accountIds: z.array(Id),
  createdAt: Instant,
});

export const InviteCreate = contract({
  name: 'social-accounts.invites.create',
  input: z.object({ email: Str, message: Str.optional() }),
  output: z.object({ invite: Invite, url: Str }),
  errors: { approval_required: "an agent's invite to an address outside the Sub-account under the Send limit" },
});

export const InviteRevoke = contract({ name: 'social-accounts.invites.revoke', input: z.object({ id: Id }), output: Invite, errors: {} });
export const InviteList = contract({ name: 'social-accounts.invites.list', input: z.object({}), output: z.object({ invites: z.array(Invite) }), errors: {} });

export const InviteOpen = contract({
  name: 'social-accounts.invites.open',
  input: z.object({ invite: Str }),
  output: z.object({
    requesterName: Str,
    email: Str,
    expiresAt: Instant,
    networks: z.array(z.object({ name: Str, label: Str, kind: Str, signInUrl: Str })),
    accounts: z.array(SocialAccount),
  }),
  errors: { forbidden: 'an expired invite, saying it expired', not_found: 'a revoked or unknown invite' },
});

export const InviteConnect = contract({
  name: 'social-accounts.invites.connect',
  input: z.object({ invite: Str, network: Str, code: Str.optional() }),
  output: z.object({ accounts: z.array(SocialAccount), signInUrl: Str.nullable() }),
  errors: { forbidden: 'an expired invite', not_found: 'a revoked or unknown invite' },
});

export const MediaIn = z.object({ fileId: Id.optional(), url: Str.optional(), kind: z.enum(['image', 'video']).optional(), seconds: z.number().optional(), bytes: z.number().int().optional() });
export const StoredMedia = z.object({ fileId: Id.nullable(), url: Str, kind: z.enum(['image', 'video']), seconds: z.number().nullable(), bytes: z.number().nullable(), name: Str });
export const NetworkOptions = z.record(Str, z.union([Str, z.number(), Bool, z.null()]));
export const VersionIn = z.object({ text: Str.optional(), media: z.array(MediaIn).optional(), firstComment: Str.nullable().optional(), options: NetworkOptions.optional() });

export const CampaignStatus = z.enum(['draft', 'waiting-approval', 'scheduled', 'publishing', 'published', 'partly-published', 'failed', 'sending', 'sent', 'paused', 'cancelled', 'removed']);
export const ApprovalState = z.enum(['none', 'requested', 'approved', 'rejected']);

export const Target = z.object({
  accountId: Id,
  status: z.enum(['pending', 'queued', 'waiting-reconnect', 'published', 'failed', 'unknown', 'removed', 'cancelled']),
  reason: Str.nullable(),
  url: Str.nullable(),
  publishedAt: Instant.nullable(),
});

export const SocialPost = z.object({
  id: Id,
  type: z.literal('social'),
  status: CampaignStatus,
  scheduledAt: Instant.nullable(),
  accountIds: z.array(Id),
  text: Str,
  media: z.array(StoredMedia),
  link: Str.nullable(),
  firstComment: Str.nullable(),
  versions: z.record(Str, z.object({ text: Str.optional(), media: z.array(StoredMedia).optional(), firstComment: Str.nullable().optional(), options: NetworkOptions.optional() })),
  notes: Str,
  tags: z.array(Str),
  approval: ApprovalState,
  approvalComment: Str.nullable(),
  contentVersion: z.number().int(),
  outside: Bool,
  seriesId: Id.nullable(),
  targets: z.array(Target),
  figures: z.record(Str, z.number()),
  publishedAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});

const PostFields = {
  accountIds: z.array(Id).optional(),
  groupId: Id.optional(),
  text: Str.optional(),
  media: z.array(MediaIn).optional(),
  link: Str.nullable().optional(),
  firstComment: Str.nullable().optional(),
  versions: z.record(Id, VersionIn).optional(),
  notes: Str.optional(),
  tags: z.array(Str).optional(),
  scheduledAt: Instant.nullable().optional(),
};

export const PostCreate = contract({
  name: 'social.posts.create',
  input: z.object(PostFields),
  output: SocialPost,
  errors: { not_found: "an account or group of another Sub-account, as a missing one" },
});

export const PostUpdate = contract({
  name: 'social.posts.update',
  input: z.object({ id: Id, ...PostFields }),
  output: SocialPost,
  errors: { invalid_input: 'a post made outside the app (read-only but for notes and tags), or one that went out' },
});

export const Problem = z.object({ accountId: Id.nullable(), path: Str, message: Str });
export const PostValidate = contract({ name: 'social.posts.validate', input: z.object({ id: Id }), output: z.object({ ok: Bool, problems: z.array(Problem) }), errors: {} });

export const PostSchedule = contract({
  name: 'social.posts.schedule',
  input: z.object({ id: Id, at: Instant, repeat: z.object({ every: z.enum(['day', 'week', 'month']), count: z.number().int() }).optional() }),
  output: z.object({ post: SocialPost, repeats: z.array(Id), note: Str.nullable() }),
  errors: { invalid_input: "a version breaking its network's rules, naming each problem; a time that passed", approval_required: "an internal agent's schedule", closed_to_surface: 'a Connected assistant on a closed network' },
});

export const PostPublish = contract({
  name: 'social.posts.publish',
  input: z.object({ id: Id, accountIds: z.array(Id).optional() }),
  output: z.object({ post: SocialPost, note: Str.nullable() }),
  errors: { approval_required: "an internal agent's publish", closed_to_surface: 'a Connected assistant on a closed network' },
});

export const PostDelete = contract({ name: 'social.posts.delete', input: z.object({ id: Id }), output: SocialPost, errors: {} });
export const PostGet = contract({ name: 'social.posts.get', input: z.object({ id: Id }), output: SocialPost, errors: {} });

export const PostList = contract({
  name: 'social.posts.list',
  input: z.object({ from: Instant.optional(), to: Instant.optional(), accountId: Id.optional(), status: Str.optional(), outside: Bool.optional(), limit: z.number().int().optional() }),
  output: z.object({ posts: z.array(SocialPost) }),
  errors: {},
});

export const PostSync = contract({
  name: 'social.posts.sync',
  input: z.object({ accountId: Id.optional() }),
  output: z.object({ captured: z.number().int(), updated: z.number().int(), removed: z.number().int() }),
  errors: {},
});

export const CampaignType = z.enum(['social', 'email', 'ad', 'profile-post']);
export const CalendarItem = z.object({
  id: Id,
  type: CampaignType,
  name: Str,
  status: CampaignStatus,
  at: Instant,
  scheduledAt: Instant.nullable(),
  endsAt: Instant.nullable(),
  accountIds: z.array(Id),
  tags: z.array(Str),
  approval: ApprovalState,
  outside: Bool,
  summary: Str,
});

export const CampaignList = contract({
  name: 'campaigns.list',
  input: z.object({
    from: Instant,
    to: Instant,
    types: listParam(CampaignType).optional(),
    statuses: listParam(z.enum(['draft', 'waiting-approval', 'scheduled', 'sent', 'failed', 'cancelled', 'removed'])).optional(),
    accountId: Id.optional(),
    tag: Str.optional(),
    limit: z.number().int().optional(),
  }),
  output: z.object({ timeZone: Str, campaigns: z.array(CalendarItem) }),
  errors: { invalid_input: 'a period that ends before it starts (to)' },
});

export const CampaignGet = contract({ name: 'campaigns.get', input: z.object({ id: Id }), output: CalendarItem, errors: {} });

export const CampaignReschedule = contract({
  name: 'campaigns.reschedule',
  input: z.object({ id: Id, scheduledAt: Instant }),
  output: CalendarItem,
  errors: { invalid_input: 'a Campaign that went out (id: "cannot be moved"), a time that passed (scheduledAt)' },
});

export const ReviewLink = z.object({ id: Id, email: Str, status: z.enum(['active', 'revoked']), expiresAt: Instant, expired: Bool });

export const CampaignApproval = z.object({
  id: Id,
  requestId: Id,
  campaignId: Id,
  status: z.enum(['waiting', 'approved', 'rejected', 'withdrawn']),
  contentVersion: z.number().int(),
  approverIds: z.array(Id),
  message: Str,
  requestedBy: Str,
  requestedAt: Instant,
  decidedBy: Str.nullable(),
  decider: Str.nullable(),
  decidedAt: Instant.nullable(),
  comment: Str.nullable(),
  reviewLinks: z.array(ReviewLink),
  campaign: CalendarItem,
});

export const ApprovalRequest = contract({
  name: 'campaigns.approval.request',
  input: z.object({ id: Id, approverIds: z.array(Id), message: Str.optional() }),
  output: CampaignApproval,
  errors: { invalid_input: 'an approver who does not work here (unknown, never named) or who cannot view Marketing (named), at approverIds.<n>' },
});

export const Decision = z.object({
  id: Id,
  campaignId: Id,
  status: z.enum(['waiting', 'approved', 'rejected', 'withdrawn']),
  decidedAt: Instant.nullable(),
  comment: Str.nullable(),
  campaignStatus: CampaignStatus,
  scheduledAt: Instant.nullable(),
});

export const ApprovalDecide = contract({
  name: 'campaigns.approval.decide',
  input: z.object({ id: Id, decision: z.enum(['approve', 'reject']), comment: Str.optional(), contentVersion: z.number().int().optional(), link: Str.optional() }),
  output: Decision,
  errors: {
    invalid_input: 'a version other than the Campaign\'s (contentVersion), with what it says now; a Campaign not waiting',
    forbidden: 'a User the request does not name; an expired review link, saying so',
  },
});

export const LinkCreate = contract({
  name: 'campaigns.review-links.create',
  input: z.object({ id: Id, email: Str }),
  output: z.object({ id: Id, campaignId: Id, email: Str, url: Str, expiresAt: Instant }),
  errors: {},
});

export const AccountVersion = z.object({ accountId: Id, network: Str, networkLabel: Str, name: Str, text: Str, media: z.array(StoredMedia), firstComment: Str.nullable(), link: Str.nullable() });

export const LinkOpen = contract({
  name: 'campaigns.review-links.open',
  input: z.object({ link: Str }),
  output: z.object({
    email: Str,
    expiresAt: Instant,
    campaign: z.object({ id: Id, type: Str, name: Str, status: CampaignStatus, scheduledAt: Instant.nullable(), contentVersion: z.number().int(), approval: ApprovalState, versions: z.array(AccountVersion) }),
    waiting: Bool,
  }),
  errors: { forbidden: 'an expired link, saying it expired', not_found: 'an unknown or revoked link' },
});

export const TemplateMedia = z.object({ fileId: Id.nullable().optional(), url: Str.optional(), kind: z.enum(['image', 'video']).optional(), seconds: z.number().nullable().optional(), bytes: z.number().int().nullable().optional(), name: Str.optional() });
export const TemplateDefinition = z.object({
  text: Str.optional(),
  media: z.array(TemplateMedia).optional(),
  link: Str.nullable().optional(),
  firstComment: Str.nullable().optional(),
  notes: Str.optional(),
  networks: z.record(Str, z.object({ text: Str.optional(), media: z.array(TemplateMedia).optional(), firstComment: Str.nullable().optional() })).optional(),
});

export const CampaignTemplate = z.object({
  id: Id,
  name: Str,
  type: CampaignType,
  definition: z.object({
    text: Str,
    media: z.array(StoredMedia),
    link: Str.nullable(),
    firstComment: Str.nullable(),
    notes: Str,
    networks: z.record(Str, z.object({ text: Str.optional(), media: z.array(StoredMedia).optional(), firstComment: Str.nullable().optional() })),
  }),
  createdAt: Instant,
  updatedAt: Instant,
});

export const TemplateCreate = contract({
  name: 'campaign-templates.create',
  input: z.object({ name: Str, campaignId: Id.optional(), definition: TemplateDefinition.optional() }),
  output: CampaignTemplate,
  errors: { invalid_input: 'a name a live template has (name)' },
});

export const TemplateUpdate = contract({ name: 'campaign-templates.update', input: z.object({ id: Id, name: Str.optional(), definition: TemplateDefinition.optional() }), output: CampaignTemplate, errors: {} });
export const TemplateDelete = contract({ name: 'campaign-templates.delete', input: z.object({ id: Id }), output: CampaignTemplate, errors: {} });
export const TemplateGet = contract({ name: 'campaign-templates.get', input: z.object({ id: Id }), output: CampaignTemplate, errors: {} });
export const TemplateList = contract({ name: 'campaign-templates.list', input: z.object({ query: Str.optional() }), output: z.object({ templates: z.array(CampaignTemplate) }), errors: {} });

export const TemplateUse = contract({
  name: 'campaign-templates.use',
  input: z.object({ id: Id, accountIds: z.array(Id).optional(), groupId: Id.optional(), scheduledAt: Instant.nullable().optional() }),
  output: SocialPost,
  errors: { invalid_input: 'a template whose library file was deleted since (id), naming the file' },
});

export const WidgetLayout = z.enum(['list', 'grid', 'carousel', 'badge']);
export const ReviewWidget = z.object({
  id: Id,
  name: Str,
  sourceIds: z.array(Id),
  minRating: z.number().int(),
  maxReviews: z.number().int(),
  layout: WidgetLayout,
  status: z.enum(['draft', 'published']),
  embedCode: Str,
  url: Str,
  createdAt: Instant,
  updatedAt: Instant,
});

const WidgetFields = { sourceIds: z.array(Id).optional(), minRating: z.number().int().optional(), maxReviews: z.number().int().optional(), layout: WidgetLayout.optional() };

export const WidgetCreate = contract({
  name: 'review-widgets.create',
  input: z.object({ name: Str, ...WidgetFields }),
  output: ReviewWidget,
  errors: { not_found: "a site of another Sub-account, as a missing one" },
});

export const WidgetUpdate = contract({
  name: 'review-widgets.update',
  input: z.object({ id: Id, name: Str.optional(), ...WidgetFields, status: z.enum(['draft', 'published']).optional() }),
  output: ReviewWidget,
  errors: { invalid_input: 'publishing with no site (status), saying the widget needs at least one site' },
});

export const WidgetDelete = contract({ name: 'review-widgets.delete', input: z.object({ id: Id }), output: ReviewWidget, errors: {} });
export const WidgetGet = contract({ name: 'review-widgets.get', input: z.object({ id: Id }), output: ReviewWidget, errors: {} });
export const WidgetList = contract({ name: 'review-widgets.list', input: z.object({}), output: z.object({ widgets: z.array(ReviewWidget) }), errors: {} });

export const WidgetShow = contract({
  name: 'review-widgets.show',
  input: z.object({ widget: Str }),
  output: z.object({
    name: Str,
    layout: WidgetLayout,
    averageRating: z.number().nullable(),
    reviewCount: z.number().int(),
    reviews: z.array(z.object({ id: Id, rating: z.number().int(), body: Str, author: Str, site: Str, siteLabel: Str, leftAt: Instant })),
    videos: z.array(z.object({ id: Id, title: Str, author: Str, durationSeconds: z.number(), receivedAt: Instant, url: Str })),
  }),
  errors: { not_found: 'a draft or deleted widget, to a visitor' },
});

export const ImportRow = z.object({ row: z.number().int(), status: z.enum(['scheduled', 'ready', 'drafted', 'rejected']), postId: Id.nullable(), at: Instant.nullable(), reason: Str.nullable() });

export const PostImport = contract({
  name: 'social.posts.import',
  input: z.object({
    csv: Str,
    columns: z.object({ text: Str.optional(), at: Str.optional(), media: Str.optional(), accounts: Str.optional(), link: Str.optional(), firstComment: Str.optional() }).optional(),
    accountIds: z.array(Id).optional(),
    preview: Bool.optional(),
  }),
  output: z.object({ preview: Bool, scheduled: z.number().int(), drafted: z.number().int(), rejected: z.number().int(), rows: z.array(ImportRow), rejectedCsv: Str.nullable() }),
  errors: { invalid_input: 'not a CSV file (csv)', approval_required: "an internal agent's import, naming the posts" },
});

export const QueueSlot = z.object({ weekday: z.number().int().min(0).max(6), time: Str });
export const QueuePostIn = z.object({ text: Str.optional(), media: z.array(MediaIn).optional(), link: Str.nullable().optional(), firstComment: Str.nullable().optional() });
export const SocialQueue = z.object({
  id: Id,
  name: Str,
  accountIds: z.array(Id),
  slots: z.array(QueueSlot),
  timeZone: Str,
  posts: z.array(z.object({ text: Str, media: z.array(StoredMedia), link: Str.nullable(), firstComment: Str.nullable() })),
  recycle: Bool,
  nextIndex: z.number().int(),
  active: Bool,
  nextAt: Instant.nullable(),
});

export const QueueCreate = contract({
  name: 'social.queues.create',
  input: z.object({ name: Str, accountIds: z.array(Id), slots: z.array(QueueSlot), posts: z.array(QueuePostIn), recycle: Bool.optional() }),
  output: SocialQueue,
  errors: { invalid_input: "a post outside its accounts' networks' rules (posts.<n>)" },
});
export const QueueUpdate = contract({
  name: 'social.queues.update',
  input: z.object({ id: Id, name: Str.optional(), accountIds: z.array(Id).optional(), slots: z.array(QueueSlot).optional(), posts: z.array(QueuePostIn).optional(), recycle: Bool.optional(), active: Bool.optional() }),
  output: SocialQueue,
  errors: {},
});
export const QueueDelete = contract({ name: 'social.queues.delete', input: z.object({ id: Id }), output: SocialQueue, errors: {} });
export const QueueGet = contract({ name: 'social.queues.get', input: z.object({ id: Id }), output: SocialQueue, errors: {} });
export const QueueList = contract({ name: 'social.queues.list', input: z.object({}), output: z.object({ queues: z.array(SocialQueue) }), errors: {} });

export const SocialFeed = z.object({
  id: Id,
  url: Str,
  title: Str,
  accountIds: z.array(Id),
  mode: z.enum(['draft', 'schedule']),
  format: Str,
  slots: z.array(QueueSlot),
  timeZone: Str,
  active: Bool,
  checkedAt: Instant.nullable(),
  failingSince: Instant.nullable(),
  lastError: Str.nullable(),
});

export const FeedCreate = contract({
  name: 'social.feeds.create',
  input: z.object({ url: Str, accountIds: z.array(Id), mode: z.enum(['draft', 'schedule']).optional(), format: Str.optional(), slots: z.array(QueueSlot).optional() }),
  output: SocialFeed,
  errors: { invalid_input: 'an address that answers no feed, or one that reaches a private or internal address (url)' },
});
export const FeedUpdate = contract({
  name: 'social.feeds.update',
  input: z.object({ id: Id, accountIds: z.array(Id).optional(), mode: z.enum(['draft', 'schedule']).optional(), format: Str.optional(), slots: z.array(QueueSlot).optional(), active: Bool.optional() }),
  output: SocialFeed,
  errors: {},
});
export const FeedDelete = contract({ name: 'social.feeds.delete', input: z.object({ id: Id }), output: SocialFeed, errors: {} });
export const FeedGet = contract({ name: 'social.feeds.get', input: z.object({ id: Id }), output: SocialFeed, errors: {} });
export const FeedList = contract({ name: 'social.feeds.list', input: z.object({}), output: z.object({ feeds: z.array(SocialFeed) }), errors: {} });

export const Figures = z.record(Str, z.number().nullable());

export const InsightsGet = contract({
  name: 'social.insights.get',
  input: z.object({ accountId: Id, from: Instant, to: Instant }),
  output: z.object({
    accountId: Id,
    network: Str,
    timeZone: Str,
    available: z.array(Str),
    posts: z.array(z.object({ postId: Id, publishedAt: Instant, url: Str.nullable(), text: Str, figures: Figures })),
    totals: Figures,
    days: z.array(z.object({ date: Str, figures: Figures })),
  }),
  errors: { invalid_input: 'a period that ends before it starts (to)' },
});

export const BestTime = contract({
  name: 'social.insights.best-time',
  input: z.object({ accountId: Id, days: z.number().int().optional() }),
  output: z.object({ timeZone: Str, best: z.object({ weekday: z.number().int(), weekdayName: Str, hour: z.number().int(), label: Str, averageEngagement: z.number() }).loose().nullable() }).loose(),
  errors: {},
});

export const Competitor = z.object({ id: Id, network: Str, handle: Str, name: Str, figures: Figures.nullable(), note: Str.nullable(), addedAt: Instant });
export const CompetitorsUpdate = contract({
  name: 'social.insights.competitors.update',
  input: z.object({ network: Str, handles: z.array(Str) }),
  output: z.object({ competitors: z.array(Competitor) }),
  errors: { invalid_input: "a network whose terms forbid reading other accounts (network), naming the rule" },
});
export const CompetitorsList = contract({ name: 'social.insights.competitors.list', input: z.object({ network: Str.optional() }), output: z.object({ competitors: z.array(Competitor) }), errors: {} });

const AudiencePart = z.object({ smartLists: z.array(z.object({ id: Id, name: Str })), tags: z.array(Str), contactIds: z.array(Id) });
export const EmailCampaign = z.object({
  id: Id,
  type: z.literal('email'),
  name: Str,
  status: CampaignStatus,
  scheduledAt: Instant.nullable(),
  templateId: Id,
  templateName: Str,
  subject: Str,
  previewText: Str,
  from: Str.nullable(),
  fromName: Str.nullable(),
  audience: AudiencePart.extend({ exclude: AudiencePart }),
  purpose: Str,
  abTest: z
    .object({
      variant: z.object({ subject: Str.nullable(), previewText: Str.nullable(), templateId: Id.nullable(), templateName: Str.nullable() }),
      testPercent: z.number().int(),
      waitHours: z.number().int(),
      judgeBy: z.enum(['opens', 'clicks']),
      status: z.enum(['draft', 'testing', 'decided', 'cancelled', 'failed']),
      winner: z.enum(['a', 'b']).nullable(),
      decideAt: Instant.nullable(),
      decidedAt: Instant.nullable(),
    })
    .nullable(),
  tags: z.array(Str),
  notes: Str,
  approval: ApprovalState,
  approvalComment: Str.nullable(),
  contentVersion: z.number().int(),
  createdAt: Instant,
  updatedAt: Instant,
});

const AudienceIn = z.object({
  smartListIds: z.array(Id).optional(),
  tags: z.array(Str).optional(),
  contactIds: z.array(Id).optional(),
  exclude: z.object({ smartListIds: z.array(Id).optional(), tags: z.array(Str).optional(), contactIds: z.array(Id).optional() }).optional(),
});
const EmailFields = {
  name: Str.optional(),
  subject: Str.optional(),
  previewText: Str.optional(),
  from: Str.nullable().optional(),
  fromName: Str.nullable().optional(),
  audience: AudienceIn.optional(),
  purpose: Str.optional(),
  tags: z.array(Str).optional(),
  notes: Str.optional(),
  scheduledAt: Instant.nullable().optional(),
};

export const EmailCampaignCreate = contract({
  name: 'email-campaigns.create',
  input: z.object({ templateId: Id, ...EmailFields }),
  output: EmailCampaign,
  errors: { invalid_input: 'a sender on a domain not verified (from), naming the domain; a merge field the Role hides, naming it', not_found: "another Sub-account's smart list, template or Contact, as a missing one" },
});
export const EmailCampaignUpdate = contract({ name: 'email-campaigns.update', input: z.object({ id: Id, templateId: Id.optional(), ...EmailFields }), output: EmailCampaign, errors: {} });
export const EmailCampaignGet = contract({ name: 'email-campaigns.get', input: z.object({ id: Id }), output: EmailCampaign, errors: {} });
export const EmailCampaignPreview = contract({
  name: 'email-campaigns.preview',
  input: z.object({ id: Id, contactId: Id.optional(), device: z.enum(['desktop', 'mobile']).optional(), mode: z.enum(['light', 'dark']).optional() }),
  output: z.object({ subject: Str, previewText: Str, html: Str, text: Str, recipients: z.number().int(), spam: z.object({ score: z.number(), warnings: z.array(z.object({ message: Str }).loose()) }).nullable() }),
  errors: { invalid_input: 'an audience naming a smart list deleted since, naming it' },
});

export const EmailSending = z.object({
  jobId: Id,
  status: z.enum(['scheduled', 'queued', 'running', 'waiting', 'finished', 'cancelled']),
  total: z.number().int(),
  done: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  notStarted: z.number().int(),
  waitingFor: z.object({ kind: Str, detail: Str }).nullable(),
});
export const EmailCampaignSent = EmailCampaign.extend({ sends: z.array(EmailSending) });
const EmailBatch = z.object({ size: z.number().int().positive(), everyMinutes: z.number().int().positive() });

export const EmailCampaignSchedule = contract({
  name: 'email-campaigns.schedule',
  input: z.object({ id: Id, at: Instant.optional(), batch: EmailBatch.optional() }),
  output: EmailCampaignSent,
  errors: {
    forbidden: 'no send in Marketing; an App whose install lacks the bulk send scope, naming it',
    invalid_input: 'a time passed (at); a Campaign waiting for approval, or not a draft (id); marketing email while the Sending business has no postal address, saying so',
    approval_required: "an internal agent's send, naming the Contacts it goes to",
    not_found: "another Sub-account's Campaign, as a missing one",
  },
});
export const EmailCampaignCancel = contract({
  name: 'email-campaigns.cancel',
  input: z.object({ id: Id }),
  output: EmailCampaignSent,
  errors: { invalid_input: 'a Campaign never sent (id)', not_found: "another Sub-account's Campaign, as a missing one" },
});
export const EmailCampaignResend = contract({
  name: 'email-campaigns.resend',
  input: z.object({ id: Id, subject: Str.optional(), at: Instant.optional(), batch: EmailBatch.optional() }),
  output: EmailCampaignSent,
  errors: { invalid_input: 'opens were not tracked on the first send, saying so; a Campaign never sent (id)', approval_required: "an internal agent's resend" },
});

const EmailFigure = z.object({ count: z.number().int().nullable(), rate: z.number().nullable() });
export const EmailCampaignResults = contract({
  name: 'email-campaigns.results.get',
  input: z.object({ id: Id }),
  output: z.object({
    campaignId: Id,
    emails: z.number().int(),
    delivered: EmailFigure,
    opened: EmailFigure,
    clicked: EmailFigure,
    bounced: EmailFigure,
    unsubscribed: EmailFigure,
    complained: EmailFigure,
    machineOpens: z.number().int(),
    machineClicks: z.number().int(),
    openTracking: Bool,
    clickTracking: Bool,
    expired: Bool,
    links: z.array(z.object({ url: Str, clicks: z.number().int(), machineClicks: z.number().int() })),
    sends: z.array(EmailSending),
    versions: z.array(
      z.object({
        version: z.enum(['a', 'b']),
        subject: Str,
        templateId: Id,
        winner: Bool,
        delivered: z.number().int(),
        opened: z.number().int().nullable(),
        clicked: z.number().int().nullable(),
        openRate: z.number().nullable(),
        clickRate: z.number().nullable(),
      }),
    ),
  }),
  errors: { forbidden: 'no view in Marketing', not_found: "another Sub-account's Campaign, as a missing one" },
});
export const EmailCampaignAbTestSet = contract({
  name: 'email-campaigns.ab-test.set',
  input: z.object({
    id: Id,
    variant: z.object({ subject: Str.optional(), previewText: Str.optional(), templateId: Id.optional() }).nullable(),
    testPercent: z.number().int().optional(),
    waitHours: z.number().int().optional(),
    judgeBy: z.enum(['opens', 'clicks']).optional(),
  }),
  output: EmailCampaign,
  errors: {
    forbidden: 'no create in Marketing',
    invalid_input: 'opens or clicks picking the winner while not tracked (judgeBy), saying so; a variant equal to the first version (variant)',
  },
});
export const EmailCampaignResultContacts = contract({
  name: 'email-campaigns.results.contacts',
  input: z.object({ id: Id, event: z.enum(['opened', 'clicked', 'bounced', 'unsubscribed', 'not-opened']), url: Str.optional() }),
  output: z.object({ contactIds: z.array(Id), expired: Bool }),
  errors: { invalid_input: 'a link the Campaign does not hold (url), naming it', not_found: "another Sub-account's Campaign, as a missing one" },
});

const OpenSpan = z.object({ opens: Str, closes: Str });
const Week = z.object({
  monday: z.array(OpenSpan).optional(),
  tuesday: z.array(OpenSpan).optional(),
  wednesday: z.array(OpenSpan).optional(),
  thursday: z.array(OpenSpan).optional(),
  friday: z.array(OpenSpan).optional(),
  saturday: z.array(OpenSpan).optional(),
  sunday: z.array(OpenSpan).optional(),
});
const SpecialDay = z.object({ date: Str, spans: z.array(OpenSpan) });
export const BusinessDetails = z.object({
  name: Str,
  categories: z.array(Str),
  hours: Week,
  specialHours: z.array(SpecialDay),
  description: Str,
  phone: Str.nullable(),
  website: Str.nullable(),
  photos: z.array(z.object({ url: Str }).loose()),
});
export const BusinessProfile = z.object({
  sourceId: Id,
  site: Str,
  siteLabel: Str,
  details: BusinessDetails,
  pendingReview: Bool,
  completeness: z.number().int().min(0).max(100),
  suggestions: z.array(Str),
});
export const BusinessProfileGet = contract({
  name: 'business-profile.get',
  input: z.object({ sourceId: Id.optional() }),
  output: BusinessProfile,
  errors: { closed_to_surface: 'an outside agent, naming the provider', not_found: "another Sub-account's source" },
});
export const BusinessProfileUpdate = contract({
  name: 'business-profile.update',
  input: z.object({
    sourceId: Id.optional(),
    name: Str.optional(),
    categories: z.array(Str).optional(),
    hours: Week.optional(),
    specialHours: z.array(SpecialDay).optional(),
    description: Str.optional(),
    phone: Str.nullable().optional(),
    website: Str.nullable().optional(),
  }),
  output: BusinessProfile,
  errors: {
    forbidden: 'no manage-settings in Reputation',
    invalid_input: "the provider refused the change, giving its reason",
    closed_to_surface: 'an outside agent, saying the provider closes this to outside agents',
    not_found: "another Sub-account's source, as a missing one",
  },
});


const Percent = z.number().min(0);
const CommissionTerms = z.object({ type: z.enum(['percent', 'fixed']), percent: z.number().nullable().optional(), amount: Money.nullable().optional(), per: z.enum(['sale', 'contact']) });
const Duration = z.object({ kind: z.enum(['first', 'months', 'lifetime']), months: z.number().int().nullable().optional() });
export const AffiliateProgram = z.object({
  id: Id,
  name: Str,
  productIds: z.array(Id),
  offerIds: z.array(Id),
  commission: CommissionTerms,
  duration: Duration,
  referralWindowDays: z.number().int(),
  landingUrl: Str.nullable(),
  waitingDays: z.number().int(),
  levels: z.array(z.object({ percent: z.number() })),
  rateSteps: z.array(z.object({ afterSales: z.number().int(), percent: z.number() })),
  affiliates: z.number().int(),
  createdAt: Instant,
});
const ProgramFields = {
  productIds: z.array(Id).optional(),
  offerIds: z.array(Id).optional(),
  duration: z.object({ kind: z.enum(['first', 'months', 'lifetime']), months: z.number().int().optional() }).optional(),
  referralWindowDays: z.number().int().optional(),
  landingUrl: Str.optional(),
  waitingDays: z.number().int().optional(),
  levels: z.array(z.object({ percent: Percent })).optional(),
  rateSteps: z.array(z.object({ afterSales: z.number().int(), percent: Percent })).optional(),
};
const CommissionIn = z.object({ type: z.enum(['percent', 'fixed']), percent: z.number().optional(), amount: Money.optional(), per: z.enum(['sale', 'contact']).optional() });
export const AffiliateProgramCreate = contract({
  name: 'affiliate-programs.create',
  input: z.object({ name: Str, commission: CommissionIn, ...ProgramFields }),
  output: AffiliateProgram,
  errors: { forbidden: 'no manage-settings in Marketing', invalid_input: 'a percentage over 100 (commission.percent), saying at most 100%', not_found: "another Sub-account's product or Offer, as a missing one" },
});
export const AffiliateProgramUpdate = contract({ name: 'affiliate-programs.update', input: z.object({ id: Id, name: Str.optional(), commission: CommissionIn.optional(), ...ProgramFields }), output: AffiliateProgram, errors: { forbidden: 'no manage-settings in Marketing' } });
export const AffiliateProgramDelete = contract({ name: 'affiliate-programs.delete', input: z.object({ id: Id }), output: AffiliateProgram, errors: { forbidden: 'no manage-settings in Marketing' } });
export const AffiliateProgramGet = contract({ name: 'affiliate-programs.get', input: z.object({ id: Id }), output: AffiliateProgram, errors: { not_found: "another Sub-account's program" } });
export const AffiliateProgramList = contract({ name: 'affiliate-programs.list', input: z.object({}), output: z.object({ programs: z.array(AffiliateProgram) }), errors: {} });

export const Affiliate = z.object({
  id: Id,
  programId: Id,
  contactId: Id,
  firstName: Str.nullable(),
  status: z.enum(['active', 'paused', 'removed']),
  referralUrl: Str,
  recruitUrl: Str,
  coupon: Str.nullable(),
  parentAffiliateId: Id.nullable(),
  sales: z.number().int(),
  owed: Money,
  paid: Money,
  createdAt: Instant,
});
export const AffiliateCreate = contract({
  name: 'affiliates.create',
  input: z.object({ programId: Id, contactId: Id, coupon: Str.optional(), parentAffiliateId: Id.optional(), payoutEmail: Str.optional() }),
  output: Affiliate,
  errors: { forbidden: 'no edit in Marketing', invalid_input: 'a coupon code another affiliate holds (coupon), saying it is taken', not_found: "another Sub-account's program or Contact" },
});
export const AffiliateUpdate = contract({
  name: 'affiliates.update',
  input: z.object({ id: Id, status: z.enum(['active', 'paused']).optional(), coupon: Str.nullable().optional(), parentAffiliateId: Id.nullable().optional(), payoutEmail: Str.nullable().optional() }),
  output: Affiliate,
  errors: { forbidden: 'no edit in Marketing', invalid_input: 'a recruiter that would make the chain loop (parentAffiliateId), saying so; a coupon taken' },
});
export const AffiliateRemove = contract({ name: 'affiliates.remove', input: z.object({ id: Id }), output: Affiliate, errors: { forbidden: 'no edit in Marketing' } });
export const AffiliateGet = contract({ name: 'affiliates.get', input: z.object({ id: Id }), output: Affiliate, errors: { not_found: "another Sub-account's affiliate" } });
export const AffiliateList = contract({ name: 'affiliates.list', input: z.object({ programId: Id.optional(), contactId: Id.optional() }), output: z.object({ affiliates: z.array(Affiliate) }), errors: {} });

export const ReferralRecord = contract({
  name: 'affiliates.referrals.record',
  input: z.object({ ref: Str, contactId: Id.optional(), email: Str.optional() }),
  output: z.object({ referralId: Id.nullable(), affiliateId: Id.nullable(), recorded: Bool }),
  errors: { not_found: 'an unknown token' },
});

export const Commission = z.object({
  id: Id,
  affiliateId: Id,
  programId: Id,
  level: z.number().int(),
  customerFirstName: Str.nullable(),
  amount: Money,
  commission: Money,
  rate: z.object({ percent: z.number() }).or(z.object({ amount: Money })),
  status: z.enum(['pending', 'payable', 'paid', 'reversed']),
  earnedAt: Instant,
  payableAt: Instant,
  paymentId: Id.nullable(),
  payoutId: Id.nullable(),
});
export const SaleAdd = contract({
  name: 'affiliates.sales.add',
  input: z.object({ affiliateId: Id.optional(), amount: Money, contactId: Id.optional(), description: Str.optional() }),
  output: Commission,
  errors: { forbidden: 'no edit in Marketing', invalid_input: 'a paused affiliate, or neither an affiliate nor a referred Contact (affiliateId), saying so; an amount of zero or less (amount)' },
});
export const CommissionList = contract({
  name: 'affiliates.commissions.list',
  input: z.object({ affiliateId: Id.optional(), programId: Id.optional(), status: z.enum(['pending', 'payable', 'paid', 'reversed']).optional() }),
  output: z.object({ commissions: z.array(Commission) }),
  errors: {},
});

export const Payout = z.object({ id: Id, affiliateId: Id, amount: Money, status: z.enum(['paid', 'pending', 'failed']), reason: Str.nullable(), commissionIds: z.array(Id) });
export const PayoutCreate = contract({
  name: 'affiliate-payouts.create',
  input: z.object({ affiliateIds: z.array(Id).optional(), paymentAccountId: Id.optional() }),
  output: z.object({ payouts: z.array(Payout) }),
  errors: {
    forbidden: 'no manage-settings in Marketing; a Live AI agent',
    approval_required: "an internal agent's payout, naming the amount",
    invalid_input: 'a Payment account that cannot pay out (paymentAccountId)',
  },
});
export const PayoutRecord = contract({
  name: 'affiliate-payouts.record',
  input: z.object({ affiliateId: Id, amount: Money.optional(), note: Str.optional() }),
  output: Payout.extend({ method: z.literal('outside') }),
  errors: { forbidden: 'no manage-settings in Marketing', invalid_input: 'an amount of zero or less, or more than is payable (amount)' },
});

export const PortalAffiliates = contract({
  name: 'affiliates.portal.get',
  input: z.object({}),
  output: z.object({
    affiliates: z.array(
      z.object({
        id: Id,
        programName: Str,
        referralUrl: Str,
        coupon: Str.nullable(),
        referrals: z.array(z.object({ firstName: Str.nullable(), amount: Money })),
        commissions: z.array(Commission),
        payouts: z.array(Payout.loose()),
      }),
    ),
  }),
  errors: {},
});
export const PortalReferrals = contract({
  name: 'affiliates.portal.referrals',
  input: z.object({ affiliateId: Id }),
  output: z.object({ referrals: z.array(z.object({ firstName: Str.nullable(), amount: Money })) }),
  errors: { not_found: "another affiliate's, exactly as a missing one" },
});

export const ReputationCompetitor = z.object({
  id: Id,
  name: Str,
  city: Str,
  foundName: Str,
  address: Str,
  rating: z.number().nullable(),
  reviewCount: z.number().int(),
  readAt: Instant.nullable(),
  note: Str.nullable(),
});
export const ReputationComparison = z.object({ own: z.object({ rating: z.number().nullable(), reviewCount: z.number().int() }), competitors: z.array(ReputationCompetitor) });
export const ReputationCompetitorsUpdate = contract({
  name: 'reputation.competitors.update',
  input: z.object({ add: z.array(z.object({ name: Str, city: Str })).optional(), remove: z.array(Id).optional() }),
  output: ReputationComparison,
  errors: {
    forbidden: 'no edit in Reputation',
    not_found: 'a business the data provider cannot find (add.N), with nothing charged; a competitor of another Sub-account (remove), as a missing one',
    invalid_input: 'a sixth competitor (add), saying the limit is 5',
    quota_exceeded: 'a Wallet that cannot cover the lookups',
  },
});
export const ReputationCompetitorsList = contract({ name: 'reputation.competitors.list', input: z.object({}), output: ReputationComparison, errors: { forbidden: 'no view in Reputation' } });

const TestimonialStatus = z.enum(['requested', 'waiting-review', 'approved', 'rejected', 'withdrawn']);
export const Testimonial = z.object({
  id: Id,
  contactId: Id.nullable(),
  author: Str,
  channel: z.enum(['sms', 'email', 'whatsapp']),
  sendStatus: z.enum(['sent', 'blocked']),
  sendDetail: Str.nullable(),
  status: TestimonialStatus,
  statement: Str,
  acceptedAt: Instant.nullable(),
  title: Str,
  notes: Str,
  video: z.object({ contentType: Str, sizeBytes: z.number().int(), durationSeconds: z.number(), receivedAt: Instant, link: z.object({ url: Str, expiresAt: Instant }).nullable() }).nullable(),
  decidedAt: Instant.nullable(),
  withdrawnAt: Instant.nullable(),
  withdrawnBy: z.enum(['contact', 'user']).nullable(),
  expiresAt: Instant,
  requestedAt: Instant,
});
export const TestimonialRequest = contract({
  name: 'testimonials.request',
  input: z.object({ contactId: Id, channel: z.enum(['sms', 'email', 'whatsapp']).optional(), message: Str.optional(), subject: Str.optional(), purpose: Str.optional() }),
  output: z.object({ status: z.enum(['sent', 'blocked']), statusDetail: Str.nullable(), testimonial: Testimonial, url: Str }),
  errors: { forbidden: 'no send in Reputation', not_found: "another Sub-account's Contact" },
});
export const TestimonialList = contract({
  name: 'testimonials.list',
  input: z.object({ status: TestimonialStatus.optional(), contactId: Id.optional() }),
  output: z.object({ testimonials: z.array(Testimonial) }),
  errors: { forbidden: 'no view in Reputation' },
});
export const TestimonialGet = contract({ name: 'testimonials.get', input: z.object({ id: Id }), output: Testimonial, errors: { not_found: "another Sub-account's testimonial, or an erased one" } });
export const TestimonialUpdate = contract({
  name: 'testimonials.update',
  input: z.object({ id: Id, status: z.enum(['approved', 'rejected', 'waiting-review']).optional(), title: Str.optional(), notes: Str.optional(), withdrawn: z.literal(true).optional() }),
  output: Testimonial,
  errors: { forbidden: 'no edit in Reputation', invalid_input: 'approving a video not received, or one whose permission was withdrawn (status)' },
});
export const TestimonialPage = z.object({
  businessName: Str,
  statement: Str,
  status: z.enum(['open', 'received', 'withdrawn', 'expired']),
  accepted: Bool,
  acceptedAt: Instant.nullable(),
  maxSeconds: z.number().int(),
  expiresAt: Instant,
});
export const TestimonialOpen = contract({ name: 'testimonials.open', input: z.object({ testimonial: Str }), output: TestimonialPage, errors: { not_found: 'an unknown token' } });
export const TestimonialAccept = contract({ name: 'testimonials.accept', input: z.object({ testimonial: Str }), output: TestimonialPage, errors: { not_found: 'an unknown token' } });
export const TestimonialUpload = contract({
  name: 'testimonials.upload',
  input: z.object({ testimonial: Str, contentBase64: Str, durationSeconds: z.number() }),
  output: TestimonialPage,
  errors: { invalid_input: 'before the statement is accepted (testimonial); a recording past the limit (durationSeconds), naming it', not_found: 'an unknown token' },
});
export const TestimonialWithdraw = contract({ name: 'testimonials.withdraw', input: z.object({ testimonial: Str }), output: TestimonialPage, errors: { not_found: 'an unknown token' } });

export const ProspectResult = z.object({
  ref: Str,
  name: Str,
  category: Str.nullable(),
  address: Str.nullable(),
  city: Str.nullable(),
  phone: Str.nullable(),
  website: Str.nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().int(),
  prospectId: Id.nullable(),
});
export const ProspectSearch = contract({
  name: 'prospects.search',
  input: z.object({ category: Str, city: Str, limit: z.number().int().optional() }),
  output: z.object({ provider: Str, results: z.array(ProspectResult) }),
  errors: { forbidden: 'no create in Marketing; nothing charged', invalid_input: 'a down provider (category), the message starting "The data provider is unavailable"; nothing charged', quota_exceeded: 'a Wallet that cannot cover the search' },
});
export const Prospect = z.object({
  id: Id,
  name: Str,
  category: Str.nullable(),
  address: Str.nullable(),
  city: Str.nullable(),
  phone: Str.nullable(),
  email: Str.nullable(),
  website: Str.nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().int().nullable(),
  source: z.object({ kind: z.enum(['manual', 'provider']), provider: Str.nullable(), ref: Str.nullable() }),
  ownerId: Id.nullable(),
  drafts: z.array(z.object({ id: Id, channel: z.enum(['email', 'sms']), subject: Str.nullable(), body: Str, createdAt: Instant })).optional(),
  createdAt: Instant,
});
export const ProspectCreate = contract({
  name: 'prospects.create',
  input: z.object({ ref: Str.optional(), name: Str.optional(), category: Str.optional(), address: Str.optional(), city: Str.optional(), phone: Str.optional(), email: Str.optional(), website: Str.optional(), ownerId: Id.optional() }),
  output: Prospect,
  errors: { forbidden: 'no create in Marketing', invalid_input: 'a result already a prospect here (ref), naming it; a ref past 24 hours or unknown (ref), saying to search again; neither a ref nor a name' },
});
export const ProspectDraftSave = contract({
  name: 'prospects.drafts.save',
  input: z.object({ prospectId: Id, channel: z.enum(['email', 'sms']), subject: Str.optional(), body: Str }),
  output: z.object({ id: Id, prospectId: Id, channel: z.enum(['email', 'sms']), subject: Str.nullable(), body: Str, createdAt: Instant }),
  errors: { forbidden: 'no edit in Marketing', not_found: "another Sub-account's prospect" },
});
export const ProspectGet = contract({ name: 'prospects.get', input: z.object({ id: Id }), output: Prospect, errors: { not_found: "another Sub-account's prospect" } });
export const ProspectList = contract({ name: 'prospects.list', input: z.object({ limit: z.number().int().optional() }), output: z.object({ prospects: z.array(Prospect) }), errors: {} });

const AuditArea = z.enum(['website', 'reviews', 'listings', 'social', 'ads', 'ai-answers']);
export const Audit = z.object({
  id: Id,
  prospectId: Id,
  businessName: Str,
  website: Str.nullable(),
  score: z.number(),
  sections: z.array(z.object({ area: AuditArea, score: z.number(), findings: z.array(Str), fixes: z.array(Str) })),
  shareUrl: Str.nullable(),
  createdAt: Instant,
});
export const AuditRun = contract({
  name: 'prospects.audits.run',
  input: z.object({ prospectId: Id }),
  output: Audit,
  errors: { forbidden: 'no create in Marketing; nothing charged', not_found: 'a business the provider cannot find, naming it; nothing charged', quota_exceeded: 'a Wallet that cannot cover the audit; nothing runs' },
});
export const AuditGet = contract({ name: 'prospects.audits.get', input: z.object({ id: Id }), output: Audit, errors: { not_found: "another Sub-account's audit" } });
export const AuditShare = contract({ name: 'prospects.audits.share', input: z.object({ id: Id, domain: Str.optional() }), output: z.object({ url: Str }), errors: { invalid_input: "neither the Brand's link domain nor a custom domain connected here (domain)" } });
export const AuditRevoke = contract({ name: 'prospects.audits.revoke', input: z.object({ id: Id }), output: Audit, errors: {} });
export const AuditOpen = contract({
  name: 'prospects.audits.open',
  input: z.object({ audit: Str }),
  output: z.object({ businessName: Str, website: Str.nullable(), score: z.number(), sections: z.array(z.object({ area: AuditArea, score: z.number(), findings: z.array(Str), fixes: z.array(Str) })), brandName: Str.nullable(), createdAt: Str }),
  errors: { not_found: 'an unknown or revoked link' },
});

export const TriggerLink = ShortLink.extend({ kind: z.enum(['short', 'qr', 'trigger', 'card']) });
export const TriggerLinkCreate = contract({
  name: 'links.create',
  input: ShortLinkCreate.input.extend({ kind: z.enum(['short', 'qr', 'trigger']).optional() }),
  output: z.object({ link: TriggerLink.nullable(), links: z.array(TriggerLink), rejected: z.array(z.object({ row: z.number().int(), reason: Str })) }),
  errors: { forbidden: 'no create in Sites; a trigger link without create in Marketing', invalid_input: 'an address that is not http or https (destination.url)' },
});
export const TriggerLinkUpdate = contract({ name: 'links.update', input: ShortLinkUpdate.input, output: TriggerLink, errors: { forbidden: 'no edit in Sites; a trigger link without edit in Marketing' } });
export const TriggerLinkGet = contract({ name: 'links.get', input: z.object({ id: Id }), output: TriggerLink, errors: { not_found: "another Sub-account's link, or a deleted one" } });
