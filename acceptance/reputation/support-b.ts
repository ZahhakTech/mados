// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness, PlacedVisitor } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as M from '../contracts/marketing.ts';
import { Instant } from '../contracts/shared-stage3.ts';
import { Id, contract, z } from '../contracts/shared.ts';
import { SAM, done, rest } from './helpers.ts';

const Str = z.string();
const Bool = z.boolean();
const Int = z.number().int();
const Loose = z.record(z.string(), z.unknown());

export const HandReview = M.Review.extend({ spam: Bool, platform: Str.nullable(), photoUrl: Str.nullable() });
export type HandReview = z.output<typeof HandReview>;

const Photo = z.object({ name: Str, contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']), contentBase64: Str });

export const ReviewAdd = contract({
  name: 'reviews.create',
  input: z.object({ rating: Int, body: Str.optional(), author: Str.optional(), leftAt: Instant.optional(), platform: Str.optional(), photo: Photo.optional() }),
  output: HandReview,
  errors: {},
});

export const ReviewGone = contract({ name: 'reviews.delete', input: z.object({ id: Id }), output: z.object({ id: Id, deleted: Bool }), errors: {} });
export const ReviewRead = contract({ name: 'reviews.get', input: z.object({ id: Id }), output: HandReview, errors: {} });

export const ReviewsOf = contract({
  name: 'reviews.list',
  input: z.object({
    site: Str.optional(),
    sourceId: Id.optional(),
    minRating: Int.optional(),
    maxRating: Int.optional(),
    spam: Bool.optional(),
    platform: Str.optional(),
    query: Str.optional(),
    cursor: Str.optional(),
    limit: Int.optional(),
  }),
  output: z.object({ reviews: z.array(HandReview), count: Int, cursor: Str.nullable() }),
  errors: {},
});

export const ReviewImport = contract({
  name: 'reviews.import',
  input: z.object({ csvBase64: Str, platform: Str.optional() }),
  output: z.object({ imported: Int, reviews: z.array(HandReview), rejected: z.array(z.object({ row: Int, reason: Str })) }),
  errors: { invalid_input: 'a file over 5 MB, or one with no rating column (csvBase64)' },
});

export const ImportTemplate = contract({
  name: 'reviews.import.template',
  input: z.object({}),
  output: z.object({ filename: Str, contentType: Str, csv: Str, columns: z.array(Str) }),
  errors: {},
});

export async function pageAverage(h: Harness, expect: Expect, who = SAM, subAccount = 'Acme'): Promise<{ total: number; points: number; average: number }> {
  let total = 0;
  let points = 0;
  for (const stars of [1, 2, 3, 4, 5]) {
    const out = await done(expect, rest(h, who, subAccount), ReviewsOf, { spam: false, minRating: stars, maxRating: stars, limit: 1 }, `counting the ${stars}-star reviews`);
    total += out.count;
    points += stars * out.count;
  }
  return { total, points, average: total === 0 ? 0 : Math.round((points / total) * 10) / 10 };
}

export async function allReviews(h: Harness, expect: Expect, who = SAM, subAccount = 'Acme'): Promise<HandReview[]> {
  const out: HandReview[] = [];
  let cursor: string | null = null;
  do {
    const page: z.output<typeof ReviewsOf.output> = await done(expect, rest(h, who, subAccount), ReviewsOf, { limit: 200, ...(cursor === null ? {} : { cursor }) }, `listing ${subAccount}'s reviews`);
    out.push(...page.reviews);
    cursor = page.cursor;
  } while (cursor !== null);
  return out;
}

export const csv = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

const Summary = z.object({ on: Bool, summary: Str.nullable(), at: Instant.nullable(), reviews: Int, stale: Bool });
export const SummaryGet = contract({ name: 'reviews.summary.get', input: z.object({}), output: Summary, errors: {} });
export const SummaryRefresh = contract({
  name: 'reviews.summary.refresh',
  input: z.object({}),
  output: Summary,
  errors: { invalid_input: 'no reviews with words (reviews)', quota_exceeded: 'the Wallet cannot cover it' },
});
export const RepSettingsUpdate = contract({
  name: 'reputation.settings.update',
  input: z.object({ reviewsSummary: Bool.optional() }),
  output: z.object({ reviewsSummary: Bool }),
  errors: {},
});

export const ReviewQr = z.object({ id: Id, name: Str, sourceId: Id.nullable(), siteLabel: Str.nullable(), linkId: Id, qrUrl: Str, scans: Int, createdAt: Instant });
export const QrCreate = contract({ name: 'review-qr.create', input: z.object({ name: Str, sourceId: Id.optional() }), output: ReviewQr, errors: { invalid_input: 'no name (name)' } });
export const QrUpdate = contract({ name: 'review-qr.update', input: z.object({ id: Id, name: Str.optional(), sourceId: Id.nullable().optional() }), output: ReviewQr, errors: {} });
export const QrDelete = contract({ name: 'review-qr.delete', input: z.object({ id: Id }), output: z.object({ id: Id, deleted: Bool }), errors: {} });
export const QrList = contract({ name: 'review-qr.list', input: z.object({ from: Instant.optional(), to: Instant.optional() }), output: z.object({ codes: z.array(ReviewQr), scans: Int }), errors: {} });
export const QrRender = contract({ name: 'review-qr.render', input: z.object({ id: Id, format: z.enum(['svg', 'png', 'pdf']) }), output: z.object({ contentType: Str, contentBase64: Str, encodes: Str }), errors: {} });
export const OverviewGet = contract({
  name: 'reputation.overview.get',
  input: z.object({ from: Instant.optional(), to: Instant.optional() }),
  output: z.object({ counts: z.object({ qrCodes: Int, videoCollectors: Int }), qrScans: Int }),
  errors: {},
});

export const TYPES = ['list', 'grid', 'masonry', 'carousel', 'slider', 'badge', 'classic'] as const;
const Layout = z.enum(TYPES);
const Colors = z.record(Str, Str);
export const Design = z.object({
  reviewType: z.enum(['reviews', 'videos']),
  title: Str,
  description: Str,
  showRating: Bool,
  showCount: Bool,
  showWriteReview: Bool,
  writeReviewUrl: Str.nullable(),
  poweredBy: Bool,
  sliderSeconds: Int,
  theme: z.enum(['light', 'dark', 'custom']),
  pagination: z.enum(['numbers', 'dots']),
  font: Str,
  colors: Colors,
  summaryType: Str,
  summaryPosition: Str,
  showDate: Bool,
  showAvatar: Bool,
  excludeEmpty: Bool,
});
export type Design = z.output<typeof Design>;

export const Widget = z.object({
  id: Id,
  name: Str,
  sourceIds: z.array(Id),
  handReviews: Bool,
  videos: Bool,
  minRating: Int,
  maxReviews: Int,
  layout: Layout,
  status: z.enum(['draft', 'published']),
  design: Design,
  isDefault: Bool,
  embedCode: Str,
  frameCode: Str,
  scriptCode: Str,
  url: Str,
});
export type Widget = z.output<typeof Widget>;

const WidgetInputs = {
  sourceIds: z.array(Id).optional(),
  handReviews: Bool.optional(),
  videos: Bool.optional(),
  minRating: Int.optional(),
  maxReviews: Int.optional(),
  layout: Str.optional(),
  design: Loose.optional(),
  isDefault: Bool.optional(),
};
export const WidgetMake = contract({ name: 'review-widgets.create', input: z.object({ name: Str, template: Str.optional(), ...WidgetInputs }), output: Widget, errors: {} });
export const WidgetSet = contract({
  name: 'review-widgets.update',
  input: z.object({ id: Id, name: Str.optional(), ...WidgetInputs, status: z.enum(['draft', 'published']).optional() }),
  output: Widget,
  errors: { invalid_input: 'a type it does not take (layout), a colour that is not one (design.colors.<key>)' },
});
export const WidgetRead = contract({ name: 'review-widgets.get', input: z.object({ id: Id }), output: Widget, errors: {} });
export const Templates = contract({
  name: 'review-widgets.templates.list',
  input: z.object({}),
  output: z.object({ templates: z.array(z.object({ id: Str, name: Str, layout: Layout, design: Design })), themes: z.object({ light: Colors, dark: Colors }), previewUrl: Str }),
  errors: {},
});
const Shown = z.object({
  name: Str,
  status: z.enum(['draft', 'published']),
  layout: Layout,
  averageRating: z.number().nullable(),
  reviewCount: Int,
  reviews: z.array(z.object({ id: Id, rating: Int, body: Str, author: Str, site: Str, siteLabel: Str, leftAt: Instant })),
  design: Design,
  brandName: Str.nullable(),
});
export const WidgetSeen = contract({ name: 'review-widgets.show', input: z.object({ widget: Str }), output: Shown, errors: { not_found: 'a draft or deleted widget, to a visitor' } });

export const widgetToken = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');

export async function brandHost(h: Harness, expect: Expect): Promise<string> {
  const theme = expect.done<{ appHost?: unknown }>(await rest(h, SAM).call('brands.theme.get', {}), "reading the Brand's look");
  if (typeof theme.appHost !== 'string' || theme.appHost === '') throw new Error(`brands.theme.get answered no appHost: ${JSON.stringify(theme)}`);
  return theme.appHost.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

export function anyone(h: Harness, subAccount = 'Acme'): Driver {
  return h.anonymous('Harbor Digital', subAccount).driver('rest');
}

const Colours = z.object({ background: Str, text: Str, secondaryText: Str, accent: Str, buttonText: Str });
const Questions = z.object({ items: z.array(Str), hideRecord: Bool, hideUpload: Bool });
const Look = z.object({ logo: z.object({ enabled: Bool, url: Str.nullable(), whiteBackground: Bool }), colours: Colours });
export const Collector = z.object({
  id: Id,
  name: Str,
  status: z.enum(['draft', 'published']),
  url: Str,
  welcome: Loose,
  questions: Questions,
  attribution: Loose,
  thankYou: Loose,
  look: Look,
  statement: Str,
  consentWording: Str,
  responses: Int,
  createdAt: Instant,
  updatedAt: Instant,
});
export type Collector = z.output<typeof Collector>;

const Parts = {
  welcome: Loose.optional(),
  questions: z.object({ items: z.array(Str).optional(), hideRecord: Bool.optional(), hideUpload: Bool.optional() }).optional(),
  attribution: Loose.optional(),
  thankYou: Loose.optional(),
  look: z.object({ logo: Loose.optional(), colours: Colours.partial().optional() }).optional(),
};
export const CollectorMake = contract({ name: 'testimonials.collectors.create', input: z.object({ name: Str, status: z.enum(['draft', 'published']).optional(), ...Parts }), output: Collector, errors: {} });
export const CollectorSet = contract({
  name: 'testimonials.collectors.update',
  input: z.object({ id: Id, name: Str.optional(), status: z.enum(['draft', 'published']).optional(), ...Parts }),
  output: Collector,
  errors: { invalid_input: 'both buttons hidden (questions.hideUpload)' },
});
export const CollectorRead = contract({ name: 'testimonials.collectors.get', input: z.object({ id: Id }), output: Collector, errors: {} });
export const CollectorList = contract({ name: 'testimonials.collectors.list', input: z.object({ q: Str.optional() }), output: z.object({ collectors: z.array(Collector) }), errors: {} });
export const CollectorClone = contract({ name: 'testimonials.collectors.clone', input: z.object({ id: Id, name: Str.optional() }), output: Collector, errors: {} });
export const CollectorDelete = contract({ name: 'testimonials.collectors.delete', input: z.object({ id: Id }), output: Collector, errors: {} });

const OwnResponse = z.object({ status: z.enum(['received', 'withdrawn']), receivedAt: Instant, withdrawnAt: Instant.nullable() });
export const CollectorOpen = contract({
  name: 'testimonials.collectors.open',
  input: z.object({ collector: Str, response: Str.optional() }),
  output: z.object({ businessName: Str, statement: Str, consentWording: Str, maxSeconds: Int, questions: Questions, look: Look, response: OwnResponse.nullable() }),
  errors: { not_found: 'a draft or deleted collector' },
});
export const CollectorSubmit = contract({
  name: 'testimonials.collectors.submit',
  input: z.object({ collector: Str, name: Str, email: Str, phone: Str.optional(), marketingConsent: Bool.optional(), contentBase64: Str, durationSeconds: z.number() }),
  output: z.object({ received: z.literal(true), response: OwnResponse, withdrawUrl: Str }),
  errors: { invalid_input: 'a video past 3 minutes (durationSeconds)' },
});
export const CollectorWithdraw = contract({ name: 'testimonials.collectors.withdraw', input: z.object({ collector: Str, response: Str }), output: z.object({ response: OwnResponse }), errors: {} });

export const VideoResponse = M.Testimonial.extend({
  channel: z.enum(['sms', 'email', 'whatsapp']).nullable(),
  sendStatus: z.enum(['sent', 'blocked']).nullable(),
  collectorId: Id.nullable(),
  marketingConsent: Bool,
});
export type VideoResponse = z.output<typeof VideoResponse>;
export const Responses = contract({
  name: 'testimonials.list',
  input: z.object({ status: Str.optional(), contactId: Id.optional(), collectorId: Id.optional(), marketingConsent: Bool.optional(), limit: Int.optional() }),
  output: z.object({ testimonials: z.array(VideoResponse) }),
  errors: {},
});
export const ResponseGet = contract({ name: 'testimonials.get', input: z.object({ id: Id }), output: VideoResponse, errors: {} });
export const ResponseSet = contract({ name: 'testimonials.update', input: z.object({ id: Id, status: z.enum(['approved', 'rejected', 'waiting-review']).optional() }), output: VideoResponse, errors: {} });

export const collectorSlug = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');

export function responseSecret(withdrawUrl: string): string {
  const secret = new URL(withdrawUrl).searchParams.get('response');
  if (!secret) throw new Error(`the withdraw link names no response: ${withdrawUrl}`);
  return secret;
}

export const MP4 = Buffer.concat([Buffer.from('AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t', 'base64'), Buffer.alloc(2_048, 7)]).toString('base64');

let seen = 0;

export function person(h: Harness, subAccount = 'Acme'): PlacedVisitor {
  seen += 1;
  return h.visitor({
    address: `198.51.100.${(seen % 250) + 1}`,
    country: 'US',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    brand: 'Harbor Digital',
    subAccount,
  });
}

export const AskWith = contract({
  name: 'review-requests.send',
  input: z.object({ contactId: Id, channel: M.RequestChannel.optional(), collectorId: Id.optional(), override: Bool.optional() }),
  output: z.object({ status: z.enum(['sent', 'blocked', 'skipped']), statusDetail: Str.nullable(), request: M.ReviewRequest.nullable() }),
  errors: { invalid_input: 'a collector in draft (collectorId)' },
});

const LinkSettings = z.object({ balancing: Bool, primarySourceId: Id.nullable(), customLink: Str.nullable() });
export const LinkSettingsGet = contract({ name: 'review-requests.settings.get', input: z.object({}), output: LinkSettings, errors: {} });
export const LinkSettingsSet = contract({
  name: 'review-requests.settings.update',
  input: z.object({ customLink: Str.nullable().optional(), primarySourceId: Id.nullable().optional() }),
  output: LinkSettings,
  errors: { invalid_input: 'not a web address (customLink)' },
});

export const SitesList = contract({
  name: 'review-sources.sites',
  input: z.object({}),
  output: z.object({ sites: z.array(z.object({ name: Str, label: Str, kind: z.enum(['review-site', 'business-profile']) })) }),
  errors: {},
});
