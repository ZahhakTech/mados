// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BusinessEventInput } from '@mados/outbox';
import { isoOrNull, type Row } from './objects.ts';

type Dims = Readonly<Record<string, string | number | boolean | null>>;

interface Fact {
  id: string;
  at: string;
  contactId?: string | null;
  dims?: Dims;
  deleted?: boolean;
}

interface Projection {
  event: string;
  fact: string;
  project(data: Readonly<Record<string, unknown>>, meta: { at: string }): Fact | null;
}

type Measure = { count: true } | { sum: string } | { distinct: string } | { ratio: { field: string; is: string } };

interface MetricDefinition {
  key: string;
  name: string;
  module: string;
  unit: 'count' | 'money' | 'seconds' | 'ratio';
  exact: boolean;
  riseIsGood: boolean;
  breakdowns: readonly string[];
  filters: readonly string[];
  dateBy: readonly string[];
  values?: Readonly<Record<string, readonly string[]>>;
  source:
    | { type: 'facts'; fact: string; measure: Measure; where?: Readonly<Record<string, string | boolean>> }
    | { type: 'formula'; op: 'ratio' | 'sum' | 'difference' | 'product'; metrics: readonly [string, string] };
  projections?: readonly Projection[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export const REVIEW_SAVED = 'reputation.review.saved';
export const REQUEST_SAVED = 'reputation.review-request.saved';
export const FIGURES_EVENT = 'marketing.social-post.figures';
export const COMPETITOR_READ = 'reputation.competitor.read';

export function competitorRead(row: Row): BusinessEventInput {
  const rating = row['rating'];
  return {
    type: COMPETITOR_READ,
    schemaVersion: 1,
    data: {
      competitorId: row.id,
      name: str(row['found_name']) ?? str(row['name']),
      readAt: isoOrNull(row['read_at']),
      rating: rating === null || rating === undefined ? null : Number(rating),
      reviewCount: Number(row['review_count'] ?? 0),
    },
  };
}

export function reviewSaved(row: Row): BusinessEventInput {
  return {
    type: REVIEW_SAVED,
    schemaVersion: 1,
    data: {
      reviewId: row.id,
      sourceId: str(row['source_id']),
      site: String(row['site']),
      rating: Number(row['rating']),
      leftAt: isoOrNull(row['left_at']),
      repliedAt: isoOrNull(row['reply_at']),
      contactId: str(row['contact_id']),
      counts: row['removed_at'] === null && row['deleted_at'] === null && row['spam'] !== true,
    },
  };
}

export function requestSaved(row: Row): BusinessEventInput {
  return {
    type: REQUEST_SAVED,
    schemaVersion: 1,
    recordKind: 'contact',
    recordId: String(row['contact_id']),
    data: {
      requestId: row.id,
      contactId: str(row['contact_id']),
      sourceId: str(row['source_id']),
      channel: String(row['channel']),
      status: String(row['status']),
      sentAt: isoOrNull(row['sent_at']),
      clickedAt: isoOrNull(row['clicked_at']),
      reviewId: str(row['review_id']),
    },
  };
}

const REVIEW_FACT: Projection = {
  event: REVIEW_SAVED,
  fact: 'review',
  project(d) {
    const id = str(d['reviewId']);
    const at = str(d['leftAt']);
    if (!id || !at) return null;
    const replied = str(d['repliedAt']);
    const seconds = replied === null ? null : Math.max(0, Math.round((Date.parse(replied) - Date.parse(at)) / 1000));
    return {
      id,
      at,
      contactId: str(d['contactId']),
      deleted: d['counts'] !== true,
      dims: { site: str(d['site']), sourceId: str(d['sourceId']), rating: num(d['rating']), replied: replied === null ? 'no' : 'yes', replySeconds: seconds },
    };
  },
};

const REQUEST_FACT: Projection = {
  event: REQUEST_SAVED,
  fact: 'review-request',
  project(d) {
    const id = str(d['requestId']);
    const at = str(d['sentAt']);
    if (!id || !at) return null;
    return {
      id,
      at,
      contactId: str(d['contactId']),
      deleted: d['status'] !== 'sent',
      dims: { channel: str(d['channel']), sourceId: str(d['sourceId']), ledToReview: str(d['reviewId']) === null ? 'no' : 'yes', clicked: str(d['clickedAt']) === null ? 'no' : 'yes' },
    };
  },
};

export const TESTIMONIAL_RECEIVED = 'reputation.video-testimonial.received';

const TESTIMONIAL_FACT: Projection = {
  event: TESTIMONIAL_RECEIVED,
  fact: 'video-testimonial',
  project(d, meta) {
    const id = str(d['testimonialId']);
    if (!id) return null;
    return { id, at: meta.at, contactId: str(d['contactId']) };
  },
};

const FIGURES = ['impressions', 'reach', 'engagement', 'likes', 'comments', 'shares', 'clicks'] as const;

const POST_FACT: Projection = {
  event: FIGURES_EVENT,
  fact: 'social-post',
  project(d) {
    const post = str(d['postId']);
    const account = str(d['accountId']);
    const at = str(d['publishedAt']);
    if (!post || !account || !at) return null;
    const figures = typeof d['figures'] === 'object' && d['figures'] !== null ? (d['figures'] as Record<string, unknown>) : {};
    const dims: Record<string, string | number | null> = { postId: post, accountId: account, network: str(d['network']) };
    for (const name of FIGURES) dims[name] = num(figures[name]);
    return { id: `${post}:${account}`, at, dims, ...(d['forgotten'] === true ? { deleted: true } : {}) };
  },
};

const COMPETITOR_FACT: Projection = {
  event: COMPETITOR_READ,
  fact: 'competitor-reading',
  project(d) {
    const id = str(d['competitorId']);
    const at = str(d['readAt']);
    if (!id || !at) return null;
    const rating = num(d['rating']);
    return { id: `${id}:${at.slice(0, 10)}`, at, dims: { competitorId: id, competitor: str(d['name']), rating, rated: rating === null ? 'no' : 'yes', reviews: num(d['reviewCount']) ?? 0 } };
  },
};

const REVIEW_FIELDS = ['site', 'sourceId', 'rating', 'replied'];
const REPLIED = { replied: ['yes', 'no'] };
const review = (key: string, name: string, measure: Measure, extra: Partial<MetricDefinition> = {}): MetricDefinition => ({
  key,
  name,
  module: 'reputation',
  unit: 'count',
  exact: true,
  riseIsGood: true,
  breakdowns: REVIEW_FIELDS,
  filters: REVIEW_FIELDS,
  dateBy: ['leftAt'],
  values: REPLIED,
  source: { type: 'facts', fact: 'review', measure },
  ...extra,
});
const formula = (key: string, name: string, module: string, unit: MetricDefinition['unit'], parts: readonly [string, string], filters: readonly string[], dateBy: readonly string[]): MetricDefinition => ({
  key,
  name,
  module,
  unit,
  exact: true,
  riseIsGood: true,
  breakdowns: [],
  filters,
  dateBy,
  source: { type: 'formula', op: 'ratio', metrics: parts },
});

const REQUEST_FIELDS = ['channel', 'sourceId'];
const POST_FIELDS = ['network', 'accountId', 'postId'];
const social = (key: string, name: string, measure: Measure): MetricDefinition => ({
  key,
  name,
  module: 'marketing',
  unit: 'count',
  exact: true,
  riseIsGood: true,
  breakdowns: POST_FIELDS,
  filters: POST_FIELDS,
  dateBy: ['publishedAt'],
  source: { type: 'facts', fact: 'social-post', measure },
});

const COMPETITOR_FIELDS = ['competitorId'];
const competitor = (key: string, name: string, measure: Measure, where?: Readonly<Record<string, string>>): MetricDefinition => ({
  key,
  name,
  module: 'reputation',
  unit: 'count',
  exact: true,
  riseIsGood: true,
  breakdowns: COMPETITOR_FIELDS,
  filters: COMPETITOR_FIELDS,
  dateBy: ['readAt'],
  source: { type: 'facts', fact: 'competitor-reading', measure, ...(where === undefined ? {} : { where }) },
});

export const MARKETING_METRICS: readonly MetricDefinition[] = [
  review('reputation.reviews', 'Reviews', { count: true }, { projections: [REVIEW_FACT] }),
  review('reputation.rating-points', 'Rating points', { sum: 'rating' }),
  formula('reputation.average-rating', 'Average rating', 'reputation', 'count', ['reputation.rating-points', 'reputation.reviews'], REVIEW_FIELDS, ['leftAt']),
  review('reputation.reply-rate', 'Reply rate', { ratio: { field: 'replied', is: 'yes' } }, { unit: 'ratio' }),
  review('reputation.replied', 'Reviews replied to', { count: true }, { source: { type: 'facts', fact: 'review', measure: { count: true }, where: { replied: 'yes' } } }),
  review('reputation.reply-seconds', 'Time to reply, summed', { sum: 'replySeconds' }, { unit: 'seconds', riseIsGood: false, source: { type: 'facts', fact: 'review', measure: { sum: 'replySeconds' }, where: { replied: 'yes' } } }),
  { ...formula('reputation.reply-time', 'Average time to reply', 'reputation', 'seconds', ['reputation.reply-seconds', 'reputation.replied'], REVIEW_FIELDS, ['leftAt']), riseIsGood: false },
  {
    key: 'reputation.requests-sent',
    name: 'Review requests sent',
    module: 'reputation',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: [...REQUEST_FIELDS, 'ledToReview'],
    filters: [...REQUEST_FIELDS, 'ledToReview'],
    dateBy: ['sentAt'],
    values: { ledToReview: ['yes', 'no'], channel: ['sms', 'email', 'whatsapp'] },
    source: { type: 'facts', fact: 'review-request', measure: { count: true } },
    projections: [REQUEST_FACT],
  },
  {
    key: 'reputation.request-review-rate',
    name: 'Requests that led to a review',
    module: 'reputation',
    unit: 'ratio',
    exact: true,
    riseIsGood: true,
    breakdowns: REQUEST_FIELDS,
    filters: REQUEST_FIELDS,
    dateBy: ['sentAt'],
    values: { channel: ['sms', 'email', 'whatsapp'] },
    source: { type: 'facts', fact: 'review-request', measure: { ratio: { field: 'ledToReview', is: 'yes' } } },
  },
  {
    key: 'reputation.requests-clicked',
    name: 'Review requests clicked',
    module: 'reputation',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: [...REQUEST_FIELDS, 'ledToReview'],
    filters: [...REQUEST_FIELDS, 'ledToReview'],
    dateBy: ['sentAt'],
    values: { ledToReview: ['yes', 'no'], channel: ['sms', 'email', 'whatsapp'] },
    source: { type: 'facts', fact: 'review-request', measure: { count: true }, where: { clicked: 'yes' } },
  },
  {
    key: 'reputation.video-testimonials',
    name: 'Video testimonials received',
    module: 'reputation',
    unit: 'count',
    exact: true,
    riseIsGood: true,
    breakdowns: [],
    filters: [],
    dateBy: ['receivedAt'],
    source: { type: 'facts', fact: 'video-testimonial', measure: { count: true } },
    projections: [TESTIMONIAL_FACT],
  },
  { ...social('social.posts', 'Social posts published', { count: true }), projections: [POST_FACT] },
  social('social.impressions', 'Impressions', { sum: 'impressions' }),
  social('social.reach', 'Reach', { sum: 'reach' }),
  social('social.engagement', 'Engagement', { sum: 'engagement' }),
  social('social.likes', 'Likes', { sum: 'likes' }),
  social('social.comments', 'Comments', { sum: 'comments' }),
  social('social.shares', 'Shares', { sum: 'shares' }),
  social('social.clicks', 'Clicks', { sum: 'clicks' }),
  { ...competitor('reputation.competitor-readings', 'Competitor readings', { count: true }), projections: [COMPETITOR_FACT] },
  competitor('reputation.competitor-rated-readings', 'Competitor readings with a rating', { count: true }, { rated: 'yes' }),
  competitor('reputation.competitor-rating-points', 'Competitor rating points', { sum: 'rating' }, { rated: 'yes' }),
  formula('reputation.competitor-rating', 'Competitor rating', 'reputation', 'count', ['reputation.competitor-rating-points', 'reputation.competitor-rated-readings'], COMPETITOR_FIELDS, ['readAt']),
  competitor('reputation.competitor-review-points', 'Competitor reviews, summed over readings', { sum: 'reviews' }),
  formula('reputation.competitor-review-count', 'Competitor review count', 'reputation', 'count', ['reputation.competitor-review-points', 'reputation.competitor-readings'], COMPETITOR_FIELDS, ['readAt']),
];
