// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, listKey, notFound, one, placeOf, readCursor, recordTool, writeCursor } from '@mados/record-core';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { scopedCssProblem } from '@mados/shared';
import { nowIso, pagesOut, projectOut, type Deps } from '../deps.ts';
import {
  MAX_ASSET_BYTES,
  MAX_CODE_BYTES,
  MAX_FILES,
  MAX_PROJECT_BYTES,
  MANIFEST_FILE,
  Manifest,
  SITE_FILE,
  STYLE_FILE,
  Seo,
  fileKind,
  pageIdOf,
  pageOf,
  pagePath,
  readJson,
  siteOf,
  stylesOf,
  visibleFile,
  writeJson,
  type Files,
  type PageEntry,
  type PageFile,
  type Problem,
  type Redirect,
  type SiteFile,
} from '../format.ts';
import { MAX_COMPONENT_BYTES, SITE_PACKAGES } from '../components.ts';
import { translate } from '../languages.ts';
import { pageWarnings } from '../warnings.ts';
import { LIBRARY } from '../library.ts';

const SAVE_WARNINGS = ['no-title', 'shared-title', 'several-main-headings', 'untranslated', 'never-shown', 'parts-removed'] as const;

function partsRemoved(before: Files, after: Files): { pageId: string; kind: 'parts-removed'; message: string }[] {
  return siteOf(after).pages.flatMap((entry) => {
    const left = (pageOf(after, entry.id)?.body ?? []).map((n) => n.type);
    const gone = (pageOf(before, entry.id)?.body ?? []).filter((n) => {
      const at = left.indexOf(n.type);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
    if (gone.length === 0) return [];
    const names = gone.map((n) => LIBRARY.find((spec) => spec.type === n.type)?.title ?? n.type.replace(/^custom\//, ''));
    return [{ pageId: entry.id, kind: 'parts-removed' as const, message: `${gone.length === 1 ? 'A part' : `${gone.length} parts`} left the page ${entry.name}: ${names.join(', ')}. If only part of the page was sent, undo this change (activity-log.undo) and send the whole page.` }];
  });
}
const SaveWarning = z.object({ pageId: Id, kind: z.enum(SAVE_WARNINGS), message: z.string() });

function movedRedirects(redirects: readonly Redirect[], pages: readonly { path: string }[], from: string, to: string): Redirect[] {
  const next = redirects.filter((r) => r.from !== to).map((r) => (r.to === from ? { ...r, to } : r));
  if (pages.some((p) => p.path === from) || next.some((r) => r.from === from)) return next;
  return [...next, { from, to, permanent: true }];
}
import { Document, FileIn, FileListed, FileOut, PageInput, Project, ProjectType, SitePage, Version } from '../schemas.ts';
import { placeOfProblem, refuse, saveFiles, type ProblemMap } from '../save.ts';
import { MODULE, requireProject, versionOf, versionsOf, type ProjectRow } from '../store.ts';
import { checkLocks, pagesTouched, projectOfInput } from './editor.ts';

const edit = { module: MODULE, action: 'edit' } as const;
const view = { module: MODULE, action: 'view' } as const;
const list = <T extends z.ZodType>(item: T) => z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(item));

export function visibleFiles(files: Files): z.input<typeof FileOut>[] {
  return Object.keys(files)
    .filter(visibleFile)
    .sort()
    .map((path) => ({ path, kind: fileKind(path) as z.input<typeof FileOut>['kind'], content: files[path] ?? '' }));
}

function pageProblems(pageId: string): ProblemMap {
  return (problem: Problem) => {
    const { file, at } = placeOfProblem(problem);
    if (file === pagePath(pageId)) return { path: at.startsWith('seo') ? at : at === '(file)' || at === '' ? 'document' : `document.${at}`, message: problem.message };
    if (file === SITE_FILE && /^pages\.\d+\.path$/.test(at)) return { path: 'path', message: problem.message };
    if (file === SITE_FILE && /^pages\.\d+\.name$/.test(at)) return { path: 'name', message: problem.message };
    return problem;
  };
}

const pageFileFrom = (document: z.infer<typeof Document> | undefined): PageFile => ({ format: 1, kind: 'web', body: document?.body ?? [] });

export function fileTools(deps: Deps): AnyTool[] {
  const out = (row: ProjectRow) => projectOut(deps, row);
  const writeSite = (files: Files, site: SiteFile): Files => ({ ...files, [SITE_FILE]: writeJson(site) });

  const read = recordTool({
    name: 'sites.files.read',
    title: "Read a project's files",
    mcp: { core: true },
    description:
      "Use this to read a Site's or other project's files (id from sites.projects.list) before changing them, and the version to send back as expectedVersion. A project's files as text, each with its kind: styles.json (the style file: tokens, CSS, fonts), pages/<page id>.json (each page in our page format, with its SEO details), components/<Name>.jsx (its own React components), content/<language>/<page id>.json (a language's text for a page) and assets/<path> (base64). Give paths for some files, or version for an earlier version's files.",
    input: z.object({ projectId: Id, paths: list(z.string()).optional(), version: z.coerce.number().int().positive().optional() }),
    output: z.object({ version: z.number().int(), files: z.array(FileOut) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID }, { projectId: EXAMPLE_ID, paths: ['styles.json'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      let files = row.files;
      let version = row.draft_version;
      if (input.version !== undefined && input.version !== row.draft_version) {
        const found = await versionOf(db, place, row.id, input.version);
        if (!found) throw notFound();
        files = found.files;
        version = found.version;
      }
      const all = visibleFiles(files);
      if (input.paths === undefined || input.paths.length === 0) return { version, files: all };
      const problems = input.paths.flatMap((path, i) => (all.some((f) => f.path === path) ? [] : [{ path: `paths.${i}`, message: `This project has no file "${path}". Its files are: ${all.map((f) => f.path).join(', ')}.` }]));
      if (problems.length > 0) refuse(problems);
      return { version, files: all.filter((f) => input.paths?.includes(f.path)) };
    },
  });

  const write = recordTool({
    name: 'sites.files.write',
    title: "Change a project's files",
    mcp: { core: true },
    askedAs: ['change the headline', 'edit my website', 'edit a page', 'change a picture on my site', 'change the text on my site'],
    description:
      `Use this to build or change a Site by writing whole files (id from sites.projects.list), as one new version. pages.json, the pages manifest a linked repository holds ({ pages: [{ id, name, path }], notFound, redirects: [{ from, to, permanent }] }), sets the pages' order, names and addresses, the not-found page and the redirects. Write components of any complexity, as in any React app: components/<Name>.jsx default-exports one, and pages are pages/<page id>.json. Its checks refuse, naming each file and line: over ${MAX_FILES} files or ${MAX_PROJECT_BYTES / 1_000_000} MB, an asset over ${MAX_ASSET_BYTES / 1_000_000} MB, a component over ${MAX_COMPONENT_BYTES / 1000} KB, CSS over ${MAX_CODE_BYTES / 1024} KB, a file outside styles.json, pages/, components/, content/ and assets/, or an import beyond react, the project's components and the site packages. A page is pages/<page id>.json in our page format: { format: 1, kind: "web", seo?, body }, or a page as sites.projects.create and .get show it, whose document and seo are kept (sites.components.list says which components and props exist; a project's own component is placed as { type: "custom/<Name>", props }; any props may carry breakpoints: { tablet, phone } and visibleWhen: { query: { name: value } }). A component is components/<Name>.jsx: a React component as the default export that may import react, the project's other components and the site packages (${SITE_PACKAGES.join(', ')}), marking the props a person may edit with \`export const editable = { title: { type: "text", label: "Title" } }\` (a plain label for the editor's settings); write a site as you would any React app (shadcn, Magic UI and Aceternity components included), each component running on the page in the browser too. For Tailwind, put @import "tailwindcss"; (and @import "tw-animate-css"; for its animations) in styles.json's CSS: the build compiles the classes your files use. Everything is checked before it is kept, and a refusal names every problem with its file (files.<n>) and line. Give expectedVersion, the version you read, so newer work is never overwritten. It answers the new version and each file's path and kind; read a file's text with sites.files.read.`,
    input: z.object({ projectId: Id, files: z.array(FileIn).max(500), remove: z.array(z.string()).max(500).optional(), expectedVersion: z.number().int().positive().optional() }),
    output: z.object({ version: z.number().int(), files: z.array(FileListed), warnings: z.array(SaveWarning) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID, files: [{ path: 'styles.json', content: writeJson({ tokens: { 'colour.primary': '#0a7f3f' }, css: '', fonts: [] }) }] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const files: Files = { ...row.files };
      const problems: Problem[] = [];
      const index = new Map<string, number>();
      let manifest: Manifest | null = null;
      const before = siteOf(row.files);
      const named = new Map<string, { name: string; path: string }>();
      for (const [i, file] of input.files.entries()) {
        index.set(file.path, i);
        if (file.path === MANIFEST_FILE) {
          const found: Problem[] = [];
          manifest = readJson(MANIFEST_FILE, file.content, Manifest, found);
          for (const problem of found) problems.push({ path: `files.${i}`, message: `${problem.path.replace('#', ' (')}${problem.path.includes('#') ? ')' : ''}: ${problem.message}` });
          continue;
        }
        const kind = fileKind(file.path);
        if (kind === null || kind === 'site') problems.push({ path: `files.${i}`, message: `${file.path}: a project holds only styles.json, pages/<page id>.json, components/<Name>.jsx, content/<language>/<page id>.json and assets/<path>.` });
        files[file.path] = pageIdOf(file.path) === null ? file.content : pageFromAnswer(file.path, file.content, before, i, problems, named);
      }
      for (const [i, path] of (input.remove ?? []).entries()) {
        if (!Object.hasOwn(files, path) || !visibleFile(path)) problems.push({ path: `remove.${i}`, message: `This project has no file "${path}".` });
        else delete files[path];
      }
      if (problems.length > 0) refuse(problems);
      let site = siteOf(files);
      if (manifest) site = { ...site, pages: manifest.pages, notFound: manifest.notFound, redirects: manifest.redirects };
      const listed = new Set(site.pages.map((p) => p.id));
      const added: PageEntry[] = [];
      for (const path of Object.keys(files)) {
        const id = pageIdOf(path);
        if (id !== null && !listed.has(id)) added.push({ id, name: named.get(id)?.name ?? `Page ${site.pages.length + added.length + 1}`, path: named.get(id)?.path ?? `/page-${id.slice(-8)}` });
      }
      const removed = (input.remove ?? []).map(pageIdOf).filter((id): id is string => id !== null);
      if (added.length > 0 || removed.length > 0) {
        site = { ...site, pages: [...site.pages.filter((p) => !removed.includes(p.id)), ...added], notFound: site.notFound !== null && removed.includes(site.notFound) ? null : site.notFound };
      }
      const next = writeSite(files, site);
      await checkLocks(context, db, place, row.id, pagesTouched(row.files, next), now);
      const map: ProblemMap = (problem) => {
        const { file, at } = placeOfProblem(problem);
        const listed = index.get(MANIFEST_FILE);
        if (manifest && listed !== undefined && file === SITE_FILE && /^(pages|notFound|redirects)/.test(at)) return { path: `files.${listed}`, message: `${MANIFEST_FILE} (${at}): ${problem.message}` };
        const n = index.get(file);
        const where = at === '' || at === '(file)' ? '' : ` (${at})`;
        return n === undefined ? { path: 'files', message: `${file}${where}: ${problem.message}` } : { path: `files.${n}`, message: `${file}${where}: ${problem.message}` };
      };
      const count = input.files.length + (input.remove?.length ?? 0);
      const saved = await saveFiles(context, db, place, row, next, now, { summary: `Changed ${count} file${count === 1 ? '' : 's'}`, map, expectedVersion: input.expectedVersion });
      return { version: saved.draft_version, files: visibleFiles(saved.files).map(({ path, kind }) => ({ path, kind })), warnings: partsRemoved(row.files, saved.files) };
    },
  });

  const pageCreate = recordTool({
    name: 'sites.pages.create',
    title: 'Add a page or funnel step',
    description:
      "Adds a page (a funnel's step) to a project at its address, after the page named or at the end; a funnel's steps run in that order, each one's #next button leading to the following step. Give document to fill it, or duplicateOf to copy a page with its components, SEO details and code. An address is unique on the project's domain.",
    input: z.object({ projectId: Id, name: z.string().trim().min(1).max(120), path: z.string().min(1), after: Id.optional(), duplicateOf: Id.optional(), document: Document.optional(), expectedVersion: z.number().int().positive().optional() }),
    output: z.object({ project: Project, page: SitePage }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    examples: [{ projectId: EXAMPLE_ID, name: 'Offer', path: '/offer' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      const ids = site.pages.map((p) => p.id);
      let file = pageFileFrom(input.document);
      if (input.duplicateOf !== undefined) {
        const source = pageOf(row.files, input.duplicateOf);
        if (!source || !ids.includes(input.duplicateOf)) refuse([{ path: 'duplicateOf', message: 'This project has no such page to copy.' }]);
        file = input.document ? { ...structuredClone(source), body: pageFileFrom(input.document).body } : structuredClone(source);
      }
      const id = uuidv7();
      const pages = [...site.pages];
      const entry: PageEntry = { id, name: input.name, path: input.path };
      if (input.after !== undefined) {
        const at = ids.indexOf(input.after);
        if (at === -1) refuse([{ path: 'after', message: 'This project has no such page to add after.' }]);
        pages.splice(at + 1, 0, entry);
      } else pages.push(entry);
      const files = { ...writeSite(row.files, { ...site, pages }), [pagePath(id)]: writeJson(file) };
      const saved = await saveFiles(context, db, place, row, files, now, { summary: `Added the page ${input.name}`, map: pageProblems(id), expectedVersion: input.expectedVersion });
      const page = pagesOut(saved).find((p) => p.id === id);
      if (!page) throw new Error('the new page is missing');
      return { project: out(saved), page };
    },
  });

  const pageUpdate = recordTool({
    name: 'sites.pages.update',
    title: 'Change a page',
    description:
      "Changes one page of a project as one version: its name, address (nested addresses included; unique on the domain), place in the order (after a page, or first with null), SEO details (title, description, social image, canonical address, hidden from search engines, links not followed), its components (document, in our page format; with language, that language's text instead of the default's), or whether it is the site's not-found page. A published page's old address then redirects to its new one (and redirects to the old address go to the new one). Warnings say what never blocks a publish: a missing title, a title two pages share, more than one main heading, and parts a new document left out (send the whole page); sites.seo.audit lists every SEO warning.",
    input: z.object({
      projectId: Id,
      pageId: Id,
      name: z.string().trim().min(1).max(120).optional(),
      path: z.string().min(1).optional(),
      document: Document.optional(),
      seo: Seo.optional(),
      after: Id.nullable().optional(),
      notFound: z.boolean().optional(),
      language: z.string().optional(),
      expectedVersion: z.number().int().positive().optional(),
    }),
    output: z.object({ project: Project, warnings: z.array(SaveWarning) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, seo: { title: 'Plumbers in Lyon', description: 'Fast, friendly plumbers.' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      const entry = site.pages.find((p) => p.id === input.pageId);
      const file = pageOf(row.files, input.pageId);
      if (!entry || !file) throw notFound();
      await checkLocks(context, db, place, row.id, [entry.id], now);
      const translating = input.language !== undefined && input.language !== site.languages.default;
      if (translating && !site.languages.others.includes(input.language ?? '')) {
        refuse([{ path: 'language', message: `${input.language ?? ''} is not one of this project's languages (${[site.languages.default, ...site.languages.others].join(', ')}); add it with sites.languages.add.` }]);
      }
      let pages = site.pages.map((p) => (p.id === entry.id ? { ...p, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.path !== undefined ? { path: input.path } : {}) } : p));
      if (input.after !== undefined) {
        const moved = pages.find((p) => p.id === entry.id) ?? entry;
        pages = pages.filter((p) => p.id !== entry.id);
        if (input.after === null) pages.unshift(moved);
        else {
          const at = pages.findIndex((p) => p.id === input.after);
          if (at === -1) refuse([{ path: 'after', message: 'This project has no such page to move after.' }]);
          pages.splice(at + 1, 0, moved);
        }
      }
      const notFoundPage = input.notFound === undefined ? site.notFound : input.notFound ? entry.id : site.notFound === entry.id ? null : site.notFound;
      const redirects = input.path !== undefined && input.path !== entry.path && row.live !== null ? movedRedirects(site.redirects, pages, entry.path, input.path) : site.redirects;
      let files = writeSite(row.files, { ...site, pages, notFound: notFoundPage, redirects });
      if (translating) files = translate(files, entry.id, input.language ?? '', input.document, input.seo);
      else {
        const seo = input.seo === undefined ? file.seo : { ...file.seo, ...input.seo };
        const nextFile: PageFile = { ...file, ...(seo !== undefined ? { seo } : {}), ...(input.document !== undefined ? { body: pageFileFrom(input.document).body } : {}) };
        files[pagePath(entry.id)] = writeJson(nextFile);
      }
      const saved = await saveFiles(context, db, place, row, files, now, { summary: `Saved the page ${input.name ?? entry.name}`, map: pageProblems(entry.id), expectedVersion: input.expectedVersion });
      return { project: out(saved), warnings: [...pageWarnings(saved.files).filter((w): w is typeof w & { kind: (typeof SAVE_WARNINGS)[number] } => (SAVE_WARNINGS as readonly string[]).includes(w.kind)), ...partsRemoved(row.files, saved.files)] };
    },
  });

  const pageDelete = recordTool({
    name: 'sites.pages.delete',
    title: 'Delete a page',
    description: 'Takes a page out of a project as a new version; undo brings it back with its address and place in the order. A project keeps at least one page.',
    input: z.object({ projectId: Id, pageId: Id, expectedVersion: z.number().int().positive().optional() }),
    output: Project,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      const entry = site.pages.find((p) => p.id === input.pageId);
      if (!entry) throw notFound();
      await checkLocks(context, db, place, row.id, [entry.id], now);
      if (site.pages.length === 1) refuse([{ path: 'pageId', message: 'A project keeps at least one page.' }]);
      const files: Files = writeSite(row.files, { ...site, pages: site.pages.filter((p) => p.id !== input.pageId), notFound: site.notFound === input.pageId ? null : site.notFound });
      delete files[pagePath(input.pageId)];
      for (const path of Object.keys(files)) if (path.startsWith('content/') && path.endsWith(`/${input.pageId}.json`)) delete files[path];
      return out(await saveFiles(context, db, place, row, files, now, { summary: `Deleted the page ${entry.name}`, expectedVersion: input.expectedVersion }));
    },
  });

  const redirects = recordTool({
    name: 'sites.redirects.set',
    title: 'Set a redirect',
    description: 'Adds or replaces the redirect from an old address on the site to another address (permanent unless said), or removes it. A redirect that would make a loop is refused, naming the addresses. It takes effect when the project is next published.',
    input: z.object({ projectId: Id, from: z.string().min(1), to: z.string().min(1).optional(), permanent: z.boolean().optional(), remove: z.boolean().optional() }),
    output: z.object({ redirects: z.array(z.object({ from: z.string(), to: z.string(), permanent: z.boolean() })) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    examples: [{ projectId: EXAMPLE_ID, from: '/old-pricing', to: '/pricing' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const site = siteOf(row.files);
      const others = site.redirects.filter((r) => r.from !== input.from);
      if (input.remove === true) {
        if (others.length === site.redirects.length) return kept(context, { redirects: site.redirects });
        const saved = await saveFiles(context, db, place, row, writeSite(row.files, { ...site, redirects: others }), now, { summary: `Removed the redirect from ${input.from}` });
        return { redirects: siteOf(saved.files).redirects };
      }
      if (input.to === undefined) refuse([{ path: 'to', message: 'Give the address the redirect goes to, or remove: true to take it away.' }]);
      const next = [...others, { from: input.from, to: input.to, permanent: input.permanent ?? true }];
      const map: ProblemMap = (problem) => {
        const { file, at } = placeOfProblem(problem);
        if (file !== SITE_FILE) return problem;
        if (at === 'redirects') return { path: 'to', message: problem.message };
        const field = /^redirects\.\d+\.(from|to)$/.exec(at)?.[1];
        return field ? { path: field, message: problem.message } : problem;
      };
      const saved = await saveFiles(context, db, place, row, writeSite(row.files, { ...site, redirects: next }), now, { summary: `Redirected ${input.from} to ${input.to}`, map });
      return { redirects: siteOf(saved.files).redirects };
    },
  });

  const redirectList = recordTool({
    name: 'sites.redirects.list',
    title: "List a project's redirects",
    description: "The redirects in a project's draft, each from an old address to another, permanent or not, as sites.redirects.set sets them; they serve from the next publish.",
    input: z.object({ projectId: Id }),
    output: z.object({ redirects: z.array(z.object({ from: z.string(), to: z.string(), permanent: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => ({ redirects: siteOf((await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps))).files).redirects }),
  });

  const pageGet = recordTool({
    name: 'sites.pages.get',
    title: 'Find a page by its id',
    description:
      "The project a page belongs to and the page's name, address and place among its pages (a funnel's step), from its id alone: a page in the project's draft, else in what it serves (a page view or opt-in names it so). A page of another Sub-account, or of a project purged from the trash, is not found.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, projectId: Id, projectType: ProjectType, name: z.string(), path: z.string(), step: z.number().int().positive() }),
    tables: [],
    actionClass: 'read',
    permission: view,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const held = await one<{ project_id: string; files: Files }>(
        db,
        `SELECT v.project_id::text AS project_id, v.files FROM sites_projects p
           JOIN sites_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id
            AND (v.version = p.draft_version OR v.version = (p.live ->> 'version')::int)
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND v.files ? $3
          ORDER BY (v.version = p.draft_version) DESC LIMIT 1`,
        [place.subAccountId, place.accountId, pagePath(input.id)],
      );
      if (!held) throw notFound();
      const project = await requireProject(db, place, held.project_id, nowIso(deps), { trash: true });
      const pages = siteOf(held.files).pages;
      const step = pages.findIndex((p) => p.id === input.id);
      const page = pages[step];
      if (!page) throw notFound();
      return { id: page.id, projectId: project.id, projectType: project.type, name: page.name, path: page.path, step: step + 1 };
    },
  });

  const styles = recordTool({
    name: 'sites.styles.update',
    title: "Change a project's global styles",
    description:
      'Changes design tokens in the style file (colours, fonts, sizes, spacing and button styles; a project may add its own) and its custom CSS, which every page and component uses, as one version: every page of the draft changes at once. A token set to "" goes back to the Brand\'s; a component that sets its own value keeps it.',
    input: z.object({ projectId: Id, tokens: z.record(z.string(), z.string()).optional(), css: z.string().optional(), expectedVersion: z.number().int().positive().optional() }),
    output: Project,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    examples: [{ projectId: EXAMPLE_ID, tokens: { 'colour.primary': '#0a7f3f' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      if (input.css !== undefined) {
        const problem = scopedCssProblem(input.css);
        if (problem) refuse([{ path: 'css', message: `The CSS has a syntax error: ${problem}.` }]);
      }
      const current = stylesOf(row.files);
      const tokens: Record<string, string> = { ...current.tokens };
      for (const [name, value] of Object.entries(input.tokens ?? {})) {
        if (value === '') delete tokens[name];
        else tokens[name] = value;
      }
      const files = { ...row.files, [STYLE_FILE]: writeJson({ ...current, tokens, css: input.css ?? current.css }) };
      const map: ProblemMap = (problem) => {
        const { file, at } = placeOfProblem(problem);
        return file === STYLE_FILE ? { path: at, message: problem.message } : problem;
      };
      return out(await saveFiles(context, db, place, row, files, now, { summary: 'Changed the global styles', map, expectedVersion: input.expectedVersion }));
    },
  });

  const versions = recordTool({
    name: 'sites.versions.list',
    title: "List a project's versions",
    description: 'Every version of a project, newest first: what the save was, who made it (a person, or an agent and the person it acts for), when, the version a restore brought back, and for a project linked to a repository the commit it came from or went out as.',
    input: z.object({ projectId: Id, ...PageInput }),
    output: z.object({ versions: z.array(Version), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    limitedObject: projectOfInput,
    permission: view,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.projectId, nowIso(deps));
      const key = listKey({ list: 'sites.versions.list', projectId: row.id });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const found = await versionsOf(db, place, row.id, limit, offset);
      const { rows: commits } = await db.query<{ version: number; commit: string }>(
        'SELECT version, commit FROM sites_git_commits WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND version = ANY($4::integer[]) ORDER BY recorded_at',
        [place.subAccountId, place.accountId, row.id, found.map((v) => v.version)],
      );
      const commitOf = new Map(commits.map((c) => [c.version, c.commit]));
      return {
        versions: found.slice(0, limit).map((v) => ({ version: v.version, at: v.saved_at.toISOString(), by: { kind: v.saved_by_kind, id: v.saved_by_id }, onBehalfOf: v.on_behalf_of, summary: v.note, restoredFrom: v.restored_from, commit: commitOf.get(v.version) ?? null })),
        cursor: found.length > limit ? writeCursor(offset + limit, key) : null,
      };
    },
  });

  const restore = recordTool({
    name: 'sites.versions.restore',
    title: 'Restore a version',
    description: "Restores an earlier version of a project's files as a new version of the draft, so the restore can itself be undone. The live site stays as it is until the project is published again.",
    input: z.object({ projectId: Id, version: z.number().int().positive() }),
    output: Project,
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    limitedObject: projectOfInput,
    permission: edit,
    examples: [{ projectId: EXAMPLE_ID, version: 1 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      const wanted = await versionOf(db, place, row.id, input.version);
      if (!wanted || Object.keys(wanted.files).length === 0) throw notFound();
      return out(await saveFiles(context, db, place, row, wanted.files, now, { summary: `Restored version ${input.version}`, name: wanted.name, restoredFrom: input.version }));
    },
  });

  return [read, write, pageCreate, pageGet, pageUpdate, pageDelete, redirects, redirectList, styles, versions, restore];
}

function pageFromAnswer(path: string, content: string, site: SiteFile, i: number, problems: Problem[], named: Map<string, { name: string; path: string }>): string {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return content;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !('document' in value) || 'body' in value) return content;
  const shown = value as { id?: unknown; name?: unknown; path?: unknown; document?: unknown; seo?: unknown; notFound?: unknown };
  const id = pageIdOf(path) ?? '';
  const entry = site.pages.find((p) => p.id === id);
  const differs: string[] = [];
  if (shown.id !== undefined && shown.id !== id) differs.push('id');
  if (entry && shown.name !== undefined && shown.name !== entry.name) differs.push('name');
  if (entry && shown.path !== undefined && shown.path !== entry.path) differs.push('path');
  if (entry && shown.notFound !== undefined && shown.notFound !== (site.notFound === id)) differs.push('notFound');
  if (differs.length > 0) {
    problems.push({ path: `files.${i}`, message: `${path}: a page file holds the page's content (its document and seo), so its ${differs.join(', ')} cannot change here: change those with sites.pages.update or pages.json.` });
    return content;
  }
  if (!entry && typeof shown.name === 'string' && typeof shown.path === 'string') named.set(id, { name: shown.name, path: shown.path });
  const document = shown.document !== null && typeof shown.document === 'object' && !Array.isArray(shown.document) ? shown.document : {};
  return writeJson({ ...document, ...(shown.seo === undefined ? {} : { seo: shown.seo }) });
}
