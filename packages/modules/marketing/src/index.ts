// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { registerKindHooks, type FileOwner, type FilePut, type Place, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, type AnyTool, type Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { loadRow, restoreRow, sameStored, undoTarget } from './objects.ts';
import { accountTools } from './marketing/accounts.ts';
import { APPROVAL, approvalUndoTarget, watchApproval } from './marketing/approval-state.ts';
import { REVIEW_LINK, approvalTools } from './marketing/approvals.ts';
import { calendarTools, requeue } from './marketing/calendar.ts';
import { ACCOUNT, CAMPAIGN, GROUP, TARGET, networksOf } from './marketing/common.ts';
import { QUEUE, bulkTools, planQueue } from './marketing/bulk.ts';
import { dispatchTools } from './marketing/dispatch.ts';
import { emailCampaignTools } from './marketing/email-campaigns.ts';
import { EMAIL_FOLDER, emailListTools } from './marketing/email-list.ts';
import { emailSendTools } from './marketing/email-sends.ts';
import { emailStatsTools } from './marketing/email-stats.ts';
import { emailAbTools } from './marketing/email-ab.ts';
import { RSS, emailRssTools, rssUndo } from './marketing/email-rss.ts';
import { FEED, feedTools, planFeed } from './marketing/rss.ts';
import { webFeeds } from './feeds.ts';
import { COMPETITOR, insightTools } from './marketing/insights.ts';
import { INVITE, inviteTools } from './marketing/invites.ts';
import { holdTargets, postTools } from './marketing/posts.ts';
import { postValueTools } from './marketing/post-values.ts';
import { syncTools } from './marketing/sync.ts';
import { forgetTools } from './marketing/forget.ts';
import { sourceForgetTools } from './reputation/forget.ts';
import { TEMPLATE, templateTools } from './marketing/templates.ts';
import { NO_NETWORKS, type Networks } from './providers.ts';
import { FEEDBACK, REQUEST, REVIEW, SOURCE, followReviewMerge, sitesOf } from './reputation/common.ts';
import { PAGE, pageTools } from './reputation/page.ts';
import { requestTools } from './reputation/requests.ts';
import { reviewTools } from './reputation/reviews.ts';
import { SETTINGS } from './reputation/settings.ts';
import { sourceTools } from './reputation/sources.ts';
import { WIDGET, widgetTools } from './reputation/widgets.ts';
import { PROFILE, profileTools, profileUndo } from './reputation/profile.ts';
import { COMPETITORS, competitorTools, replanAfterUndo } from './reputation/competitors.ts';
import { TESTIMONIAL, VIDEO_OWNER, testimonialFileOwner, testimonialTools, testimonialUndo } from './reputation/testimonials.ts';
import { COLLECTOR, collectorTools } from './reputation/collectors.ts';
import { AD_ACCOUNT, adNetworksOf } from './marketing/ads/common.ts';
import { adAccountTools } from './marketing/ads/accounts.ts';
import { adCampaignUndoProvider, adTools, adUndo, adUndoHold } from './marketing/ads/ads.ts';
import { adSyncTools } from './marketing/ads/sync.ts';
import { AD_CAMPAIGN, AD_SET, levelTools, levelUndo } from './marketing/ads/levels.ts';
import { removeTools } from './marketing/ads/remove.ts';
import { AD_RULE, adRuleUndo, ruleTools } from './marketing/ads/rules.ts';
import { draftTools } from './marketing/ads/draft.ts';
import { AD_TEMPLATE, adTemplateUndo, studioTools } from './marketing/ads/studio.ts';
import { AUDIENCE, audienceTools } from './marketing/ads/audiences.ts';
import { CONVERSION, CONVERSION_SETTINGS, conversionTools } from './marketing/ads/conversions.ts';
import { LEAD_FORM, leadTools } from './marketing/ads/leads.ts';
import { googleLeadRoute, googleLeadTools } from './marketing/ads/google-lead-webhook.ts';
import type { TenantDatabase } from '@mados/db';
import { newContactTools } from './marketing/ads/new-contacts.ts';
import { reviewTimeline } from './reputation/timeline.ts';
import { LAYOUT, preferenceTools } from './reputation/preferences.ts';
import { aiTools } from './reputation/ai.ts';
import { QR, qrTools } from './reputation/qr.ts';
import { overviewTools } from './reputation/overview.ts';
import { reviewLinkTools, reviewLinks } from './reputation/review-links.ts';

