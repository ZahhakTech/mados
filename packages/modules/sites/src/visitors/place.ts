// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import Bowser from 'bowser';
import ipaddr from 'ipaddr.js';
import { isbot } from 'isbot';
import type { ToolContext } from '@mados/tools';

export interface VisitorPlace {
  address: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  device: 'mobile' | 'tablet' | 'desktop' | 'other';
  browser: string;
  crawler: boolean;
}

const clip = (text: string | null | undefined, max: number): string | null => {
  const t = text?.trim() ?? '';
  return t === '' ? null : t.slice(0, max);
};

export function visitorPlace(context: ToolContext): VisitorPlace {
  const place = context.clientPlace ?? null;
  const agent = context.clientAgent ?? '';
  const parsed = agent === '' ? null : Bowser.parse(agent);
  const type = parsed?.platform.type;
  const device = type === 'mobile' || type === 'tablet' || type === 'desktop' ? type : 'other';
  const country = clip(place?.country, 2)?.toUpperCase() ?? null;
  return {
    address: context.clientAddress ?? null,
    country,
    region: clip(place?.region, 100),
    city: clip(place?.city, 100),
    device,
    browser: clip(parsed?.browser.name, 60) ?? 'Other',
    crawler: agent !== '' && isbot(agent),
  };
}

export function validNetwork(entry: string): boolean {
  const text = entry.trim();
  if (text.includes('/')) {
    try {
      ipaddr.parseCIDR(text);
      return true;
    } catch {
      return false;
    }
  }
  return ipaddr.isValid(text);
}

export function inNetworks(address: string | null, networks: readonly string[]): boolean {
  if (address === null || networks.length === 0 || !ipaddr.isValid(address)) return false;
  let ip = ipaddr.parse(address);
  if (ip.kind() === 'ipv6' && (ip as ipaddr.IPv6).isIPv4MappedAddress()) ip = (ip as ipaddr.IPv6).toIPv4Address();
  for (const entry of networks) {
    try {
      const [range, bits] = entry.includes('/') ? ipaddr.parseCIDR(entry.trim()) : [ipaddr.parse(entry.trim()), entry.includes(':') ? 128 : 32];
      if (range.kind() === ip.kind() && ip.match(range, bits)) return true;
    } catch {
    }
  }
  return false;
}

const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|qwant|startpage|brave)\./;
const SOCIAL = /(^|\.)(facebook|fb|instagram|t\.co|twitter|x\.com|linkedin|lnkd|tiktok|youtube|pinterest|reddit|threads)\b/;
const PAID = /^(cpc|ppc|paid|paidsearch|paid-search|paid_social|paid-social|display|cpm|ads?|banner|retargeting)$/;

export const CLICK_KINDS = ['gclid', 'fbclid', 'msclkid', 'ttclid'] as const;
export type ClickKind = (typeof CLICK_KINDS)[number];
export interface Click {
  id: string;
  kind: ClickKind;
}
export const CLICK_KEPT_MS = 90 * 86_400_000;

export function clickOf(url: URL | string | null | undefined): Click | null {
  let q: URLSearchParams;
  try {
    q = (typeof url === 'string' ? new URL(url) : url ?? null)?.searchParams ?? new URLSearchParams();
  } catch {
    return null;
  }
  for (const kind of CLICK_KINDS) {
    const id = q.get(kind)?.trim() ?? '';
    if (id !== '' && id.length <= 500) return { id, kind };
  }
  return null;
}

export interface Source {
  source: string;
  campaign: string | null;
  referrerHost: string | null;
}

export function sourceOf(pageUrl: URL, referrer: string | undefined): Source {
  const q = pageUrl.searchParams;
  const tag = (name: string) => clip(q.get(name), 200)?.toLowerCase() ?? null;
  const given = clip(q.get('utm_source'), 200);
  const utmSource = given?.toLowerCase() ?? null;
  const medium = tag('utm_medium');
  const campaign = clip(q.get('utm_campaign'), 200);
  let referrerHost: string | null;
  try {
    referrerHost = referrer ? new URL(referrer).hostname.toLowerCase() : null;
  } catch {
    referrerHost = null;
  }
  if (referrerHost === pageUrl.hostname.toLowerCase()) referrerHost = null;
  let source: string;
  if (medium === 'email' || (utmSource !== null && /mail|newsletter/.test(utmSource))) source = 'email';
  else if (medium === 'social' || (utmSource !== null && SOCIAL.test(`${utmSource}.`))) source = 'social';
  else if (given !== null) source = given;
  else if ((medium !== null && PAID.test(medium)) || CLICK_KINDS.some((kind) => q.has(kind))) source = 'paid ads';
  else if (referrerHost !== null && SEARCH.test(referrerHost)) source = 'search';
  else if (referrerHost !== null && SOCIAL.test(referrerHost)) source = 'social';
  else if (referrerHost !== null) source = 'referral';
  else source = 'direct';
  return { source: source.slice(0, 100), campaign, referrerHost };
}

export interface CampaignTouch {
  source: string;
  utm: { source: string | null; medium: string | null; campaign: string | null; term: string | null; content: string | null };
}

export function campaignOf(pageUrl: URL | string | null | undefined, referrer: string | null | undefined): CampaignTouch | null {
  let url: URL;
  try {
    if (pageUrl === null || pageUrl === undefined) return null;
    url = typeof pageUrl === 'string' ? new URL(pageUrl) : pageUrl;
  } catch {
    return null;
  }
  const q = url.searchParams;
  const value = (name: string) => clip(q.get(name), 200);
  const utm = { source: value('utm_source'), medium: value('utm_medium'), campaign: value('utm_campaign'), term: value('utm_term'), content: value('utm_content') };
  if (Object.values(utm).every((v) => v === null) && clickOf(url) === null) return null;
  return { source: sourceOf(url, referrer ?? undefined).source, utm };
}

export function pageOnly(pageUrl: string | null | undefined): string | null {
  if (pageUrl === null || pageUrl === undefined || pageUrl === '') return null;
  try {
    const url = new URL(pageUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

const CAMPAIGN_PARAMS: ReadonlySet<string> = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', ...CLICK_KINDS, 'ps-split']);

export function campaignPage(pageUrl: string | null | undefined): string | null {
  const page = pageOnly(pageUrl);
  if (page === null || pageUrl === null || pageUrl === undefined) return null;
  const kept = new URLSearchParams();
  for (const [name, value] of new URL(pageUrl).searchParams) if (CAMPAIGN_PARAMS.has(name)) kept.append(name, value);
  const query = kept.toString();
  return query === '' ? page : `${page}?${query}`;
}
