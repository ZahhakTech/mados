// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, kept, listKey, placeOf, readCursor, recordTool, writeCursor } from '@mados/record-core';
import { FORMAT_VERSION, STARTERS, checkDocument, checkStyles, starter as findStarter, type Problem } from '@mados/pages';
import { ToolError, notByAPerson, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { projectOut, type Deps } from '../deps.ts';
import { Kind, PageFile, PageInput, Project, Styles, Version } from '../schemas.ts';
import {
  MODULE,
  PROJECT_KIND,
  changeProject,
  insertProject,
  listProjects,
  loadProject,
  requireProject,
  stateOf,
  versionOf,
  versionsOf,
  type PageFile as Page,
  type ProjectState,
  type SavedBy,
} from '../store.ts';

export const MAX_PAGES = 50;

const EXAMPLE_BODY = [
  { type: 'heading', props: { text: 'Welcome {{contact.first_name|there}}' } },
  { type: 'text', props: { text: 'Thanks for joining us.' } },
  { type: 'button', props: { text: 'Book a call', href: 'https://example.com/book' } },
];

export function refuse(problems: readonly Problem[]): never {
  const first = problems[0];
  throw new ToolError({
    code: 'invalid_input',
    message: problems.length === 1 && first ? first.message : `${problems.length} problems: ${problems.map((p) => `${p.path}: ${p.message}`).join(' ')}`,
    fields: problems.map((p) => ({ path: p.path, message: p.message })),
  });
}

export function checkProject(kind: z.infer<typeof Kind>, pages: readonly Page[], tokens: Readonly<Record<string, string>>, pagesBase = 'pages'): Problem[] {
  const problems: Problem[] = [];
  const seen = new Set<string>();
  pages.forEach((page, i) => {
    if (seen.has(page.path)) problems.push({ path: `${pagesBase}.${i}.path`, message: `Two pages have the path "${page.path}".` });
    seen.add(page.path);
    for (const item of checkDocument(page.document, `${pagesBase}.${i}.document`, kind)) problems.push(item);
  });
  if (pages.length > MAX_PAGES) problems.push({ path: pagesBase, message: `A project holds at most ${MAX_PAGES} pages.` });
  for (const item of checkStyles(tokens, 'styles.tokens')) problems.push(item);
  return problems;
}

export function savedBy(context: ToolContext, now: string): SavedBy {
  const { kind, id, onBehalfOf } = context.tenant.principal;
  return { kind, id, onBehalfOf: onBehalfOf ?? null, at: now };
}

export function projectTools(deps: Deps): AnyTool[] {
  const out = (row: Parameters<typeof projectOut>[1]) => projectOut(deps, row);
  const nowIso = () => new Date(deps.now()).toISOString();

  const create = recordTool({
    name: 'builder.projects.create',
    title: 'Save a new page, email or print document',
    description:
      'Saves a new project of one kind (web, email or print): a style file (token overrides in styles.tokens) and page files, each { path, document } in the page format. Without pages it starts from a ready layout (starter, see builder.starters.list) or one empty page "index". Every page is checked against the format and the kind\'s component set; a refusal lists every problem at once, each with its path. Version 1 comes back.',
    input: z.object({ name: z.string().trim().min(1).max(255), kind: Kind, styles: Styles.optional(), pages: z.array(PageFile).optional(), starter: z.string().optional() }),
    output: Project,
    tables: ['builder_projects', 'builder_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [
      { name: 'Welcome', kind: 'email', pages: [{ path: 'index', document: { format: FORMAT_VERSION, kind: 'email', body: EXAMPLE_BODY } }] },
      { name: 'Home', kind: 'web', starter: 'blank-page' },
      { name: 'Invoice layout', kind: 'print', starter: 'invoice' },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const problems: Problem[] = [];
      let pages: Page[] = input.pages ?? [];
      if (input.starter !== undefined) {
        const found = findStarter(input.starter);
        if (!found) problems.push({ path: 'starter', message: `There is no ready layout "${input.starter}". The layouts are: ${STARTERS.map((s) => s.id).join(', ')}.` });
        else if (found.kind !== input.kind) problems.push({ path: 'starter', message: `The ${found.name.toLowerCase()} layout (${found.id}) is for ${found.kind} documents, not ${input.kind}.` });
        else if (input.pages === undefined) pages = [{ path: 'index', document: structuredClone(found.document) }];
      } else if (input.pages === undefined) {
        pages = [{ path: 'index', document: { format: FORMAT_VERSION, kind: input.kind, body: [] } }];
      }
      const tokens = input.styles?.tokens ?? {};
      for (const item of checkProject(input.kind, pages, tokens)) problems.push(item);
      if (pages.length === 0) problems.push({ path: 'pages', message: 'A project needs at least one page.' });
      if (problems.length > 0) refuse(problems);
      const id = uuidv7();
      const now = nowIso();
      const state: ProjectState = { name: input.name, kind: input.kind, styles: { tokens }, pages, draftVersion: 1, starter: input.starter ?? null, live: null, savedBy: savedBy(context, now), deletedAt: null };
      await insertProject(db, place, id, id.replace(/-/g, ''), state, now);
      changed(context, PROJECT_KIND, id, null, { value: state, version: 1 });
      const row = await loadProject(db, place, id);
      if (!row) throw new Error('the new project is missing');
      return out(row);
    },
  });

  const get = recordTool({
    name: 'builder.projects.get',
    title: 'Read a project',
    description: 'A project as its draft is now: its kind, styles, page files, version, the layout it started from and its live page (web projects only).',
    input: z.object({ id: Id }),
    output: Project,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => out(await requireProject(dbOf(context), placeOf(context.tenant), input.id)),
  });

  const list = recordTool({
    name: 'builder.projects.list',
    title: 'List projects',
    description: "The Sub-account's web pages, emails and print documents, newest change first, of one kind or all.",
    input: z.object({ ...PageInput, kind: Kind.optional() }),
    output: z.object({ projects: z.array(Project), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ limit: 50 }, { kind: 'email' }],
    handler: async (input, context) => {
      const key = listKey({ list: 'builder.projects.list', kind: input.kind ?? null });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const found = await listProjects(dbOf(context), placeOf(context.tenant), input.kind, limit, offset);
      return { projects: found.slice(0, limit).map(out), cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const update = recordTool({
    name: 'builder.projects.update',
    title: 'Save a project',
    description:
      'Saves a new version of a project: its name, styles, and page files (each replaces the page at its path or adds one; removePages takes pages out). Checked as builder.projects.create checks, every problem named at once. Give expectedVersion, the version the change started from: when the project has moved on since, the save is refused instead of overwriting newer work. Saving what is already there changes nothing.',
    input: z.object({
      id: Id,
      name: z.string().trim().min(1).max(255).optional(),
      styles: Styles.optional(),
      pages: z.array(PageFile).optional(),
      removePages: z.array(z.string().min(1)).optional(),
      expectedVersion: z.number().int().positive().optional(),
    }),
    output: Project,
    tables: ['builder_projects', 'builder_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Welcome again' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.id, true);
      if (input.expectedVersion !== undefined && input.expectedVersion !== row.draft_version) {
        refuse([{ path: 'expectedVersion', message: `This project changed since version ${input.expectedVersion}: it is at version ${row.draft_version} now. Read it again and save from there.` }]);
      }
      const before = stateOf(row);
      const pages = before.pages.map((page) => ({ ...page }));
      for (const page of input.pages ?? []) {
        const at = pages.findIndex((p) => p.path === page.path);
        if (at === -1) pages.push(page);
        else pages[at] = page;
      }
      const problems: Problem[] = [];
      for (const [i, path] of (input.removePages ?? []).entries()) {
        const at = pages.findIndex((p) => p.path === path);
        if (at === -1) problems.push({ path: `removePages.${i}`, message: `This project has no page "${path}". Its pages are: ${pages.map((p) => p.path).join(', ')}.` });
        else pages.splice(at, 1);
      }
      if (pages.length === 0) problems.push({ path: 'removePages', message: 'A project keeps at least one page.' });
      const tokens = input.styles?.tokens ?? before.styles.tokens;
      for (const item of checkProject(row.kind, input.pages ?? [], input.styles ? tokens : {}).filter((p) => p.path !== 'pages')) problems.push(item);
      if (pages.length > MAX_PAGES) problems.push({ path: 'pages', message: `A project holds at most ${MAX_PAGES} pages.` });
      if (problems.length > 0) refuse(problems);
      const name = input.name ?? before.name;
      if (name === before.name && sameValue(tokens, before.styles.tokens) && sameValue(pages, before.pages)) return kept(context, out(row));
      if (input.expectedVersion === undefined && notByAPerson(context)) {
        refuse([{ path: 'expectedVersion', message: `Read the project with builder.projects.get and send its draft version (${row.draft_version} now) as expectedVersion, so newer work is not overwritten.` }]);
      }
      const now = nowIso();
      const next: ProjectState = { ...before, name, styles: { tokens }, pages, draftVersion: before.draftVersion + 1, savedBy: savedBy(context, now) };
      return out(await changeProject(context, db, place, row, next, now));
    },
  });

  const versions = recordTool({
    name: 'builder.versions.list',
    title: 'List a project\'s versions',
    description: 'Every version of a project, newest first, with who saved it (a User, or an agent and the User it acts for) and when. Renders and previews can name any of them.',
    input: z.object({ projectId: Id }),
    output: z.object({ versions: z.array(Version) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId);
      const found = await versionsOf(db, place, row);
      return { versions: found.map((v) => ({ version: v.version, savedAt: v.saved_at.toISOString(), savedBy: { kind: v.saved_by_kind, id: v.saved_by_id }, onBehalfOf: v.on_behalf_of })) };
    },
  });

  const restore = recordTool({
    name: 'builder.versions.restore',
    title: 'Restore a version',
    description: 'Restores an earlier version of a project as a new version with its styles and pages, so the restore can itself be undone. A published page stays live as it was until it is published again.',
    input: z.object({ projectId: Id, version: z.number().int().positive() }),
    output: Project,
    tables: ['builder_projects', 'builder_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, true);
      const wanted = await versionOf(db, place, row, input.version);
      if (!wanted) refuse([{ path: 'version', message: `This project has no version ${input.version}; its versions go from 1 to ${row.draft_version}.` }]);
      const before = stateOf(row);
      if (wanted.name === before.name && sameValue(wanted.styles, before.styles) && sameValue(wanted.pages, before.pages)) return kept(context, out(row));
      const now = nowIso();
      const next: ProjectState = { ...before, name: wanted.name, styles: wanted.styles, pages: wanted.pages, draftVersion: before.draftVersion + 1, savedBy: savedBy(context, now) };
      return out(await changeProject(context, db, place, row, next, now));
    },
  });

  return [create, get, list, update, versions, restore];
}
