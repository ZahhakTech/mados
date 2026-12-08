// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, kept, listKey, notFound, one, parseCsv, placeOf, readCursor, recordTool, rows, writeCursor, type Place } from '@mados/record-core';
import { queryBoolean, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, siteUrl, type Deps } from '../deps.ts';
import { httpsProblem, siteOf, type SiteNode } from '../format.ts';
import { importPage, type Network } from '../import.ts';
import { buildSite } from '../render/sandbox.ts';
import { Document, Instant } from '../schemas.ts';
import { DRAFT, bodyOf, costOf, draftJson, draftedPage, holdRun, pageSchema, releaseRun } from '../ai-draft.ts';
import { buildOutside, holdNewCode } from '../executables.ts';
import { checked, refuse } from '../save.ts';
import { MODULE, requireProject, setSettings, type ProjectRow } from '../store.ts';

export const POST_KIND = 'sites-post';

export interface PostDraft {
  document: { format: number; kind: 'web'; body: SiteNode[] };
  categories: string[];
  author: string | null;
  description: string | null;
  image: string | null;
  canonical: string | null;
  noindex: boolean;
}

export interface PostLive {
  html: string;
  title: string;
  slug: string;
  categories: string[];
  description: string | null;
  image: string | null;
  noindex: boolean;
  draft: PostDraft;
}

export interface PostState {
  projectId: string;
  title: string;
  slug: string;
  status: 'draft' | 'scheduled' | 'published';
  draft: PostDraft;
  live: PostLive | null;
  scheduledFor: string | null;
  publishedAt: string | null;
  oldSlugs: string[];
  deletedAt: string | null;
}

interface PostRow {
  id: string;
  project_id: string;
  title: string;
  slug: string;
  status: PostState['status'];
  draft: PostDraft;
  live: PostLive | null;
  scheduled_for: Date | null;
  published_at: Date | null;
  old_slugs: string[];
  row_version: string;
  updated_at: Date;
  deleted_at: Date | null;
}

const SELECT = 'SELECT id, project_id, title, slug, status, draft, live, scheduled_for, published_at, old_slugs, version::text AS row_version, updated_at, deleted_at FROM sites_posts';

const stateOf = (row: PostRow): PostState => ({
  projectId: row.project_id,
  title: row.title,
  slug: row.slug,
  status: row.status,
  draft: row.draft,
  live: row.live,
  scheduledFor: row.scheduled_for?.toISOString() ?? null,
  publishedAt: row.published_at?.toISOString() ?? null,
  oldSlugs: row.old_slugs,
  deletedAt: row.deleted_at?.toISOString() ?? null,
});

async function writePost(db: ClientBase, place: Place, id: string, state: PostState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE sites_posts SET title = $4, slug = $5, status = $6, draft = $7, live = $8, scheduled_for = $9, published_at = $10, old_slugs = $11, deleted_at = $12,
       updated_at = greatest($13::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.title, state.slug, state.status, JSON.stringify(state.draft), state.live === null ? null : JSON.stringify(state.live), state.scheduledFor, state.publishedAt, state.oldSlugs, state.deletedAt, now],
  );
  if (!row) throw new Error(`post ${id} vanished during the call`);
  return Number(row.version);
}

export const postUndoTargets = {
  [POST_KIND]: {
    async lockVersion(db: ClientBase, place: Place, id: string) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_posts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db: ClientBase, place: Place, id: string, state: unknown) {
      const at = (await one<{ now: Date }>(db, 'SELECT now() AS now'))?.now.toISOString() ?? '';
      const current = await one<PostRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
      if (!current) throw new Error(`post ${id} is gone`);
      const next: PostState = state === null ? { ...stateOf(current), deletedAt: at } : (state as PostState);
      return { version: await writePost(db, place, id, next, at) };
    },
  },
};


const PostOut = z.object({
  id: Id,
  projectId: Id,
  title: z.string(),
  slug: z.string(),
  status: z.enum(['draft', 'scheduled', 'published']),
  changed: z.boolean(),
  categories: z.array(z.string()),
  author: z.string().nullable(),
  description: z.string().nullable(),
  image: z.string().nullable(),
  canonical: z.string().nullable(),
  noindex: z.boolean(),
  document: Document,
  scheduledFor: Instant.nullable(),
  publishedAt: Instant.nullable(),
  updatedAt: Instant,
  url: z.string().nullable(),
  checks: z.array(z.object({ kind: z.string(), message: z.string() })),
});

