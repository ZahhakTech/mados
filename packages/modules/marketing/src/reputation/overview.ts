// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, invalid, one, placeOf, recordTool } from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { REPUTATION } from './common.ts';
import { qrScans } from './qr.ts';
import { settingsOf } from './settings.ts';
import { BoundedOffsetInstant } from '@mados/shared/local-time';

const Instant = BoundedOffsetInstant;

export function overviewTools(): AnyTool[] {
  const get = recordTool({
    name: 'reputation.overview.get',
    title: "Read the Reputation overview's set-up",
    description:
      "The Overview's get-started steps (a business profile connected, the review link set up, Reviews AI on, a Review widget made, a first review request sent, more than one review site connected) with how many are done, how many video collectors, Review widgets, review QR codes and connected business profiles there are, and the review QR codes' scans in the period (from, to; the last 30 days when left out). Reviews, ratings, replies, requests and video testimonials received are Metrics: read them with metrics.query (reputation.reviews, reputation.average-rating, reputation.reply-rate, reputation.reply-time, reputation.requests-sent, reputation.requests-clicked, reputation.video-testimonials).",
    input: z.object({ from: Instant.optional(), to: Instant.optional() }),
    output: z.object({
      steps: z.object({
        businessProfile: z.boolean(),
        reviewLink: z.boolean(),
        reviewsAi: z.boolean(),
        reviewWidget: z.boolean(),
        firstRequest: z.boolean(),
        morePlatforms: z.boolean(),
      }),
      done: z.number().int(),
      total: z.number().int(),
      counts: z.object({
        connectedSites: z.number().int(),
        businessProfiles: z.number().int(),
        videoCollectors: z.number().int(),
        reviewWidgets: z.number().int(),
        publishedReviewWidgets: z.number().int(),
        qrCodes: z.number().int(),
        requestsSent: z.number().int(),
      }),
      qrScans: z.number().int(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: REPUTATION, action: 'view' },
    includes: ['links.stats'],
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{}, { from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' }],
    handler: async (input, context) => {
      const to = input.to ?? new Date(context.now()).toISOString();
      const from = input.from ?? new Date(Date.parse(to) - 30 * 86_400_000).toISOString();
      if (Date.parse(to) < Date.parse(from)) throw invalid('to', 'The period ends before it starts.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = [place.subAccountId, place.accountId];
      const counted = await one<{ sites: number; profiles: number; collectors: number; widgets: number; published: number; requests: number; page: boolean }>(
        db,
        `SELECT
           (SELECT count(*)::int FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected') AS sites,
           (SELECT count(*)::int FROM review_sources WHERE sub_account_id = $1 AND account_id = $2 AND status = 'connected' AND kind = 'business-profile') AS profiles,
           (SELECT count(*)::int FROM video_collectors WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL) AS collectors,
           (SELECT count(*)::int FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL) AS widgets,
           (SELECT count(*)::int FROM review_widgets WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status = 'published') AS published,
           (SELECT count(*)::int FROM review_requests WHERE sub_account_id = $1 AND account_id = $2 AND status = 'sent') AS requests,
           EXISTS (SELECT 1 FROM activity_log_lines
                   WHERE sub_account_id = $1 AND account_id = $2 AND record_kind = 'review-page' AND before IS NOT NULL AND after IS NOT NULL
                     AND (before->'title', before->'intro', before->'ask_rating', before->'feedback') IS DISTINCT FROM (after->'title', after->'intro', after->'ask_rating', after->'feedback')) AS page`,
        p,
      );
      const settings = await settingsOf(db, place);
      const qr = await qrScans(context, place, from, to);
      const c = counted ?? { sites: 0, profiles: 0, collectors: 0, widgets: 0, published: 0, requests: 0, page: false };
      const steps = {
        businessProfile: c.profiles > 0,
        reviewLink: c.page || settings.customLink !== null,
        reviewsAi: settings.aiMode !== 'off',
        reviewWidget: c.widgets > 0,
        firstRequest: c.requests > 0,
        morePlatforms: c.sites > 1,
      };
      return {
        steps,
        done: Object.values(steps).filter(Boolean).length,
        total: 6,
        counts: { connectedSites: c.sites, businessProfiles: c.profiles, videoCollectors: c.collectors, reviewWidgets: c.widgets, publishedReviewWidgets: c.published, qrCodes: qr.codes, requestsSent: c.requests },
        qrScans: qr.scans,
      };
    },
  });
  return [get];
}
