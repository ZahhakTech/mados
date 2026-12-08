// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { reachOut, type Network } from '@mados/code-runtime';
import { EXAMPLE_ID, Id, dbOf, notFound, one, placeOf, recordTool } from '@mados/record-core';
import { EventJobInput, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { nowIso, siteUrl, type Deps } from '../deps.ts';
import { SITE_FILE, VERIFICATION_CODE, pageOf, siteOf, writeJson, type Files, type SiteFile } from '../format.ts';
import { placeOfProblem, saveFiles } from '../save.ts';
import { MAX_LLMS, MAX_ROBOTS, defaultLlms, defaultRobots } from '../seo-files.ts';
import { MODULE, PROJECT_KIND, requireProject, type ProjectRow } from '../store.ts';
import { WARNING_KINDS, pageWarnings } from '../warnings.ts';

export const PUBLISHED = 'sites.project.published';
const INDEXNOW_HOST = 'api.indexnow.org';

const Out = z.object({
  robots: z.string(),
  llms: z.string(),
  sitemapUrl: z.string().nullable(),
  llmsTxt: z.boolean(),
  aiCrawlers: z.enum(['allow', 'block']),
  verification: z.object({ google: z.string().nullable(), bing: z.string().nullable() }),
  indexNow: z.boolean(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
});

const Code = z
  .string()
  .trim()
  .max(500)
  .transform((value) => /content\s*=\s*["']([^"']*)["']/i.exec(value)?.[1]?.trim() ?? value)
  .refine((value) => VERIFICATION_CODE.test(value), { message: 'Paste the verification code, or the whole <meta> tag the search engine gives, such as <meta name="google-site-verification" content="...">.' });

const Picture = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => /^https:\/\/\S+$/.test(value) || /^\/assets\/\S+$/.test(value), { message: 'Give a full https address of the picture, or one of the site\'s files such as /assets/share.jpg.' });

export function seoTools(deps: Deps & { network: Network }): AnyTool[] {
  const filesOut = (row: ProjectRow): z.input<typeof Out> => {
    const site = siteOf(row.files);
    const live = row.live !== null && row.deleted_at === null;
    const origin = (row.domain === null ? siteUrl(deps, row.site_key) : `${deps.sitesScheme}://${row.domain}/`).replace(/\/$/, '');
    const sitemapUrl = live ? `${origin}/sitemap.xml` : null;
    const pages = site.pages.map((entry) => {
      const page = pageOf(row.files, entry.id);
      return { title: page?.seo?.title ?? entry.name, path: entry.path, noindex: page?.seo?.noindex === true };
    });
    return {
      robots: site.seo.robots ?? defaultRobots(sitemapUrl),
      llms: site.seo.llms ?? defaultLlms(site.seo.title ?? row.name, site.seo.description, pages, origin),
      sitemapUrl,
      llmsTxt: site.seo.llmsTxt !== false,
      aiCrawlers: site.seo.aiCrawlers ?? 'allow',
      verification: { google: site.seo.verification?.google ?? null, bing: site.seo.verification?.bing ?? null },
      indexNow: site.seo.indexNow !== false,
      title: site.seo.title ?? null,
      description: site.seo.description ?? null,
      image: site.seo.image ?? null,
    };
  };

  const get = recordTool({
    name: 'sites.seo.files.get',
    title: "Read a site's search settings",
    description:
      "A site's search settings: its robots rules and llms.txt (the summary for AI crawlers) as written or, where none was, the defaults its host serves (every crawler allowed with the sitemap named; its indexable pages listed), whether it serves an llms.txt, whether AI crawlers are turned away, its default title, description and sharing picture, its search engines' verification codes and whether IndexNow hears of each publish. sitemapUrl is the published sitemap, which lists the indexable pages, blog posts and products with when each last changed (null before the first publish).",
    input: z.object({ projectId: Id }),
    output: Out,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => filesOut(await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps))),
  });

  const update = recordTool({
    name: 'sites.seo.files.update',
    title: "Change a site's search settings",
    description:
      "Changes a site's search settings in the draft as a new version (undo brings the old ones back); they go live with the next publish. robots and llms take the files' text (null goes back to the default); each robots line is a field (User-agent, Allow, Disallow, Sitemap or Crawl-delay), a colon and its value, a comment starting with #, or blank, and a refusal names every line that is not. llmsTxt false serves no llms.txt; aiCrawlers block turns away the AI crawlers (GPTBot, ClaudeBot, Google-Extended, PerplexityBot and the like) but not search engines. title is added after each page's name in its title, description stands in for a page with none, and image is the sharing picture of a page with none. verification takes Google Search Console's or Bing Webmaster Tools' code (or the whole <meta> tag), put on every page; indexNow false keeps the site's addresses from IndexNow. Preview hosts block every crawler whatever these say.",
    input: z.object({
      projectId: Id,
      robots: z.string().max(MAX_ROBOTS).nullable().optional(),
      llms: z.string().max(MAX_LLMS).nullable().optional(),
      llmsTxt: z.boolean().optional(),
      aiCrawlers: z.enum(['allow', 'block']).optional(),
      verification: z.object({ google: Code.nullable().optional(), bing: Code.nullable().optional() }).optional(),
      indexNow: z.boolean().optional(),
      title: z.string().trim().max(120).nullable().optional(),
      description: z.string().trim().max(1000).nullable().optional(),
      image: Picture.nullable().optional(),
    }),
    output: Out,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, robots: 'User-agent: *\nDisallow: /private\n' }, { projectId: EXAMPLE_ID, aiCrawlers: 'block', verification: { google: 'p4Kq9Xv2Lm7Rt8Ws1Yz0Ab3Cd6Ef5Gh' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      const seo: SiteFile['seo'] = { ...site.seo };
      const set = <K extends 'robots' | 'llms' | 'title' | 'description' | 'image'>(key: K, value: string | null | undefined) => {
        if (value === null || value === '') delete seo[key];
        else if (value !== undefined) seo[key] = value;
      };
      set('robots', input.robots);
      set('llms', input.llms);
      set('title', input.title);
      set('description', input.description);
      set('image', input.image);
      if (input.llmsTxt !== undefined) seo.llmsTxt = input.llmsTxt;
      if (input.aiCrawlers !== undefined) seo.aiCrawlers = input.aiCrawlers;
      if (input.indexNow !== undefined) seo.indexNow = input.indexNow;
      if (input.verification !== undefined) {
        const codes = { ...seo.verification };
        for (const engine of ['google', 'bing'] as const) {
          const value = input.verification[engine];
          if (value === null) delete codes[engine];
          else if (value !== undefined) codes[engine] = value;
        }
        if (Object.keys(codes).length === 0) delete seo.verification;
        else seo.verification = codes;
      }
      const files: Files = { ...row.files, [SITE_FILE]: writeJson({ ...site, seo }) };
      const saved = await saveFiles(context, db, place, row, files, now, {
        summary: 'Changed the search settings',
        map: (problem) => {
          const { at } = placeOfProblem(problem);
          return at === 'seo.robots' ? { path: 'robots', message: problem.message } : at === 'seo.llms' ? { path: 'llms', message: problem.message } : problem;
        },
      });
      return filesOut(saved);
    },
  });

  const audit = recordTool({
    name: 'sites.seo.audit',
    title: "Check a site's pages for search engines",
    description:
      "What the SEO panel warns about a project's draft, page by page; none blocks a publish: a missing title or description, one longer than search results show, a title two pages share, no main heading or more than one, a picture with no description, a link to an address the site does not have or a place the page does not hold, a page not yet translated into one of the site's languages. pageId keeps to one page.",
    input: z.object({ projectId: Id, pageId: Id.optional() }),
    output: z.object({ warnings: z.array(z.object({ pageId: Id, kind: z.enum(WARNING_KINDS), message: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      if (input.pageId !== undefined && !siteOf(row.files).pages.some((p) => p.id === input.pageId)) throw notFound();
      const warnings = pageWarnings(row.files);
      return { warnings: input.pageId === undefined ? warnings : warnings.filter((w) => w.pageId === input.pageId) };
    },
  });

  const indexNow = recordTool({
    name: 'sites.seo.indexnow.send',
    title: "Tell search engines a site's pages changed",
    description:
      "The platform's own job: once a project is published, sends its indexable pages' addresses on its main domain to IndexNow (Bing and the other search engines that take it), which checks the site's key at /<key>.txt. A site with IndexNow off, or an install not serving sites over https, sends nothing.",
    input: EventJobInput,
    output: z.object({ sent: z.number().int() }),
    tables: [],
    actionClass: 'read',
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [PUBLISHED],
    examples: [{ eventId: EXAMPLE_ID, type: PUBLISHED, recordKind: PROJECT_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null || deps.sitesScheme !== 'https') return { sent: 0 };
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.recordId, nowIso(deps)).catch(() => null);
      if (!row || row.live === null) return { sent: 0 };
      const built = await one<{ meta: string | null }>(db, `SELECT files->'_site.json'->>'body' AS meta FROM sites_builds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, row.live.buildId]);
      let meta: { indexNowKey?: string; pages?: { path: string; noindex: boolean }[] } = {};
      try {
        meta = JSON.parse(built?.meta ?? '{}') as typeof meta;
      } catch {
        return { sent: 0 };
      }
      const key = meta.indexNowKey;
      const host = row.domain ?? `${row.site_key}.${deps.sitesDomain}`;
      const urls = (meta.pages ?? []).filter((p) => !p.noindex).map((p) => `https://${host}${p.path}`).slice(0, 10_000);
      if (key === undefined || urls.length === 0) return { sent: 0 };
      return { sent: await context.outside(() => sendIndexNow(deps.network, host, key, urls), { again: 'reads' }) };
    },
  });

  return [get, update, audit, indexNow];
}

async function sendIndexNow(network: Network, host: string, key: string, urls: readonly string[]): Promise<number> {
  try {
    const answer = await reachOut(
      { network, allowHosts: new Set([INDEXNOW_HOST]), blocked: [], maxResponseBytes: 64_000, signal: AbortSignal.timeout(15_000) },
      { url: `https://${INDEXNOW_HOST}/indexnow`, method: 'POST', headers: [['content-type', 'application/json; charset=utf-8']], body: new TextEncoder().encode(JSON.stringify({ host, key, keyLocation: `https://${host}/${key}.txt`, urlList: urls })) },
    );
    return answer.status < 300 ? urls.length : 0;
  } catch {
    return 0;
  }
}