const PostItem = PostOut.omit({ document: true, description: true, image: true, canonical: true, noindex: true, checks: true }).extend({ deletedAt: Instant.nullable() });

export function slugOf(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'post';
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/;

function effective(row: Pick<PostRow, 'status' | 'scheduled_for' | 'published_at'>, now: number): { status: PostState['status']; publishedAt: string | null } {
  if (row.status === 'scheduled' && row.scheduled_for !== null && row.scheduled_for.getTime() <= now) return { status: 'published', publishedAt: row.scheduled_for.toISOString() };
  return { status: row.status, publishedAt: row.published_at?.toISOString() ?? null };
}

function postChecks(row: Pick<PostRow, 'title' | 'draft'>): { kind: string; message: string }[] {
  const out: { kind: string; message: string }[] = [];
  if (!row.draft.description?.trim()) out.push({ kind: 'no-description', message: 'This post has no description: search results and link previews show one.' });
  if (!row.draft.image?.trim()) out.push({ kind: 'no-image', message: 'This post has no social image for link previews.' });
  if (row.title.length > 70) out.push({ kind: 'long-title', message: 'The title is longer than search results show (about 70 characters).' });
  return out;
}

export function blogTools(deps: Deps & { network: Network }): AnyTool[] {
  const blogUrl = (project: Pick<ProjectRow, 'site_key' | 'domain'>) => (project.domain !== null ? `https://${project.domain}/` : siteUrl(deps, project.site_key));
  const out = (row: PostRow, project: Pick<ProjectRow, 'site_key' | 'domain'>): z.input<typeof PostOut> => {
    const now = effective(row, deps.now());
    const live = row.live;
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      slug: row.slug,
      status: now.status,
      changed: live === null || !sameValue(live.draft, row.draft) || live.title !== row.title || live.slug !== row.slug,
      categories: row.draft.categories,
      author: row.draft.author,
      description: row.draft.description,
      image: row.draft.image,
      canonical: row.draft.canonical,
      noindex: row.draft.noindex,
      document: row.draft.document,
      scheduledFor: row.scheduled_for?.toISOString() ?? null,
      publishedAt: now.publishedAt,
      updatedAt: row.updated_at.toISOString(),
      url: live === null ? null : `${blogUrl(project)}blog/${live.slug}`,
      checks: postChecks(row),
    };
  };
  const load = async (db: ClientBase, place: Place, id: string, options: { lock?: boolean; trash?: boolean } = {}): Promise<PostRow> => {
    const row = await one<PostRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${options.trash ? '' : 'AND deleted_at IS NULL'} ${options.lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);
    if (!row) throw notFound();
    return row;
  };
  const blogOf = async (db: ClientBase, place: Place, projectId: string): Promise<ProjectRow> => {
    const project = await requireProject(db, place, projectId, nowIso(deps));
    if (project.type !== 'blog') refuse([{ path: 'projectId', message: `${project.name} is a ${project.type}, not a blog.` }]);
    return project;
  };
  const slugTaken = async (db: ClientBase, place: Place, projectId: string, slug: string, except: string | null) =>
    (await one<{ id: string }>(db, 'SELECT id FROM sites_posts WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND slug = $4 AND deleted_at IS NULL AND ($5::uuid IS NULL OR id <> $5)', [place.subAccountId, place.accountId, projectId, slug, except])) !== undefined;
  const freeSlug = async (db: ClientBase, place: Place, projectId: string, base: string) => {
    let slug = base;
    for (let n = 2; await slugTaken(db, place, projectId, slug, null); n++) slug = `${base}-${n}`;
    return slug;
  };
  const insert = async (context: ToolContext, db: ClientBase, place: Place, project: ProjectRow, title: string, draft: PostDraft, slug: string): Promise<PostRow> => {
    const id = uuidv7();
    const now = nowIso(deps);
    const state: PostState = { projectId: project.id, title, slug, status: 'draft', draft, live: null, scheduledFor: null, publishedAt: null, oldSlugs: [], deletedAt: null };
    await db.query(`INSERT INTO sites_posts (sub_account_id, account_id, id, project_id, title, slug, status, draft, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8, $8)`, [
      place.subAccountId,
      place.accountId,
      id,
      project.id,
      title,
      slug,
      JSON.stringify(draft),
      now,
    ]);
    changed(context, POST_KIND, id, null, { value: state, version: 1 });
    return load(db, place, id);
  };
  const change = async (context: ToolContext, db: ClientBase, place: Place, row: PostRow, next: PostState): Promise<PostRow> => {
    const version = await writePost(db, place, row.id, next, nowIso(deps));
    changed(context, POST_KIND, row.id, { value: stateOf(row), version: Number(row.row_version) }, { value: next, version });
    return load(db, place, row.id, { trash: true });
  };
  const draftProblems = (draft: Partial<PostDraft>): { path: string; message: string }[] => {
    const problems: { path: string; message: string }[] = [];
    if (draft.canonical) {
      const problem = httpsProblem(draft.canonical);
      if (problem) problems.push({ path: 'canonical', message: `The canonical address must be a full https address: ${problem}` });
    }
    return problems;
  };

  const render = async (context: ToolContext, project: ProjectRow, row: PostRow, publishedAt: string): Promise<string> => {
    const result = checked(project.files);
    const draft = row.draft;
    const article = {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: row.title,
      ...(draft.author ? { author: { '@type': 'Person', name: draft.author } } : {}),
      datePublished: publishedAt,
      dateModified: nowIso(deps),
      ...(draft.description ? { description: draft.description } : {}),
      ...(draft.image ? { image: draft.image } : {}),
    };
    const head = `<script type="application/ld+json">${JSON.stringify(article).replace(/</g, '\\u003c')}</script>`;
    const byline = [draft.author ? `By ${draft.author}` : '', new Date(Date.parse(publishedAt)).toISOString().slice(0, 10)].filter(Boolean).join(' · ');
    const headings = draft.document.body.flatMap(function walk(node: SiteNode): string[] {
      return [...(node.type === 'heading' && typeof node.props?.['text'] === 'string' && Number(node.props['level'] ?? 1) > 1 ? [node.props['text']] : []), ...(node.children ?? []).flatMap(walk)];
    });
    const body: SiteNode[] = [
      { type: 'section', children: [{ type: 'heading', props: { text: row.title, level: 1 } }, { type: 'text', props: { text: byline } }, ...(headings.length > 1 ? [{ type: 'menu', props: { links: headings.map((label) => ({ label, href: `#${slugOf(label)}` })) } }] : [])] },
      ...draft.document.body,
    ];
    const site = siteOf(project.files);
    const used = new Set<string>();
    const walk = (nodes: readonly SiteNode[]) => {
      for (const node of nodes) {
        if (node.type.startsWith('custom/')) used.add(node.type.slice('custom/'.length));
        if (node.children) walk(node.children);
      }
    };
    walk(body);
    const path = `/blog/${row.slug}`;
    const built = await buildSite(deps.codeRuntime, {
      tenant: placeOf(context.tenant).subAccountId,
      files: project.files,
      components: result.components,
      used,
      inputs: {
        projectName: project.name,
        type: 'blog',
        variants: [
          {
            language: site.languages.default,
            pages: [{ id: row.id, name: row.title, path, alternates: [], savedAt: nowIso(deps), seo: { title: row.title, description: draft.description ?? undefined, image: draft.image ?? undefined, canonical: draft.canonical ?? undefined, noindex: draft.noindex }, code: { head }, body }],
          },
        ],
        notFound: null,
        redirects: [],
        seo: site.seo,
        code: { css: [result.styles.css, site.code.css ?? ''].filter(Boolean).join('\n') },
        tokens: result.styles.tokens,
        formBase: deps.formBase,
        site: project.site_key,
      },
    });
    return built.files[`${path.slice(1)}/index.html`]?.body ?? '';
  };

  const create = recordTool({
    name: 'sites.blog.posts.create',
    title: 'Write a blog post',
    description: "Writes a post on a blog as an unpublished draft: its title, its body in the builder's page format, categories, author and slug (made from the title unless given; unique on the blog). Publish it with sites.blog.posts.publish.",
    input: z.object({ projectId: Id, title: z.string().trim().min(1).max(300), document: Document.optional(), categories: z.array(z.string().trim().min(1).max(60)).max(20).optional(), slug: z.string().optional(), author: z.string().max(120).optional() }),
    output: PostOut,
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, title: 'Spring care', categories: ['tips'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await blogOf(db, place, input.projectId);
      if (input.slug !== undefined && !SLUG.test(input.slug)) refuse([{ path: 'slug', message: 'A slug is lower-case letters, digits and hyphens, such as spring-care.' }]);
      if (input.slug !== undefined && (await slugTaken(db, place, project.id, input.slug, null))) refuse([{ path: 'slug', message: `The slug ${input.slug} is already used on this blog.` }]);
      const draft: PostDraft = { document: { format: 1, kind: 'web', body: input.document?.body ?? [] }, categories: input.categories ?? [], author: input.author ?? null, description: null, image: null, canonical: null, noindex: false };
      checkBody(project, draft);
      const slug = input.slug ?? (await freeSlug(db, place, project.id, slugOf(input.title)));
      return out(await insert(context, db, place, project, input.title, draft, slug), project);
    },
  });

  function checkBody(project: ProjectRow, draft: PostDraft): void {
    const probe = { ...project.files, [`pages/${'00000000-0000-7000-8000-000000000000'}.json`]: JSON.stringify({ format: 1, kind: 'web', body: draft.document.body }) };
    const site = siteOf(project.files);
    const files = { ...probe, 'site.json': JSON.stringify({ ...site, pages: [...site.pages, { id: '00000000-0000-7000-8000-000000000000', name: 'Post', path: '/blog/x-post-check' }] }) };
    checked(files, (problem) => ({ path: problem.path.includes('#body') ? `document.${problem.path.slice(problem.path.indexOf('#') + 1)}` : 'document', message: problem.message }));
  }

  const get = recordTool({
    name: 'sites.blog.posts.get',
    title: 'Read a blog post',
    description: 'A post as its draft is now, whether it differs from what is live, its status (draft, scheduled or published, a scheduled post published once its time comes), its address, and its SEO checks.',
    input: z.object({ id: Id }),
    output: PostOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await load(db, place, input.id);
      return out(row, await requireProject(db, place, row.project_id, nowIso(deps)));
    },
  });

  const list = recordTool({
    name: 'sites.blog.posts.list',
    title: "List a blog's posts",
    description:
      "A blog's posts, newest change first, without their bodies: each with its title, slug, status (draft, scheduled or published: a scheduled post is published once its time comes), whether its draft differs from what is live, categories, author, times and address; by status, category, words of its title, or the blog's trash (deleted posts, which undo brings back).",
    input: z.object({
      projectId: Id,
      status: z.enum(['draft', 'scheduled', 'published']).optional(),
      category: z.string().trim().min(1).max(60).optional(),
      query: z.string().max(200).optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: z.object({ posts: z.array(PostItem), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }, { projectId: EXAMPLE_ID, status: 'published' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await blogOf(db, place, input.projectId);
      const query = input.query?.trim() ?? '';
      const trash = input.trash ?? false;
      const key = listKey({ list: 'sites.blog.posts.list', projectId: project.id, status: input.status ?? null, category: input.category ?? null, query, trash });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const found = await rows<PostRow>(
        db,
        `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND (deleted_at IS NOT NULL) = $4
           AND ($5::text IS NULL
             OR ($5 = 'draft' AND status = 'draft')
             OR ($5 = 'scheduled' AND status = 'scheduled' AND scheduled_for > $6)
             OR ($5 = 'published' AND (status = 'published' OR (status = 'scheduled' AND scheduled_for <= $6))))
           AND ($7::text IS NULL OR draft->'categories' ? $7)
           AND ($8 = '' OR strpos(lower(title), lower($8)) > 0)
         ORDER BY updated_at DESC, id DESC LIMIT $9 OFFSET $10`,
        [place.subAccountId, place.accountId, project.id, trash, input.status ?? null, nowIso(deps), input.category ?? null, query, limit + 1, offset],
      );
      const posts = found.slice(0, limit).map((row) => {
        const post = out(row, project);
        return {
          id: post.id,
          projectId: post.projectId,
          title: post.title,
          slug: post.slug,
          status: post.status,
          changed: post.changed,
          categories: post.categories,
          author: post.author,
          scheduledFor: post.scheduledFor,
          publishedAt: post.publishedAt,
          updatedAt: post.updatedAt,
          url: post.url,
          deletedAt: row.deleted_at?.toISOString() ?? null,
        };
      });
      return { posts, cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const update = recordTool({
    name: 'sites.blog.posts.update',
    title: 'Change a blog post',
    description: "Changes a post's draft: title, body, categories, slug (unique on the blog), description, social image, canonical address (a full https address where the post first appeared, or null for the post itself), author, and whether search engines index it. The live post changes only when it is published again.",
    input: z.object({
      id: Id,
      title: z.string().trim().min(1).max(300).optional(),
      document: Document.optional(),
      categories: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
      slug: z.string().optional(),
      description: z.string().max(1000).optional(),
      image: z.string().max(2000).optional(),
      canonical: z.string().max(2000).nullable().optional(),
      author: z.string().max(120).optional(),
      noindex: z.boolean().optional(),
    }),
    output: PostOut,
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, description: 'How to care for boots in spring.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await load(db, place, input.id, { lock: true });
      const project = await requireProject(db, place, row.project_id, nowIso(deps));
      const problems = draftProblems({ canonical: input.canonical ?? null });
      if (input.slug !== undefined && !SLUG.test(input.slug)) problems.push({ path: 'slug', message: 'A slug is lower-case letters, digits and hyphens, such as spring-care.' });
      else if (input.slug !== undefined && input.slug !== row.slug && (await slugTaken(db, place, row.project_id, input.slug, row.id))) problems.push({ path: 'slug', message: `The slug ${input.slug} is already used on this blog.` });
      if (problems.length > 0) refuse(problems);
      const draft: PostDraft = {
        ...row.draft,
        ...(input.document !== undefined ? { document: { format: 1, kind: 'web' as const, body: input.document.body } } : {}),
        ...(input.categories !== undefined ? { categories: input.categories } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.image !== undefined ? { image: input.image } : {}),
        ...(input.canonical !== undefined ? { canonical: input.canonical } : {}),
        ...(input.author !== undefined ? { author: input.author } : {}),
        ...(input.noindex !== undefined ? { noindex: input.noindex } : {}),
      };
      if (input.document !== undefined) checkBody(project, draft);
      const next: PostState = { ...stateOf(row), title: input.title ?? row.title, slug: input.slug ?? row.slug, draft };
      if (sameValue(next, stateOf(row))) return kept(context, out(row, project));
      return out(await change(context, db, place, row, next), project);
    },
  });

  const publish = recordTool({
    name: 'sites.blog.posts.publish',
    title: 'Publish a blog post',
    description: "Publishes a post's draft now, or schedules it for a time in the future (in the blog's time zone), when it goes live with nothing else to run. It shows on the blog's home page, its categories, the feed and the sitemap. A changed slug redirects the post's old address permanently.",
    input: z.object({ id: Id, at: Instant.optional() }),
    output: PostOut,
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'publish' },
    includes: ['send-limits.check'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.at !== undefined && Date.parse(input.at) <= deps.now()) refuse([{ path: 'at', message: 'A scheduled time must be in the future.' }]);
      const first = await load(db, place, input.id);
      const project = await requireProject(db, place, first.project_id, nowIso(deps));
      const now = effective(first, deps.now());
      if (input.at === undefined && now.status === 'published' && first.live !== null && sameValue(first.live.draft, first.draft) && first.live.title === first.title && first.live.slug === first.slug) return kept(context, out(first, project));
      const publishedAt = input.at ?? nowIso(deps);
      const html = await buildOutside(context, () => render(context, project, first, publishedAt));
      const page = (body: string) => ({ 'post/index.html': { contentType: 'text/html; charset=utf-8', body } });
      await holdNewCode(context, deps.formBase, [{ next: page(html), live: first.live === null ? null : page(first.live.html) }]);
      const tx = dbOf(context);
      const row = await load(tx, place, input.id, { lock: true });
      const oldSlugs = row.live !== null && row.live.slug !== row.slug ? [...new Set([...row.old_slugs, row.live.slug])].filter((s) => s !== row.slug) : row.old_slugs.filter((s) => s !== row.slug);
      const live: PostLive = { html, title: row.title, slug: row.slug, categories: row.draft.categories, description: row.draft.description, image: row.draft.image, noindex: row.draft.noindex, draft: row.draft };
      const next: PostState = {
        ...stateOf(row),
        status: input.at !== undefined ? 'scheduled' : 'published',
        live,
        scheduledFor: input.at ?? null,
        publishedAt: input.at !== undefined ? null : (effective(row, deps.now()).publishedAt ?? publishedAt),
        oldSlugs,
      };
      const saved = await change(context, tx, place, row, next);
      context.activity.event({ type: 'sites.blog.post.published', schemaVersion: 1, data: { postId: row.id, projectId: row.project_id, scheduledFor: input.at ?? null } });
      return out(saved, project);
    },
  });

  const remove = recordTool({
    name: 'sites.blog.posts.delete',
    title: 'Delete a blog post',
    description: 'Moves a post to the trash: it leaves the blog, its feeds and its sitemap. Undo brings it back at the same address, as it was.',
    input: z.object({ id: Id }),
    output: PostOut,
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await load(db, place, input.id, { lock: true, trash: true });
      const project = await requireProject(db, place, row.project_id, nowIso(deps));
      if (row.deleted_at !== null) return kept(context, out(row, project));
      return out(await change(context, db, place, row, { ...stateOf(row), deletedAt: nowIso(deps) }), project);
    },
  });

  const importPosts = recordTool({
    name: 'sites.blog.posts.import',
    title: 'Import blog posts',
    description: 'Adds posts as drafts from a CSV (a header row naming title and body, and optionally slug, categories, author, description) or from a public post\'s address, whose text and images become the post. Rows without a title are listed with the reason.',
    input: z.object({ projectId: Id, csvBase64: z.string().max(10_000_000).optional(), url: z.url().optional() }),
    output: z.object({ posts: z.array(PostOut), rejected: z.array(z.object({ row: z.number().int(), reason: z.string() })) }),
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, csvBase64: Buffer.from('title,body\nSpring care,Brush your boots.\n').toString('base64') }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const project = await blogOf(dbOf(context), place, input.projectId);
      const made: PostRow[] = [];
      const rejected: { row: number; reason: string }[] = [];
      if (input.url !== undefined) {
        const url = input.url;
        const imported = await context.outside(() => importPage(deps.network, url), { again: 'reads' });
        if ('problem' in imported) refuse([{ path: 'url', message: imported.problem }]);
        const page = imported.pages[0];
        const db = dbOf(context);
        const title = page?.name ?? 'Imported post';
        made.push(await insert(context, db, place, project, title, { document: { format: 1, kind: 'web', body: page?.file.body ?? [] }, categories: [], author: null, description: null, image: null, canonical: url, noindex: false }, await freeSlug(db, place, project.id, slugOf(title))));
      }
      if (input.csvBase64 !== undefined) {
        const table = parseCsv(Buffer.from(input.csvBase64, 'base64'));
        if (table === null || table.length === 0) refuse([{ path: 'csvBase64', message: 'This is not a CSV file: give a header row naming title and body, then one post per row.' }]);
        const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
        const col = (name: string) => header.indexOf(name);
        if (col('title') === -1) refuse([{ path: 'csvBase64', message: 'The CSV needs a "title" column.' }]);
        const db = dbOf(context);
        for (const [i, cells] of table.slice(1).entries()) {
          const cell = (name: string) => (col(name) === -1 ? '' : (cells[col(name)] ?? '').trim());
          const title = cell('title');
          if (title === '') {
            rejected.push({ row: i + 1, reason: 'It has no title.' });
            continue;
          }
          const text = cell('body');
          const draft: PostDraft = {
            document: { format: 1, kind: 'web', body: text === '' ? [] : [{ type: 'section', children: text.split(/\n{2,}/).map((p) => ({ type: 'text', props: { text: p } })) }] },
            categories: cell('categories') === '' ? [] : cell('categories').split(/[;|]/).map((c) => c.trim()).filter(Boolean),
            author: cell('author') || null,
            description: cell('description') || null,
            image: null,
            canonical: null,
            noindex: false,
          };
          const wanted = cell('slug');
          const slug = SLUG.test(wanted) && !(await slugTaken(db, place, project.id, wanted, null)) ? wanted : await freeSlug(db, place, project.id, slugOf(title));
          made.push(await insert(context, db, place, project, title, draft, slug));
        }
      }
      if (made.length === 0 && rejected.length === 0) refuse([{ path: 'csvBase64', message: 'Give a CSV or a post address to import.' }]);
      if (made.length === 0) return kept(context, { posts: [], rejected });
      return { posts: made.map((row) => out(row, project)), rejected };
    },
  });

  const feedGet = recordTool({
    name: 'sites.blog.feed.get',
    title: "A blog's RSS feed",
    description: "Whether a blog publishes its RSS feed of the latest published posts (one per category too), and its address.",
    input: z.object({ projectId: Id }),
    output: z.object({ on: z.boolean(), url: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const project = await blogOf(dbOf(context), placeOf(context.tenant), input.projectId);
      const on = (project.settings['feed'] ?? true) !== false;
      return { on, url: on ? `${blogUrl(project)}feed` : null };
    },
  });

  const feedUpdate = recordTool({
    name: 'sites.blog.feed.update',
    title: "Switch a blog's RSS feed on or off",
    description: "Switches a blog's RSS feeds on or off, at once.",
    input: z.object({ projectId: Id, on: z.boolean() }),
    output: z.object({ on: z.boolean(), url: z.string().nullable() }),
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, on: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await blogOf(db, place, input.projectId);
      await db.query('SELECT 1 FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, project.id]);
      const on = (project.settings['feed'] ?? true) !== false;
      const answer = { on: input.on, url: input.on ? `${blogUrl(project)}feed` : null };
      if (on === input.on) return kept(context, answer);
      await setSettings(context, db, place, project, { ...project.settings, feed: input.on }, nowIso(deps));
      return answer;
    },
  });

  const generate = recordTool({
    name: 'sites.blog.posts.generate',
    title: 'Draft blog posts with AI',
    description:
      "Drafts blog posts with AI from a topic, keywords and a tone (count drafts, one unless given), each an ordinary unpublished post with a title, headings and text that people edit. Without confirm it answers the cost and drafts nothing; with confirm each AI answer is charged to the Wallet. It never publishes. A run that fails keeps no draft and charges nothing.",
    input: z.object({
      projectId: Id,
      topic: z.string().trim().min(1).max(2000),
      keywords: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
      tone: z.string().trim().max(100).optional(),
      count: z.number().int().min(1).max(50).optional(),
      confirm: z.boolean().optional(),
    }),
    output: z.object({ cost: z.object({ amountMicros: z.number().int(), currency: z.string() }), posts: z.array(PostOut) }),
    tables: ['sites_posts'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    includes: [DRAFT],
    spends: { estimate: (input) => (input.confirm === true ? { ...costOf(input.count ?? 1), description: `Drafting ${input.count ?? 1} blog post${(input.count ?? 1) === 1 ? '' : 's'} with AI` } : { amountMicros: 0, currency: 'USD', description: 'The cost of drafting, answered without spending' }) },
    examples: [{ projectId: EXAMPLE_ID, topic: 'Caring for leather boots', tone: 'friendly' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await blogOf(db, place, input.projectId);
      const count = input.count ?? 1;
      const cost = costOf(count);
      if (input.confirm !== true) return kept(context, { cost, posts: [] });
      const hold = await holdRun(context, count);
      const made: z.input<typeof PostOut>[] = [];
      for (let i = 0; i < count; i++) {
        const brief = [
          `Write blog post ${count > 1 ? `${i + 1} of ${count}, each on a different angle, ` : ''}for ${project.name} about: ${input.topic}.`,
          ...(input.keywords?.length ? [`Use these keywords naturally: ${input.keywords.join(', ')}.`] : []),
          ...(input.tone ? [`Write in a ${input.tone} tone.`] : []),
          'Answer with JSON alone, no code fences: { "title": "...", "sections": [{ "heading": "...", "text": "..." }] }, three to eight sections.',
        ].join('\n');
        const page = draftedPage(await draftJson(context, brief, pageSchema(3, 8)));
        const draft: PostDraft = { document: { format: 1, kind: 'web', body: bodyOf(page, 2) }, categories: [], author: null, description: null, image: null, canonical: null, noindex: false };
        checkBody(project, draft);
        made.push(out(await insert(context, db, place, project, page.title, draft, await freeSlug(db, place, project.id, slugOf(page.title))), project));
      }
      releaseRun(context, `posts-generate:${made[0]?.id ?? uuidv7()}`, hold);
      return { cost, posts: made };
    },
  });

  return [create, get, list, update, publish, remove, importPosts, feedGet, feedUpdate, generate];
}