export type { AdBudget, AdCreative, AdDay, AdDelivery, AdLeadForm, AdLevel, AdNetwork, AdParent, AdRules, AdSpec, AdTargeting, NetworkAdSet, NetworkCampaign, TargetRef, TargetingPart, BusinessChange, BusinessDetails, BusinessListings, BusinessProfilePort, ConversionEvent, HashedPerson, Listing, NetworkAd, NetworkLead, NetworkPost, Networks, OpenSpan, PostRules, PostVersion, Refusal, ReviewSite, SignInContext, SignInPlace, SiteConnection, SiteReview, SocialAvailability, SocialNetwork, SocialNetworkShape, SocialPayload, SocialSignIn, VersionProblem, Weekday } from './providers.ts';
export { NO_NETWORKS } from './providers.ts';
export { webFeeds, type FeedItem, type FeedRead, type FeedReader } from './feeds.ts';
export { CALLBACK_PATH as SOCIAL_CALLBACK_PATH, adAppsFromEnv, liveSocial, socialAppsFromEnv, socialAvailabilityFromEnv, type AdApps, type LiveSocial, type LiveSocialOptions, type SocialApps } from './networks/index.ts';
export { accountReferences, referenceHolders } from './networks/provider.ts';
export { receiveMetaLead } from './marketing/ads/leads.ts';
export { metaAds } from './networks/meta-ads.ts';
export { SOCIAL_SEND_SEAM, relaySocialNetwork, relaySocialSend, socialEither, socialNetworkName, socialSeam, type RelaySocialSignIn } from './networks/relay.ts';
export { MARKETING_METRICS } from './metrics.ts';
export { REVIEW_LINK_PATHS } from './reputation/review-links.ts';

export interface MarketingOptions {
  leadWebhook: { hookBase: string; db: TenantDatabase; runtime: () => Runtime };
  networks?: Networks;
  files?: FilePut;
  links?: { issue(place: Place, fileId: string): { url: string; expiresAt: string } };
  now: () => number;
  reviewLinks?: { reader: Pool; runtime: () => Runtime };
}

export interface MarketingModule {
  leadWebhook: ReturnType<typeof googleLeadRoute>;
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  fileOwners: Readonly<Record<string, FileOwner>>;
  reviewLinks: { fetch(request: Request): Promise<Response> };
}

const GONE = ['publishing', 'published', 'partly-published', 'sending', 'sent', 'removed'];

function withOutsidePostMetadata(target: RecordUndoTarget): RecordUndoTarget {
  return {
    ...target,
    async restore(db, place, id, state, previous, context) {
      const before = state as Record<string, unknown> | null;
      const after = previous as Record<string, unknown> | undefined;
      if (before?.['type'] === 'social' && before['outside'] === true && after?.['outside'] === true) {
        const changed = CAMPAIGN.columns.filter((column) => !sameStored(before[column], after[column]));
        if (changed.length > 0 && changed.every((column) => ['notes', 'tags', 'folder_id'].includes(column))) {
          const metadata = Object.fromEntries(changed.map((column) => [column, before[column]]));
          return { version: await restoreRow(db, place, CAMPAIGN, id, metadata) };
        }
      }
      return target.restore(db, place, id, state, previous, context);
    },
  };
}

