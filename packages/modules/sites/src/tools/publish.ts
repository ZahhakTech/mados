// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool } from '@mados/record-core';
import type { PropSpec } from '@mados/pages';
import type { TenantDatabase } from '@mados/db';
import { SEND_LIMITED_AGENTS } from '@mados/shared';
import { ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { unpackArchives } from '../render/archive.ts';
import { BuildFailure, buildSite, type BuildResult } from '../render/sandbox.ts';
import { fileFor, type BuiltFile, type RenderPage } from '../render/render.ts';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { componentTypes, contentOf, pageOf, siteOf, type Checked, type Files, type Script, type SiteNode } from '../format.ts';
import { businessData, describesBusiness, indexNowKey, withSiteMeta } from '../seo-site.ts';
import { translatedBody } from '../languages.ts';
import { SITE_PACKAGES } from '../components.ts';
import { LIBRARY } from '../library.ts';
import { Instant, Project } from '../schemas.ts';
import { checked, placeOfProblem, publisher, refuse } from '../save.ts';
import { namesBlocks, withGlobalBlocks } from '../blocks.ts';
import { buildOutside, holdNewCode, mayHoldCode } from '../executables.ts';
import { MODULE, PROJECT_KIND, changeProject, requireProject, stateOf, versionOf, type Live, type ProjectRow } from '../store.ts';
import { consentHead, gatedScriptsHtml, scriptsIn, trackingPurposeProblems } from '../visitors/consent.ts';
import { SITE_TOKEN } from '../visitors/site.ts';
import { withChatWidgets } from './chat-widgets.ts';

export const PREVIEW_SECONDS = 15 * 60;
const REUSE_SECONDS = 10 * 60;

export function previewToken(key: Buffer, id: string): string {
  return createHmac('sha256', key).update(id).digest('hex').slice(0, 48);
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface PublishDeps extends Deps {
  db: Pick<TenantDatabase, 'withTenantClient'>;
  previewDomain: string;
}

async function filesOf(context: ToolContext, row: ProjectRow, version: number | undefined): Promise<{ version: number; files: Files; savedAt: string }> {
  if (version === undefined || version === row.draft_version) return { version: row.draft_version, files: row.files, savedAt: row.saved_at.toISOString() };
  const found = await versionOf(dbOf(context), placeOf(context.tenant), row.id, version);
  if (!found || Object.keys(found.files).length === 0) refuse([{ path: 'version', message: `This project has no version ${version}.` }]);
  return { version: found.version, files: found.files, savedAt: found.saved_at.toISOString() };
}

function structuredData(schema: readonly Record<string, unknown>[] | undefined): string {
  if (!schema || schema.length === 0) return '';
  return `<script type="application/ld+json">${JSON.stringify(schema.length === 1 ? schema[0] : schema).replace(/</g, '\\u003c')}</script>`;
}

function scriptsHtml(scripts: readonly Script[] | undefined, placement: 'head' | 'body'): string {
  return gatedScriptsHtml(scripts, placement);
}

function variantsOf(result: Checked, files: Files, savedAt: string): { language: string; pages: RenderPage[] }[] {
  const site = result.site;
  const languages = [site.languages.default, ...site.languages.others];
  const prefixed = (language: string, path: string) => (language === site.languages.default ? path : path === '/' ? `/${language}/` : `/${language}${path}`);
  return languages.map((language) => ({
    language,
    pages: site.pages.map((entry) => {
      const page = result.pages.get(entry.id) ?? { format: 1 as const, kind: 'web' as const, body: [] };
      const content = language === site.languages.default ? null : contentOf(files, language, entry.id);
      const seo = { ...page.seo, ...content?.seo };
      return {
        id: entry.id,
        name: entry.name,
        path: prefixed(language, entry.path),
        alternates: languages.length > 1 ? languages.map((other) => ({ language: other, path: prefixed(other, entry.path) })) : [],
        savedAt,
        seo: { title: seo.title ?? undefined, description: seo.description ?? undefined, image: seo.image ?? undefined, canonical: seo.canonical ?? undefined, noindex: seo.noindex, nofollow: seo.nofollow },
        code: { css: page.code?.css, head: `${structuredData(page.schema)}${scriptsHtml(page.code?.scripts, 'head')}`, body: scriptsHtml(page.code?.scripts, 'body') },
        body: content?.texts ? translatedBody(page.body, content.texts) : page.body,
      };
    }),
  }));
}

const TYPES: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
};
const typeOf = (path: string) => TYPES[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';

function assetsOf(files: Files): Record<string, BuiltFile> {
  const out: Record<string, BuiltFile> = {};
  const archives: { path: string; bytes: Buffer }[] = [];
  for (const [path, content] of Object.entries(files)) {
    if (!path.startsWith('assets/')) continue;
    const bytes = Buffer.from(content, 'base64');
    if (/\.zip$/i.test(path)) archives.push({ path, bytes });
    else out[path] = { contentType: typeOf(path), body: bytes.toString('base64'), base64: true };
  }
  const unpacked = unpackArchives(archives);
  if (unpacked.problems.length > 0) throw new BuildFailure(`The build was refused before anything ran: ${unpacked.problems.join(' ')}`, null, true);
  for (const file of unpacked.files) out[file.path] = { contentType: typeOf(file.path), body: file.bytes.toString('base64'), base64: true };
  return out;
}

export async function buildProject(deps: Deps, context: ToolContext, row: ProjectRow, files: Files, savedAt: string, options: { preview?: boolean; editing?: boolean } = {}): Promise<BuildResult> {
  const result = checked(files, (problem) => {
    const { file, at } = placeOfProblem(problem);
    return { path: 'id', message: `${file}${at ? ` (${at})` : ''}: ${problem.message}` };
  });
  const assets = assetsOf(files);
  const used = new Set<string>();
  for (const page of result.pages.values()) for (const type of componentTypes(page)) if (type.startsWith('custom/')) used.add(type.slice('custom/'.length));
  const site = result.site;
  const built = await buildSite(deps.codeRuntime, {
    tenant: placeOf(context.tenant).subAccountId,
    files,
    components: result.components,
    used,
    inputs: {
      projectName: row.name,
      type: row.type,
      variants: variantsOf(result, files, savedAt),
      notFound: site.notFound,
      redirects: site.redirects,
      seo: { title: site.seo.title, description: site.seo.description, image: site.seo.image, verification: site.seo.verification, aiCrawlers: site.seo.aiCrawlers, llmsTxt: site.seo.llmsTxt },
      code: { css: [result.styles.css, site.code.css ?? ''].filter(Boolean).join('\n'), head: `${consentHead(row.site_key, `${deps.sitesScheme}://${deps.sitesDomain}/_ps/consent.js`)}${scriptsHtml(site.code.scripts, 'head')}`, body: scriptsHtml(site.code.scripts, 'body') },
      tokens: result.styles.tokens,
      formBase: deps.formBase,
      site: row.site_key,
      fonts: result.styles.fonts,
      ...(options.preview === true ? { annotate: true, preview: true, editing: options.editing === true } : {}),
    },
  });
  const text = (body: string): BuiltFile => ({ contentType: 'text/plain; charset=utf-8', body });
  const seoFiles: Record<string, BuiltFile> = { ...(site.seo.robots === undefined ? {} : { 'robots.txt': text(site.seo.robots) }), ...(site.seo.llms === undefined ? {} : { 'llms.txt': text(site.seo.llms) }) };
  return { ...built, files: { ...assets, ...built.files, ...seoFiles } };
}

function buildRefusal(error: BuildFailure): never {
  refuse([{ path: 'id', message: error.message }]);
}

export function publishingGrant(context: ToolContext): string | null {
  const { kind, id } = context.tenant.principal;
  return context.grantId ?? ((SEND_LIMITED_AGENTS as readonly string[]).includes(kind) ? id : null);
}

function liveOf(context: ToolContext, version: number, buildId: string, now: string): Live {
  return { version, buildId, publishedAt: now, publishedBy: publisher(context), grantId: publishingGrant(context) };
}

async function holdNewCodeOf(deps: Deps, context: ToolContext, builds: readonly { id: string; files: Record<string, BuiltFile> }[]): Promise<void> {
  if (!mayHoldCode(context)) return;
  const place = placeOf(context.tenant);
  const changes: { next: Record<string, BuiltFile>; live: Record<string, BuiltFile> | null }[] = [];
  for (const built of builds) {
    const row = await requireProject(dbOf(context), place, built.id, nowIso(deps));
    const live = row.live === null || row.deleted_at !== null ? null : await one<{ files: Record<string, BuiltFile> }>(dbOf(context), 'SELECT files FROM sites_builds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.live.buildId]);
    changes.push({ next: built.files, live: live?.files ?? null });
  }
  await holdNewCode(context, deps.formBase, changes);
}

const FORM_UPDATE = 'sites.forms.update';

function placedForms(files: Files): string[] {
  const ids = new Set<string>();
  const walk = (nodes: readonly SiteNode[]) => {
    for (const n of nodes) {
      if (n.type === 'form' && typeof n.props?.['formId'] === 'string') ids.add(n.props['formId']);
      if (n.children) walk(n.children);
    }
  };
  for (const entry of siteOf(files).pages) walk(pageOf(files, entry.id)?.body ?? []);
  return [...ids];
}

export function publishTools(deps: PublishDeps): AnyTool[] {
  const out = (row: ProjectRow) => projectOut(deps, row);
  const publishRight = { module: MODULE, action: 'publish' } as const;
  const view = { module: MODULE, action: 'view' } as const;

  const keepBuild = (context: ToolContext, row: ProjectRow, version: number, outcome: { status: 'succeeded' | 'failed' | 'refused'; files?: Record<string, BuiltFile>; error?: string | null; log?: string[] }): string => {
    const place = placeOf(context.tenant);
    const id = uuidv7();
    context.keep(async (tx) => {
      await tx.query(`INSERT INTO sites_builds (sub_account_id, account_id, id, project_id, version, status, files, error, log, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [
        place.subAccountId,
        place.accountId,
        id,
        row.id,
        version,
        outcome.status,
        JSON.stringify(outcome.files ?? {}),
        outcome.error ?? null,
        outcome.log ?? [],
        new Date(deps.now()),
      ]);
    });
    return id;
  };

  const components = recordTool({
    name: 'sites.components.list',
    title: 'List site components',
    description:
      `The components a site page may hold (the library: layout, text, media, buttons, forms, popups, menus) with the props each takes. A prop may take a design token as { token: "colour.primary" }; any component's props may carry breakpoints: { tablet, phone } (props that change at that width) and visibleWhen: { query: { name: value }, devices: [...] }. Give projectId to add the project's own components (placed as "custom/<Name>") and the props each marks as editable. For a high-end design, write your own components (sites.files.write) with the site packages: ${SITE_PACKAGES.join(', ')}, and Tailwind.`,
    input: z.object({ projectId: Id.optional() }),
    output: z.object({ components: z.array(z.object({ type: z.string(), title: z.string(), props: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean(), choices: z.array(z.string()).optional() })), children: z.boolean(), custom: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{}],
    handler: async (input, context) => {
      const prop = (p: Pick<PropSpec, 'name' | 'type' | 'required' | 'choices'>) => ({ name: p.name, type: p.type, required: p.required, ...(p.choices ? { choices: [...p.choices] } : {}) });
      const list = LIBRARY.map((spec) => ({ type: spec.type, title: spec.title, props: spec.props.map(prop), children: spec.children, custom: false }));
      if (input.projectId !== undefined) {
        const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
        for (const info of checked(row.files).components.values()) {
          list.push({ type: `custom/${info.name}`, title: info.name, props: info.editable.map((e) => prop({ name: e.name, type: e.type, required: false, ...(e.choices ? { choices: e.choices } : {}) })), children: true, custom: true });
        }
      }
      return { components: list };
    },
  });

  const buildStart = recordTool({
    name: 'sites.builds.start',
    title: 'Build a project',
    mcp: { core: true },
    askedAs: ['does my site build', 'why does my site not build', 'check my site builds'],
    description:
      "Use this to check that a Site's draft builds, without publishing, and why not: it answers whether the build succeeded, or why it failed (a component that throws is named) or was refused before anything ran. The build sandbox has no secrets, no network and limits on time, memory and output. Publishing builds again.",
    input: z.object({ projectId: Id }),
    output: z.object({ id: Id, status: z.enum(['succeeded', 'failed', 'refused']), error: z.string().nullable(), log: z.array(z.string()), version: z.number().int() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      try {
        const built = await buildProject(deps, context, row, await withGlobalBlocks(dbOf(context), placeOf(context.tenant), row.files), row.saved_at.toISOString());
        const log = [`Built ${Object.keys(built.files).filter((p) => !p.startsWith('_')).length} files from version ${row.draft_version}.`];
        const id = keepBuild(context, row, row.draft_version, { status: 'succeeded', files: built.files, log });
        return { id, status: 'succeeded' as const, error: null, log, version: row.draft_version };
      } catch (error) {
        const refusedBefore = error instanceof ToolError;
        if (!refusedBefore && !(error instanceof BuildFailure)) throw error;
        const message = error instanceof ToolError ? error.message : error.message;
        const status = refusedBefore || (error instanceof BuildFailure && error.before) ? ('refused' as const) : ('failed' as const);
        const id = keepBuild(context, row, row.draft_version, { status, error: message, log: [message] });
        return { id, status, error: message, log: [message], version: row.draft_version };
      }
    },
  });

  const buildList = recordTool({
    name: 'sites.builds.list',
    title: "List a project's builds",
    askedAs: ['build status', 'build log', 'past builds', 'last build', 'build history'],
    description:
      "A Site's builds, newest first: each check (sites.builds.start, kept failed or not) and each publish that went live, the version it built, whether it succeeded, failed or was refused before anything ran, its error and log, and which one is live.",
    input: z.object({ projectId: Id, limit: z.coerce.number().int().min(1).max(50).optional() }),
    output: z.object({ builds: z.array(z.object({ id: Id, version: z.number().int(), status: z.enum(['succeeded', 'failed', 'refused']), error: z.string().nullable(), log: z.array(z.string()), live: z.boolean(), createdAt: z.string() })) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const row = await requireProject(dbOf(context), place, input.projectId, nowIso(deps));
      const found = await dbOf(context).query<{ id: string; version: number; status: 'succeeded' | 'failed' | 'refused'; error: string | null; log: string[]; created_at: Date }>(
        'SELECT id, version, status, error, log, created_at FROM sites_builds WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 ORDER BY created_at DESC LIMIT $4',
        [place.subAccountId, place.accountId, row.id, input.limit ?? 20],
      );
      return { builds: found.rows.map((b) => ({ id: b.id, version: b.version, status: b.status, error: b.error, log: b.log, live: row.live?.buildId === b.id, createdAt: b.created_at.toISOString() })) };
    },
  });

  const onePage = (files: Record<string, BuiltFile>, pageId: string, path: string): Record<string, BuiltFile> => {
    const own = fileFor(path);
    const meta = JSON.parse(files['_site.json']?.body ?? '{"pages":[]}') as { pages: { id: string }[] };
    const out: Record<string, BuiltFile> = {};
    for (const [name, file] of Object.entries(files)) {
      const page = name.endsWith('.html') || file.contentType.startsWith('text/html');
      if (name === own || (!page && name !== '_site.json')) out[name] = file;
    }
    out['_site.json'] = { contentType: 'application/json', body: JSON.stringify({ ...meta, pages: meta.pages.filter((p) => p.id === pageId), redirects: [], only: pageId }) };
    return out;
  };

  const preview = recordTool({
    name: 'sites.previews.create',
    title: 'Preview a project',
    mcp: { core: true },
    description:
      'Use this to get a link that shows a Site\'s draft (or a saved version) for 15 minutes, to check it before publishing. Builds the draft (or a saved version of it: version) in the build sandbox and gives a link that shows it (a page of it, in a language) for 15 minutes on a host of its own under the preview domain, which holds no app session and shares no cookies with the app. With pageOnly, the link shows that page alone: every other page of the project answers not found on its host (a member page opened by a Member). Its scripts run sandboxed, without an origin of their own; it is never indexed and its robots rules block every crawler.',
    input: z.object({ projectId: Id, pageId: Id.optional(), language: z.string().optional(), version: z.number().int().positive().optional(), pageOnly: z.boolean().optional() }),
    output: z.object({ id: Id, url: z.url(), expiresAt: Instant }),
    tables: [],
    actionClass: 'read',
    permission: view,
    limitedObject: (input: { projectId: string }) => input.projectId,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const target = await filesOf(context, row, input.version);
      const pathOf = (files: Record<string, BuiltFile>) => {
        const meta = JSON.parse(files['_site.json']?.body ?? '{"pages":[]}') as { pages: { id: string; path: string; language: string }[] };
        if (input.pageId === undefined && input.language === undefined) return '/';
        const found = meta.pages.find((p) => (input.pageId === undefined || p.id === input.pageId) && (input.language === undefined || p.language === input.language));
        if (!found) refuse([{ path: input.pageId === undefined ? 'language' : 'pageId', message: input.pageId === undefined ? `This project has no language ${input.language ?? ''}.` : 'This project has no such page.' }]);
        return found.path;
      };
      const only = input.pageOnly === true ? (input.pageId ?? null) : null;
      if (input.pageOnly === true && only === null) refuse([{ path: 'pageOnly', message: 'Name the page (pageId) the link shows alone.' }]);
      const principal = `${context.tenant.principal.kind}:${context.tenant.principal.id}`;
      const reuse = await one<{ id: string; expires_at: Date; files: Record<string, BuiltFile> }>(
        db,
        `SELECT id, expires_at, files FROM sites_previews WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version = $4 AND principal = $5
           AND expires_at > $6 AND ((files->'_site.json'->>'body')::jsonb->>'only') IS NOT DISTINCT FROM $7 ORDER BY expires_at DESC LIMIT 1`,
        [place.subAccountId, place.accountId, row.id, target.version, principal, new Date(deps.now() + REUSE_SECONDS * 1000), only],
      );
      const linkTo = (token: string, path: string) => (only === null ? `${deps.sitesScheme}://${token}.${deps.previewDomain}${path}` : `${deps.sitesScheme}://${row.site_key}.${deps.sitesDomain}/_ps/member/${token}${path}`);
      if (reuse && !namesBlocks(target.files)) return { id: reuse.id, url: linkTo(previewToken(deps.previewKey, reuse.id), pathOf(reuse.files)), expiresAt: reuse.expires_at.toISOString() };
      let built: BuildResult;
      try {
        built = await buildProject(deps, context, row, await withGlobalBlocks(db, place, target.files), target.savedAt, only === null ? { preview: true, editing: true } : {});
      } catch (error) {
        if (error instanceof BuildFailure) buildRefusal(error);
        throw error;
      }
      const path = pathOf(built.files);
      const files = only === null ? built.files : onePage(built.files, only, path);
      const id = uuidv7();
      const token = previewToken(deps.previewKey, id);
      const expiresAt = new Date(deps.now() + PREVIEW_SECONDS * 1000);
      context.keep(async (tx) => {
        await tx.query(
          `INSERT INTO sites_previews (sub_account_id, account_id, id, token_hash, project_id, version, principal, files, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [place.subAccountId, place.accountId, id, hashToken(token), row.id, target.version, principal, JSON.stringify(files), expiresAt, new Date(deps.now())],
        );
      });
      return { id, url: linkTo(token, path), expiresAt: expiresAt.toISOString() };
    },
  });

  const withLiveSeo = async (context: ToolContext, built: { id: string; files: Record<string, BuiltFile>; source: Files; type: string }): Promise<Record<string, BuiltFile>> => {
    const site = siteOf(built.source);
    const extra: Record<string, unknown> = {};
    if (site.seo.indexNow !== false) extra['indexNowKey'] = indexNowKey(deps.previewKey, built.id);
    const own = site.pages.some((entry) => describesBusiness(pageOf(built.source, entry.id)?.schema));
    const subAccountId = placeOf(context.tenant).subAccountId;
    if (!own && ['website', 'funnel', 'store', 'blog', 'webinar'].includes(built.type)) {
      const client = await context.tools.call('clients.get', { id: subAccountId });
      const hours = client.ok ? await context.tools.call('settings.business-hours.get', {}) : null;
      const business = client.ok ? businessData(client.data as Parameters<typeof businessData>[0], hours?.ok ? (hours.data as Parameters<typeof businessData>[1]) : null) : null;
      if (business) extra['business'] = business;
    }
    return withSiteMeta(built.files, extra);
  };

  const Ids = z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Id).max(100));

  const publish = recordTool({
    name: 'sites.projects.publish',
    title: 'Publish projects',
    mcp: { core: true },
    askedAs: ['publish my site', 'publish my website', 'make my site live'],
    description:
      "Use this to put a Site's draft (or the version named) live on its addresses. It builds it in the build sandbox (no secrets, no network, limits on time, memory and output) and serves it on the project's addresses, which share no cookies with the app; ids republishes several projects in one step. The live site keeps its version while the draft changes. A failed build names the component or file and its error and leaves the live site as it was. A site an agent publishes keeps that agent's Grant, with its Send limit and spending cap, until a person publishes it again.",
    input: z.object({ id: Id.optional(), ids: Ids.optional(), version: z.number().int().positive().optional() }),
    output: z.object({ projects: z.array(Project), build: z.object({ id: Id, status: z.enum(['succeeded', 'failed']), error: z.string().nullable() }).nullable(), notes: z.array(z.string()) }),
    tables: ['sites_projects', 'sites_builds'],
    actionClass: 'reversible',
    limitedObject: (input: { id?: string | undefined; ids?: readonly string[] | undefined }) => (input.ids?.length ? null : (input.id ?? null)),
    permission: publishRight,
    includes: ['send-limits.check', 'clients.get', 'settings.business-hours.get', FORM_UPDATE],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const ids = [...new Set([...(input.id ? [input.id] : []), ...(input.ids ?? [])])];
      if (ids.length === 0) refuse([{ path: 'id', message: 'Name the project to publish (id), or several (ids).' }]);
      if (ids.length > 1 && input.version !== undefined) refuse([{ path: 'version', message: 'A version names one project: publish several without it.' }]);
      const place = placeOf(context.tenant);
      const targets: { first: ProjectRow; version: number; files: Files; savedAt: string }[] = [];
      for (const id of ids) {
        const first = await requireProject(dbOf(context), place, id, nowIso(deps));
        const target = await filesOf(context, first, input.version);
        targets.push({ first, version: target.version, files: await withGlobalBlocks(dbOf(context), place, target.files), savedAt: target.savedAt });
      }
      const unnamed = [...new Set(targets.flatMap((t) => trackingPurposeProblems(scriptsIn(t.files))))];
      if (unnamed.length > 0) refuse([{ path: 'id', message: `Every tracking script needs a purpose before it can be published (necessary, preferences, analytics or marketing): set one for ${unnamed.map((n) => `"${n}"`).join(', ')}.` }]);
      const builds: { id: string; version: number; files: Record<string, BuiltFile>; source: Files; type: string }[] = [];
      try {
        await buildOutside(context, async () => {
          for (const target of targets) {
            const built = await buildProject(deps, context, target.first, target.files, target.savedAt);
            builds.push({ id: target.first.id, version: target.version, files: built.files, source: target.files, type: target.first.type });
          }
        });
      } catch (error) {
        if (error instanceof BuildFailure) buildRefusal(error);
        throw error;
      }
      for (const built of builds) built.files = await withChatWidgets(deps, dbOf(context), place, built.id, built.files);
      for (const built of builds) built.files = await withLiveSeo(context, built);
      await holdNewCodeOf(deps, context, builds);
      const db = dbOf(context);
      const now = nowIso(deps);
      const answered: ProjectRow[] = [];
      let lastBuild: string | null = null;
      let changedAny = false;
      for (const built of builds) {
        const row = await requireProject(db, place, built.id, now, { lock: true });
        const live = liveOf(context, built.version, '', now);
        if (row.live !== null && row.live.version === built.version && row.live.publishedBy.kind === live.publishedBy.kind && row.live.publishedBy.id === live.publishedBy.id && row.live.grantId === live.grantId) {
          const current = await one<{ files: Record<string, BuiltFile> }>(db, 'SELECT files FROM sites_builds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.live.buildId]);
          if (current && sameValue(current.files, built.files)) {
            answered.push(row);
            lastBuild = row.live.buildId;
            continue;
          }
        }
        const buildId = uuidv7();
        await db.query(`INSERT INTO sites_builds (sub_account_id, account_id, id, project_id, version, status, files, created_at) VALUES ($1, $2, $3, $4, $5, 'succeeded', $6, $7)`, [
          place.subAccountId,
          place.accountId,
          buildId,
          row.id,
          built.version,
          JSON.stringify(built.files),
          now,
        ]);
        context.activity.event({ type: 'sites.project.published', schemaVersion: 1, recordKind: PROJECT_KIND, recordId: row.id, data: { projectId: row.id, version: built.version, buildId } });
        await addPublicToken(db, { kind: SITE_TOKEN, value: row.site_key });
        answered.push(await changeProject(context, db, place, row, { ...stateOf(row), live: { ...live, buildId } }, now));
        lastBuild = buildId;
        changedAny = true;
      }
      const notes: string[] = [];
      for (const formId of [...new Set(builds.flatMap((b) => placedForms(b.source)))]) {
        const form = await one<{ name: string; open: boolean; published: boolean }>(db, 'SELECT name, open, live IS NOT NULL AS published FROM sites_forms WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, formId]);
        if (!form || form.published || !form.open) continue;
        const made = await context.tools.call(FORM_UPDATE, { id: formId, publish: true });
        notes.push(made.ok ? `The form "${form.name}" was published with the page.` : `The form "${form.name}" is not published, so visitors see it closed: ${made.error.message} Fix it, then publish it with sites.forms.update (publish: true).`);
      }
      const answer = { projects: answered.map(out), build: lastBuild === null ? null : { id: lastBuild, status: 'succeeded' as const, error: null }, notes };
      return changedAny || context.activity.recorded ? answer : kept(context, answer);
    },
  });

  const unpublish = recordTool({
    name: 'sites.projects.unpublish',
    title: 'Unpublish a project',
    description: 'Takes a project offline: its addresses answer not found at once. The draft and its versions stay; publishing again serves the same addresses. A project that is not live stays as it is.',
    input: z.object({ id: Id }),
    output: Project,
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: publishRight,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.id, now, { lock: true });
      if (row.live === null) return kept(context, out(row));
      context.activity.event({ type: 'sites.project.unpublished', schemaVersion: 1, data: { projectId: row.id } });
      return out(await changeProject(context, db, place, row, { ...stateOf(row), live: null }, now));
    },
  });

  const endPreviews = recordTool({
    name: 'sites.projects.end-previews',
    title: "End a project's preview links",
    description:
      "Ends every preview link of a project at once, whoever made it: their hosts answer not found from now on (a page taken off a portal, a draft that must stop showing). Anyone who still needs one makes a new one. Ending links cannot be undone; a project with none live stays as it is.",
    input: z.object({ projectId: Id }),
    output: z.object({ projectId: Id, ended: z.number().int() }),
    tables: ['sites_previews'],
    actionClass: 'irreversible',
    undo: { none: 'An ended preview link stays ended; make a new preview instead.', leaves: ['sites-preview'] },
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now);
      const ended = await db.query(`UPDATE sites_previews SET expires_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND expires_at > $4`, [place.subAccountId, place.accountId, row.id, now]);
      const count = ended.rowCount ?? 0;
      if (count === 0) return kept(context, { projectId: row.id, ended: 0 });
      context.activity.event({ type: 'sites.previews.ended', schemaVersion: 1, data: { projectId: row.id, ended: count } });
      return { projectId: row.id, ended: count };
    },
  });

  return [components, buildStart, buildList, preview, publish, unpublish, endPreviews];
}
