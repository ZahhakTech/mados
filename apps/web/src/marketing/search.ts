// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { STATUS_FILTERS } from './types.ts';

export const AFFILIATE_LISTS = ['programs', 'affiliates', 'commissions', 'payouts'] as const;

export type AffiliateList = (typeof AFFILIATE_LISTS)[number];

export const MARKETING_TYPES = ['all', 'social', 'statistics', 'feeds', 'queues', 'templates', 'email', 'email-rss', 'email-stats', 'ad', 'audiences', 'trigger-links', 'affiliates', 'prospecting'] as const;

export type MarketingType = (typeof MARKETING_TYPES)[number];

export const EMAIL_STATUS_FILTERS = ['draft', 'waiting-approval', 'scheduled', 'sending', 'paused', 'sent', 'failed', 'cancelled'] as const;
export type EmailStatusFilter = (typeof EMAIL_STATUS_FILTERS)[number];

export interface MarketingSearch {
  type?: MarketingType;
  view?: 'calendar' | 'list';
  range?: 'month' | 'week';
  date?: string;
  status?: (typeof STATUS_FILTERS)[number];
  account?: string;
  mine?: boolean;
  list?: AffiliateList;
  program?: string;
  state?: string;
  affiliate?: string;
  category?: string;
  city?: string;
  emailStatus?: EmailStatusFilter;
  q?: string;
  folder?: string;
}

const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => (typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined);

export function validateMarketingSearch(search: Record<string, unknown>): MarketingSearch {
  const out: MarketingSearch = {};
  const type = pick(search['type'], MARKETING_TYPES);
  if (type) out.type = type;
  const view = pick(search['view'], ['calendar', 'list'] as const);
  if (view) out.view = view;
  const range = pick(search['range'], ['month', 'week'] as const);
  if (range) out.range = range;
  const date = search['date'];
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) out.date = date;
  const status = pick(search['status'], STATUS_FILTERS);
  if (status) out.status = status;
  const account = search['account'];
  if (typeof account === 'string' && account) out.account = account;
  if (search['mine'] === true || search['mine'] === 'true') out.mine = true;
  const list = pick(search['list'], AFFILIATE_LISTS);
  if (list) out.list = list;
  const emailStatus = pick(search['emailStatus'], EMAIL_STATUS_FILTERS);
  if (emailStatus) out.emailStatus = emailStatus;
  for (const key of ['program', 'state', 'affiliate', 'category', 'city', 'q', 'folder'] as const) {
    const value = search[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

export interface PostSearch {
  day?: string;
}

export function validatePostSearch(search: Record<string, unknown>): PostSearch {
  const day = search['day'];
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? { day } : {};
}

export interface ReviewPageSearch {
  request?: string;
}

export function validateReviewPageSearch(search: Record<string, unknown>): ReviewPageSearch {
  const request = search['request'];
  return typeof request === 'string' && request ? { request } : {};
}
