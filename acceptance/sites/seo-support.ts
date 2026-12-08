// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as PL from '../contracts/platform.ts';
import { Id, contract, z } from '../contracts/shared.ts';
import * as W from '../contracts/wallet.ts';
import { ADMIN, OWNER, done, rest, type Live } from './helpers.ts';

const SeoSettings = z.object({
  robots: z.string(),
  llms: z.string(),
  sitemapUrl: z.string().nullable(),
  llmsTxt: z.boolean(),
  aiCrawlers: z.enum(['allow', 'block']),
  verification: z.object({ google: z.string().nullable(), bing: z.string().nullable() }),
  indexNow: z.boolean(),
});

export const SeoSettingsGet = contract({
  name: 'sites.seo.files.get',
  input: z.object({ projectId: Id }),
  output: SeoSettings,
  errors: { forbidden: 'no view in sites' },
});

export const SeoSettingsUpdate = contract({
  name: 'sites.seo.files.update',
  input: z.object({
    projectId: Id,
    robots: z.string().nullable().optional(),
    llms: z.string().nullable().optional(),
    llmsTxt: z.boolean().optional(),
    aiCrawlers: z.enum(['allow', 'block']).optional(),
    verification: z.object({ google: z.string().nullable().optional(), bing: z.string().nullable().optional() }).optional(),
    indexNow: z.boolean().optional(),
  }),
  output: SeoSettings,
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "robots": a bad line; "aiCrawlers": not allow or block; "verification.google" / ".bing": not a code or its tag' },
});

const PageSeo = z.object({ title: z.string().nullable(), description: z.string().nullable(), canonical: z.string().nullable(), noindex: z.boolean(), nofollow: z.boolean() });

export const PageSeoUpdate = contract({
  name: 'sites.pages.update',
  input: z.object({ projectId: Id, pageId: Id, path: z.string().optional(), seo: PageSeo.partial().optional() }),
  output: z.object({ project: z.object({ id: Id, version: z.number().int() }) }),
  errors: { forbidden: 'no edit in sites', invalid_input: 'fields[].path "seo.canonical": not a full https address; "path": already used' },
});

export const ProjectSeoGet = contract({
  name: 'sites.projects.get',
  input: z.object({ id: Id }),
  output: z.object({ id: Id, version: z.number().int(), pages: z.array(z.object({ id: Id, name: z.string(), path: z.string(), seo: PageSeo })) }),
  errors: { not_found: "another Sub-account's" },
});

export const RedirectsList = contract({
  name: 'sites.redirects.list',
  input: z.object({ projectId: Id }),
  output: z.object({ redirects: z.array(z.object({ from: z.string(), to: z.string(), permanent: z.boolean() })) }),
  errors: { forbidden: 'no view in sites' },
});

export const SeoAudit = contract({
  name: 'sites.seo.audit',
  input: z.object({ projectId: Id, pageId: Id.optional() }),
  output: z.object({ warnings: z.array(z.object({ pageId: Id, kind: z.string(), message: z.string() })) }),
  errors: { forbidden: 'no view in sites', not_found: 'no such project, or no such page in it' },
});

const attr = (tag: string, name: string): string | null => new RegExp(`\\s${name}=["']([^"']*)["']`, 'i').exec(tag)?.[1] ?? null;
const unescape = (value: string): string => value.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export const headOf = (html: string): string => /<head[^>]*>([\s\S]*?)<\/head>/i.exec(html)?.[1] ?? '';