export function createMarketing(options: MarketingOptions): MarketingModule {
  const networks = options.networks ?? NO_NETWORKS;
  const sites = sitesOf(networks.reviewSites);
  const social = networksOf(networks.social ?? [], networks.socialAvailability);
  const ads = adNetworksOf(networks.ads ?? []);
  const adCampaignUndo = adCampaignUndoProvider(ads);
  const adHold = adUndoHold(ads);
  const now = options.now;
  const files = { ...(options.files === undefined ? {} : { files: options.files }), ...(options.links === undefined ? {} : { links: options.links }) };
  registerKindHooks(REVIEW.kind, { timeline: reviewTimeline(sites), merged: followReviewMerge });
  registerKindHooks(LAYOUT.kind, { private: true });
  return {
    leadWebhook: googleLeadRoute(options.leadWebhook.hookBase, options.leadWebhook.db, options.leadWebhook.runtime),
    tools: [
      ...sourceTools(sites),
      ...sourceForgetTools(sites),
      ...reviewTools(sites),
      ...requestTools(sites),
      ...pageTools(sites),
      ...preferenceTools(),
      ...aiTools(),
      ...qrTools(sites),
      ...overviewTools(),
      ...reviewLinkTools(),
      ...accountTools(social),
      ...postTools(social),
      ...postValueTools(),
      ...syncTools(social),
      ...forgetTools(social),
      ...dispatchTools(social),
      ...calendarTools(now),
      ...approvalTools(social),
      ...templateTools(),
      ...inviteTools(social),
      ...bulkTools(social),
      ...feedTools(social, networks.feeds ?? webFeeds()),
      ...insightTools(social),
      ...emailCampaignTools(),
      ...emailListTools(),
      ...emailSendTools(),
      ...emailStatsTools(),
      ...emailAbTools(),
      ...emailRssTools(networks.feeds ?? webFeeds()),
      ...widgetTools(sites, files),
      ...profileTools(sites),
      ...competitorTools(networks.listings),
      ...testimonialTools(files),
      ...collectorTools(files),
      ...adAccountTools(ads),
      ...levelTools(ads),
      ...adTools(ads, options.leadWebhook.hookBase),
      ...googleLeadTools(ads, options.leadWebhook.hookBase),
      ...removeTools(ads),
      ...adSyncTools(ads),
      ...ruleTools(ads),
      ...draftTools(ads),
      ...studioTools(ads),
      ...audienceTools(ads),
      ...conversionTools(ads),
      ...leadTools(ads),
      ...newContactTools(ads),
    ],
    fileOwners: { [VIDEO_OWNER]: testimonialFileOwner },
    reviewLinks: options.reviewLinks ? reviewLinks(options.reviewLinks) : { fetch: () => Promise.resolve(new Response('No such review link.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })) },
    undoTargets: {
      [REVIEW.kind]: undoTarget(REVIEW),
      [SOURCE.kind]: undoTarget(SOURCE),
      [SETTINGS.kind]: undoTarget(SETTINGS),
      [REQUEST.kind]: undoTarget(REQUEST),
      [FEEDBACK.kind]: undoTarget(FEEDBACK),
      [PAGE.kind]: undoTarget(PAGE),
      [LAYOUT.kind]: undoTarget(LAYOUT),
      [QR.kind]: undoTarget(QR),
      [ACCOUNT.kind]: undoTarget(ACCOUNT),
      [GROUP.kind]: undoTarget(GROUP),
      [TARGET.kind]: undoTarget(TARGET),
      [APPROVAL.kind]: approvalUndoTarget(),
      [REVIEW_LINK.kind]: undoTarget(REVIEW_LINK),
      [TEMPLATE.kind]: undoTarget(TEMPLATE),
      [INVITE.kind]: undoTarget(INVITE),
      [COMPETITOR.kind]: undoTarget(COMPETITOR),
      [WIDGET.kind]: undoTarget(WIDGET),
      [PROFILE.kind]: profileUndo(sites),
      [TESTIMONIAL.kind]: testimonialUndo(),
      [COLLECTOR.kind]: undoTarget(COLLECTOR),
      [EMAIL_FOLDER.kind]: undoTarget(EMAIL_FOLDER),
      [RSS.kind]: rssUndo(now),
      [AD_ACCOUNT.kind]: undoTarget(AD_ACCOUNT),
      ['ad']: adUndo(ads),
      [AD_CAMPAIGN.kind]: levelUndo(AD_CAMPAIGN, 'campaign', ads),
      [AD_SET.kind]: levelUndo(AD_SET, 'ad-set', ads),
      [AD_RULE.kind]: adRuleUndo(now),
      [AD_TEMPLATE.kind]: adTemplateUndo(),
      [AUDIENCE.kind]: undoTarget(AUDIENCE),
      [CONVERSION_SETTINGS.kind]: undoTarget(CONVERSION_SETTINGS),
      [CONVERSION.kind]: undoTarget(CONVERSION),
      [LEAD_FORM.kind]: undoTarget(LEAD_FORM),
      [COMPETITORS.kind]: undoTarget(COMPETITORS, { after: async (db, place, was, row) => replanAfterUndo(db, place, was, row, now()) }),
      [FEED.kind]: undoTarget(FEED, { after: async (db, _place, was, row) => { if (row) await planFeed(db, was, row, now()); } }),
      [QUEUE.kind]: undoTarget(QUEUE, { after: async (db, _place, _was, row) => { if (row) await planQueue(db, row, now()); } }),
      [CAMPAIGN.kind]: withOutsidePostMetadata(undoTarget(CAMPAIGN, {
        mayUndo: adHold,
        provider: adCampaignUndo,
        check: async (db, place, id, state) => {
          const row = await loadRow(db, place, CAMPAIGN, id);
          const was = state !== null && typeof state === 'object' ? (state as Record<string, unknown>) : null;
          if (row && was && CAMPAIGN.columns.every((column) => column === 'folder_id' || sameStored(was[column], row[column]))) return;
          if (row && row['type'] !== 'ad' && GONE.includes(String(row['status']))) throw new ToolError({ code: 'invalid_input', message: 'A post that went out cannot be undone; delete it to ask the network to remove it.' });
          if (row && row['type'] === 'email' && state !== null && typeof state === 'object') {
            const was = state as Record<string, unknown>;
            const jobs = (row['bulk_job_ids'] as string[] | null) ?? [];
            if (was['status'] === 'scheduled' && (jobs.length === 0 || !sameStored(was['scheduled_at'], row['scheduled_at']))) {
              throw new ToolError({ code: 'invalid_input', message: "An email Campaign's send is fixed once scheduled: move it with campaigns.reschedule, or send it again with email-campaigns.schedule." });
            }
          }
        },
        after: async (db, place, was, row) => {
          if (!row || !was) return;
          if (row['type'] === 'ad') return;
          if (row['deleted_at'] !== null && was['deleted_at'] === null) {
            await holdTargets(db, place, row.id);
            await watchApproval(db, row, now());
            return;
          }
          const moved = String(was['scheduled_at']) !== String(row['scheduled_at']);
          if (row['status'] === 'scheduled' && (moved || was['status'] !== 'scheduled')) await requeue(db, place, row, now());
          else if (was['status'] === 'scheduled' && row['status'] !== 'scheduled') await holdTargets(db, place, row.id);
          if (moved || was['status'] !== row['status'] || (was['deleted_at'] !== null && row['deleted_at'] === null)) await watchApproval(db, row, now());
        },
      })),
    },
  };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