export function metas(html: string, name: string): string[] {
  return [...headOf(html).matchAll(/<meta\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((tag) => (attr(tag, 'name') ?? attr(tag, 'property'))?.toLowerCase() === name.toLowerCase())
    .map((tag) => unescape(attr(tag, 'content') ?? ''));
}

export function canonicals(html: string): string[] {
  return [...headOf(html).matchAll(/<link\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((tag) => (attr(tag, 'rel') ?? '').toLowerCase() === 'canonical')
    .map((tag) => unescape(attr(tag, 'href') ?? ''));
}

export function robotsWords(html: string): string[] {
  return metas(html, 'robots').flatMap((v) => v.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean)).sort();
}

export function jsonLd(html: string): Record<string, unknown>[] {
  return [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].flatMap((m) => {
    const parsed = JSON.parse(m[1] ?? 'null') as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object');
  });
}

const typesOf = (data: Record<string, unknown>): string[] => (Array.isArray(data['@type']) ? (data['@type'] as unknown[]).map(String) : [String(data['@type'] ?? '')]);

export const ofType = (html: string, type: string): Record<string, unknown>[] => jsonLd(html).filter((x) => typesOf(x).includes(type));

export function claimsRatings(html: string): boolean {
  return /"(aggregateRating|review|reviews|ratingValue)"\s*:/.test(JSON.stringify(jsonLd(html)));
}

export function images(html: string): Record<string, string>[] {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  return [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => {
    const out: Record<string, string> = {};
    for (const a of m[0].matchAll(/\s([a-zA-Z-]+)(?:=["']([^"']*)["'])?/g)) out[(a[1] ?? '').toLowerCase()] = unescape(a[2] ?? '');
    return out;
  });
}

export function links(html: string): Record<string, string>[] {
  return [...headOf(html).matchAll(/<link\b[^>]*>/gi)].map((m) => {
    const out: Record<string, string> = {};
    for (const a of m[0].matchAll(/\s([a-zA-Z-]+)(?:=["']([^"']*)["'])?/g)) out[(a[1] ?? '').toLowerCase()] = unescape(a[2] ?? '');
    return out;
  });
}

export const KNOWN_AI_CRAWLERS = ['GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot', 'anthropic-ai', 'Google-Extended', 'PerplexityBot', 'CCBot', 'Bytespider', 'Applebot-Extended', 'meta-externalagent', 'Amazonbot'] as const;
export const SEARCH_CRAWLERS = ['Googlebot', 'Bingbot'] as const;

interface RobotsGroup {
  agents: string[];
  rules: { field: 'allow' | 'disallow'; value: string }[];
}

function groupsOf(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = (m[1] ?? '').toLowerCase();
    const value = (m[2] ?? '').trim();
    if (field === 'user-agent') {
      if (current === null || current.rules.length > 0) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current !== null) current.rules.push({ field, value });
  }
  return groups;
}

export function rulesFor(text: string, agent: string): RobotsGroup['rules'] {
  const groups = groupsOf(text);
  const own = groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  return (own.length > 0 ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
}

export function turnedAway(text: string, agent: string): boolean {
  const rules = rulesFor(text, agent);
  return rules.some((r) => r.field === 'disallow' && r.value === '/') && !rules.some((r) => r.field === 'allow' && r.value === '/');
}

export const INDEXNOW = 'api.indexnow.org';

export interface IndexNowPost {
  host: string;
  key: string;
  keyLocation: string;
  urlList: string[];
}

export function indexNowAnswers(h: Harness, status: number): void {
  h.fakes.http.route(INDEXNOW, [{ status }]);
}

export const heardMark = (h: Harness): number => h.fakes.http.requests.length;

export function indexNowPosts(h: Harness, mark: number, host?: string): IndexNowPost[] {
  return h.fakes.http.requests
    .slice(mark)
    .filter((r) => new URL(r.url).hostname === INDEXNOW)
    .map((r) => JSON.parse(r.body) as IndexNowPost)
    .filter((p) => host === undefined || p.host === host);
}

export const hostOf = (p: { live: Live }): string => new URL(p.live.url).host;

export const ACME_ADDRESS = { lines: ['12 Rue de la République'], city: 'Lyon', postalCode: '69002', country: 'FR' } as const;
export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;

export async function acmeProfile(h: Harness, expect: Expect): Promise<void> {
  await done(expect, rest(h, OWNER, null), A.ClientsUpdate, { id: h.world.subAccount('Acme').id, address: { ...ACME_ADDRESS, lines: [...ACME_ADDRESS.lines] } }, "setting Acme's address");
  await done(expect, rest(h, ADMIN), PL.BusinessHoursSetTool, { hours: { weekly: WEEKDAYS.map((day) => ({ day, windows: [{ opens: '08:00', closes: '18:00' }] })) } }, "setting Acme's business hours");
}

export async function usageCount(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<number> {
  return (await done(expect, rest(h, OWNER, null), W.UsageList, { subAccountId: h.world.subAccount(subAccount).id, limit: 1 }, `reading ${subAccount}'s Wallet usage`)).totals.count;
}
