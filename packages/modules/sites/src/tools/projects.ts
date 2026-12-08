// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, AGENT_BULK_LIMIT, EXAMPLE_ID, Id, changed, dbOf, kept, listKey, placeOf, readCursor, recordTool, rows, writeCursor } from '@mados/record-core';
import { COPIES_LIST, queryBoolean, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { nowIso, projectOut, siteUrl, type Deps } from '../deps.ts';
import { PROJECT_TYPES } from '../format.ts';
import { importPage, type Network } from '../import.ts';
import { LIST_TYPES, ListItem, PageInput, Project, ProjectType } from '../schemas.ts';
import { checked, refuse } from '../save.ts';
import { TEMPLATES, startFiles, template as findTemplate } from '../starters.ts';
import { TemplateCardsPage, cardMatches, templateListInput, type TemplateCard } from '@mados/shared/templates';
import { MODULE, PROJECT_KIND, changeProject, listProjects, purgeAtFrom, requireProject, stateOf, type ProjectRow, type ProjectState } from '../store.ts';
import { brandStyles, insertNewProject, isSite, requireSiteRoom } from '../new-project.ts';
import { FORM_KINDS, type FormKind } from '../forms/definition.ts';
import { changeForm, formStateOf, loadForm, requireForm } from '../forms/store.ts';
import { copiedDraft, copyForm, makeForm } from './forms.ts';
import { Work, copiedWork } from './share.ts';
import { BoundedInstant } from '@mados/shared/local-time';

const FORM_CREATORS: Readonly<Record<FormKind, string>> = { form: 'sites.forms.create', survey: 'sites.surveys.create', quiz: 'sites.quizzes.create' };

const TYPE_NAMES: Readonly<Record<(typeof LIST_TYPES)[number], string>> = {
  website: 'Websites',
  funnel: 'Funnels',
  store: 'Stores',
  webinar: 'Webinars',
  blog: 'Blogs',
  form: 'Forms',
  survey: 'Surveys',
  quiz: 'Quizzes',
  'chat-widget': 'Chat widgets',
  'qr-code': 'QR codes',
};

function typeNamed(word: string): (typeof LIST_TYPES)[number] | null {
  const w = word.trim().toLowerCase().replace(/\s+/g, '-');
  for (const type of LIST_TYPES) if (w === type || w === TYPE_NAMES[type].toLowerCase().replace(/\s+/g, '-') || w === `${type}s`) return type;
  return null;
}

const Start = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('blank') }),
  z.object({ kind: z.literal('template'), templateId: z.string() }),
  z.object({ kind: z.literal('import'), url: z.url() }),
  z.object({ kind: z.literal('shared-item'), id: Id.describe('The id of a card sites.templates.list answers with source shared-item.') }),
]);

const TEMPLATE_ITEM_KINDS = ['site', 'form'] as const;

interface SharedCopy {
  objectId: string;
  name: string;
  saved: { userName: string | null; subAccountName: string | null } | null;
  type?: string;
  definition?: unknown;
}

const savedOf = (copy: SharedCopy): TemplateCard['saved'] => (copy.saved === null ? null : { by: copy.saved.userName, from: copy.saved.subAccountName });

async function sharedTemplateCards(context: ToolContext): Promise<TemplateCard[]> {
  const asked = await context.tools.call(COPIES_LIST, { kinds: [...TEMPLATE_ITEM_KINDS] });
  if (!asked.ok) return [];
  const copies = (asked.data as { copies: SharedCopy[] }).copies;
  if (copies.length === 0) return [];
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const ids = copies.map((c) => c.objectId);
  const found = await rows<{ id: string; type: string; updated_at: Date }>(
    db,
    `SELECT p.id, p.type, p.updated_at FROM sites_projects p
      WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.id = ANY ($3::uuid[]) AND p.deleted_at IS NULL AND p.purged_at IS NULL
     UNION ALL
     SELECT f.id, f.kind AS type, f.updated_at FROM sites_forms f
       JOIN sites_projects p ON p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.id = f.project_id
      WHERE f.sub_account_id = $1 AND f.account_id = $2 AND f.id = ANY ($3::uuid[]) AND p.deleted_at IS NULL AND p.purged_at IS NULL`,
    [place.subAccountId, place.accountId, ids],
  );
  const byId = new Map(found.map((row) => [row.id, row]));
  return copies.flatMap((copy): TemplateCard[] => {
    const row = byId.get(copy.objectId);
    const type = PROJECT_TYPES.find((t) => t === (copy.type ?? row?.type));
    if (type === undefined || (copy.type === undefined && row === undefined)) return [];
    const updatedAt = copy.type === undefined ? (row?.updated_at.toISOString() ?? null) : null;
    return [{ id: copy.objectId, type, name: copy.name, description: null, category: null, tags: [], source: 'shared-item', updatedAt, preview: { kind: 'none' }, saved: savedOf(copy) }];
  });
}

export function projectTools(deps: Deps & { network: Network }): AnyTool[] {
  const out = (row: ProjectRow) => projectOut(deps, row);

  async function fromSharedTemplate(context: ToolContext, type: z.infer<typeof ProjectType>, name: string, id: string): Promise<{ row: ProjectRow; warnings: string[] }> {
    const notShared = () => refuse([{ path: 'start.id', message: 'That is not a template the Account shared here: pass the id of a card sites.templates.list answers with source shared-item.' }]);
    const asked = await context.tools.call(COPIES_LIST, { objectIds: [id], definitions: true });
    const copy = asked.ok ? (asked.data as { copies: SharedCopy[] }).copies.find((c) => c.objectId === id) : undefined;
    if (copy === undefined) return notShared();
    const db = dbOf(context);
    const place = placeOf(context.tenant);
    const now = nowIso(deps);
    if (copy.type !== undefined) {
      const site = copy.definition !== null && typeof copy.definition === 'object' ? (copy.definition as { site?: unknown }).site : undefined;
      const work = Work.safeParse(site);
      if (!work.success) {
        const issue = work.error.issues[0];
        refuse([{ path: 'start.id', message: `That template holds no site this place can copy (${issue === undefined ? 'its definition' : `${issue.path.map(String).join('.') || 'its definition'}: ${issue.message}`}): ask the Account to publish it again from a project.` }]);
      }
      if (work.data.type !== type) refuse([{ path: 'type', message: `That template is a ${work.data.type}, not a ${type}: pass type ${work.data.type}.` }]);
      const copied = await copiedWork(deps, context, db, place, work.data, await brandStyles(context));
      checked(copied.files);
      const projectId = uuidv7();
      await insertNewProject(context, db, place, projectId, { name, type: work.data.type, origin: { kind: 'copy' } }, copied.files, now);
      return { row: await requireProject(db, place, projectId, now), warnings: copied.warnings };
    }
    const form = await loadForm(db, place, id);
    if (form !== null) {
      if (form.kind !== type) refuse([{ path: 'type', message: `That template is a ${form.kind}, not a ${type}: pass type ${form.kind}.` }]);
      const made = await copyForm(deps, context, db, place, { kind: form.kind, name, draft: copiedDraft(form.draft) });
      return { row: await requireProject(db, place, made.project_id, now), warnings: [] };
    }
    return notShared();
  }

  const item = (row: ProjectRow): z.input<typeof ListItem> => ({
    id: row.id,
    type: row.type,
    name: row.name,
    status: row.live !== null && row.deleted_at === null ? 'published' : 'draft',
    domain: row.domain,
    url: row.domain !== null ? `https://${row.domain}/` : siteUrl(deps, row.site_key),
    formId: row.form_id,
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
  });

  const create = recordTool({
    name: 'sites.projects.create',
    title: 'Create a site, funnel or other project',
    mcp: { core: true },
    askedAs: ['start a website', 'create a website', 'make a website', 'build a website', 'start a website from a template', 'new website'],
    description: `Use this to start a Site, funnel or other project (${PROJECT_TYPES.join(', ')}) as an unpublished draft in the Brand's styles: blank, from a template (sites.templates.list: start { kind: "template", templateId } for a ready-made one, { kind: "shared-item", id } for one the Account shared here), or by importing a public page, whose layout, text and images become components while its scripts and forms are dropped and named in notes. Then write it with sites.files.write (and add pages with sites.pages.create), preview it with sites.previews.create and publish it with sites.projects.publish. It comes with a style file and the pages its type needs (a funnel: one step). A form, survey or quiz starts blank with its form (formId), whose fields sites.forms.update sets, or from a template the Account shared, keeping its fields, design and scoring. A website, funnel or store past the Account's Plan's Site limit (Free: 1 in a Sub-account) is refused, naming the limit and the Plan that allows more.`,
    input: z.object({ type: z.string(), name: z.string().trim().min(1).max(255), start: Start.optional() }),
    output: Project.extend({ warnings: z.array(z.string()).optional().describe('What a start from a shared template left out, such as a style token the rules refuse now.') }),
    tables: ['sites_projects', 'sites_versions', 'sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    includes: ['brands.theme.get', 'custom-fields.list', 'sending-businesses.list', COPIES_LIST, ACCOUNT_PLAN_LIMIT],
    examples: [
      { type: 'funnel', name: 'Spring sale' },
      { type: 'website', name: 'Acme home', start: { kind: 'template', templateId: 'local-business' } },
      { type: 'form', name: 'New patient form', start: { kind: 'shared-item', id: EXAMPLE_ID } },
    ],
    handler: async (input, context) => {
      const type = (PROJECT_TYPES as readonly string[]).includes(input.type) ? (input.type as z.infer<typeof ProjectType>) : null;
      if (type === null) refuse([{ path: 'type', message: `There is no project type "${input.type}". The types are: ${PROJECT_TYPES.join(', ')}.` }]);
      const start = input.start ?? { kind: 'blank' as const };
      if (start.kind === 'shared-item') {
        const made = await fromSharedTemplate(context, type, input.name, start.id);
        return made.warnings.length > 0 ? { ...out(made.row), warnings: made.warnings } : out(made.row);
      }
      const kind = FORM_KINDS.find((k) => k === type);
      if (kind !== undefined && start.kind !== 'blank') refuse([{ path: start.kind === 'import' ? 'start.url' : 'start.templateId', message: `A ${kind} starts blank: leave start out, then set its fields with sites.forms.update, or make it with its fields at once with ${FORM_CREATORS[kind]}.` }]);
      const from = start.kind === 'template' ? findTemplate(start.templateId) : undefined;
      if (start.kind === 'template' && !from) refuse([{ path: 'start.templateId', message: `There is no template "${start.templateId}". The templates are: ${TEMPLATES.map((t) => t.id).join(', ')}.` }]);
      if (from && from.type !== type) refuse([{ path: 'start.templateId', message: `The template ${from.name} is a ${from.type}, not a ${type}.` }]);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      if (kind !== undefined) {
        const made = await makeForm(deps, context, dbOf(context), place, kind, { name: input.name });
        return out(await requireProject(dbOf(context), place, made.project_id, now));
      }
      const id = uuidv7();
      const tokens = await brandStyles(context);
      let files;
      if (start.kind === 'import') {
        const imported = await context.outside(() => importPage(deps.network, start.url), { again: 'reads' });
        if ('problem' in imported) refuse([{ path: 'start.url', message: imported.problem }]);
        files = startFiles(type, input.name, id, tokens, undefined, imported.notes, imported.pages);
      } else {
        files = startFiles(type, input.name, id, tokens, from);
      }
      checked(files);
      const write = dbOf(context);
      const origin = from ? { kind: 'template' as const, template: from.id } : start.kind === 'import' ? { kind: 'import' as const, url: start.url } : { kind: 'blank' as const };
      await insertNewProject(context, write, place, id, { name: input.name, type, origin }, files, now);
      return out(await requireProject(write, place, id, now));
    },
  });

  const get = recordTool({
    name: 'sites.projects.get',
    title: 'Read a project',
    description: "A project as its draft is now: its type, status (draft or published), the draft's version, its style file, its own components, its pages with their documents, addresses and SEO details, its languages and its live site. One in the trash reads too, until it is purged.",
    input: z.object({ id: Id }),
    output: Project,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => out(await requireProject(dbOf(context), placeOf(context.tenant), input.id, nowIso(deps), { trash: true })),
  });

  const list = recordTool({
    name: 'sites.projects.list',
    title: 'List sites and page projects',
    mcp: { core: true },
    description: `Use this to find the Sub-account's Sites, funnels and other projects, with each one's id. Every project of the Sub-account in one list, newest change first, with its status, domain and last change: by type (${LIST_TYPES.join(', ')}), by status (draft or published), by words of its name or its type's familiar name ("funnels"), or the trash.`,
    input: z.object({ ...PageInput, type: z.string().optional(), query: z.string().max(200).optional(), status: z.enum(['draft', 'published']).optional(), trash: queryBoolean().optional() }),
    output: z.object({ projects: z.array(ListItem), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ limit: 50 }, { type: 'funnel', status: 'published' }],
    handler: async (input, context) => {
      let type: (typeof LIST_TYPES)[number] | null = null;
      if (input.type !== undefined && input.type.trim() !== '') {
        type = (LIST_TYPES as readonly string[]).includes(input.type) ? (input.type as (typeof LIST_TYPES)[number]) : null;
        if (type === null) refuse([{ path: 'type', message: `There is no type "${input.type}". The types are: ${LIST_TYPES.join(', ')}.` }]);
      }
      const query = input.query?.trim() ?? '';
      const byName = query === '' ? null : typeNamed(query) === null ? query : null;
      const queryType = query === '' ? null : typeNamed(query);
      const key = listKey({ list: 'sites.projects.list', type, query, status: input.status ?? null, trash: input.trash ?? false });
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const want = type ?? queryType;
      if (want === 'chat-widget' || want === 'qr-code') return { projects: [], cursor: null };
      const found = await listProjects(
        dbOf(context),
        placeOf(context.tenant),
        nowIso(deps),
        { types: want === null ? null : [want], published: input.status === undefined ? null : input.status === 'published', search: byName, trash: input.trash ?? false },
        limit,
        offset,
      );
      return { projects: found.slice(0, limit).map(item), cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const remove = recordTool({
    name: 'sites.projects.delete',
    title: 'Delete projects',
    description: `Moves projects (id, or ids) to the trash for 30 days, unpublishing each at once, with their pages, versions and submissions; their domains stay reserved for them. Restore one with sites.projects.restore. An internal agent deleting more than ${AGENT_BULK_LIMIT} in one call waits for a person.`,
    input: z.object({ id: Id.optional(), ids: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Id).max(500)).optional() }),
    output: z.object({ deleted: z.array(z.object({ id: Id, deletedAt: BoundedInstant, purgeAt: BoundedInstant })) }),
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'bulk-delete', appliesTo: (input) => new Set([...(input.ids ?? []), ...(input.id ? [input.id] : [])]).size > AGENT_BULK_LIMIT },
    examples: [{ id: EXAMPLE_ID }, { ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const ids = [...new Set([...(input.id ? [input.id] : []), ...(input.ids ?? [])])];
      if (ids.length === 0) refuse([{ path: 'id', message: 'Name the project to delete (id), or several (ids).' }]);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const found: ProjectRow[] = [];
      for (const id of ids) found.push(await requireProject(db, place, id, now, { lock: true, trash: true }));
      const live = found.filter((row) => row.deleted_at === null);
      const answer = (rows_: ProjectRow[]) => ({ deleted: rows_.map((row) => ({ id: row.id, deletedAt: row.deleted_at?.toISOString() ?? now, purgeAt: row.purge_at?.toISOString() ?? now })) });
      if (live.length === 0) return kept(context, answer(found));
      const purgeAt = purgeAtFrom(deps.now());
      const done = new Map<string, ProjectRow>();
      for (const row of live) done.set(row.id, await changeProject(context, db, place, row, { ...stateOf(row), live: null, deletedAt: now, purgeAt }, now));
      return answer(found.map((row) => done.get(row.id) ?? row));
    },
  });

  const restore = recordTool({
    name: 'sites.projects.restore',
    title: 'Restore a project from the trash',
    description: "Brings a project back from the trash, within 30 days of its delete, as an unpublished draft with its pages, versions, submissions and domain; publishing it serves its addresses again. A website, funnel or store past the Account's Plan's Site limit is refused, as sites.projects.create is.",
    input: z.object({ id: Id }),
    output: Project,
    tables: ['sites_projects'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.id, now, { lock: true, trash: true });
      if (row.deleted_at === null) return kept(context, out(row));
      if (isSite(row.type)) await requireSiteRoom(context, db, place, 'id');
      return out(await changeProject(context, db, place, row, { ...stateOf(row), live: null, deletedAt: null, purgeAt: null }, now));
    },
  });

  const rename = recordTool({
    name: 'sites.projects.rename',
    title: 'Rename a project',
    description:
      "Gives a project a new name, as the list, the editor and the Activity log show it; a form, survey or quiz's own name changes with it. Its addresses, pages, versions and what is live stay as they are. Undo brings the old name back.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(255) }),
    output: Project,
    tables: ['sites_projects', 'sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Spring offer' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.id, now, { lock: true });
      const form = row.form_id === null ? null : await requireForm(db, place, row.form_id, { lock: true });
      if (row.name === input.name && (form === null || form.name === input.name)) return kept(context, out(row));
      const renamed = row.name === input.name ? row : await changeProject(context, db, place, row, { ...stateOf(row), name: input.name }, now);
      if (form !== null && form.name !== input.name) await changeForm(context, db, place, form, { ...formStateOf(form), name: input.name }, now);
      return out(renamed);
    },
  });

  const empty = recordTool({
    name: 'sites.trash.empty',
    title: 'Empty the sites trash',
    description: 'Purges the projects in the trash now (all of them, or the ones named), for good, with their pages, versions and builds: none can be restored afterwards. An internal agent waits for a person, who sees which projects go.',
    input: z.object({ ids: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Id).max(500)).optional() }),
    output: z.object({ purged: z.number().int().nonnegative(), names: z.array(z.string()) }),
    tables: ['sites_projects', 'sites_versions', 'sites_builds'],
    actionClass: 'irreversible',
    undo: { none: 'Purged projects are gone for good.' },
    permission: { module: MODULE, action: 'delete' },
    sensitive: { kind: 'permanent' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      if (input.ids !== undefined) for (const id of input.ids) await requireProject(db, place, id, now, { trash: true });
      const purged = await rows<{ id: string; name: string; row_version: string; state: ProjectState }>(
        db,
        `UPDATE sites_projects p SET purged_at = $3, version = p.version + 1
         WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NOT NULL AND p.purged_at IS NULL AND p.purge_at > $3
           AND ($4::uuid[] IS NULL OR p.id = ANY ($4::uuid[]))
         RETURNING p.id, p.name, (p.version - 1)::text AS row_version,
           json_build_object('name', p.name, 'type', p.type, 'draftVersion', p.draft_version, 'lastVersion', p.last_version, 'live', p.live, 'origin', p.origin,
             'deletedAt', p.deleted_at, 'purgeAt', p.purge_at) AS state`,
        [place.subAccountId, place.accountId, now, input.ids ?? null],
      );
      if (purged.length > 0) {
        const ids = purged.map((p) => p.id);
        await db.query(`UPDATE sites_versions SET files = '{}'::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND project_id = ANY ($3::uuid[])`, [place.subAccountId, place.accountId, ids]);
        await db.query(`UPDATE sites_builds SET files = '{}'::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND project_id = ANY ($3::uuid[])`, [place.subAccountId, place.accountId, ids]);
      }
      for (const p of purged) changed(context, PROJECT_KIND, p.id, { value: p.state, version: Number(p.row_version) }, { value: { ...p.state, purgedAt: now }, version: Number(p.row_version) + 1 });
      context.activity.event({ type: 'sites.trash.emptied', schemaVersion: 1, data: { purged: purged.length, projectIds: purged.map((p) => p.id) } });
      return { purged: purged.length, names: purged.map((p) => p.name) };
    },
  });

  const emptyPreview = recordTool({
    name: 'sites.trash.empty.preview',
    title: 'What emptying the sites trash would purge',
    description: 'The projects sites.trash.empty would purge for good (all of the trash, or the ones named), by name, before anyone confirms: none of them can be restored afterwards.',
    input: z.object({ ids: z.preprocess((v) => (v === undefined || Array.isArray(v) ? v : [v]), z.array(Id).max(500)).optional() }),
    output: z.object({ projects: z.array(z.object({ id: Id, name: z.string(), deletedAt: BoundedInstant })), purges: z.number().int().nonnegative(), restorable: z.literal(false) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<{ id: string; name: string; deleted_at: Date }>(
        db,
        `SELECT id, name, deleted_at FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NOT NULL AND purged_at IS NULL AND purge_at > $3
           AND ($4::uuid[] IS NULL OR id = ANY ($4::uuid[])) ORDER BY deleted_at DESC LIMIT 200`,
        [place.subAccountId, place.accountId, nowIso(deps), input.ids ?? null],
      );
      return { projects: found.map((p) => ({ id: p.id, name: p.name, deletedAt: p.deleted_at.toISOString() })), purges: found.length, restorable: false as const };
    },
  });

  const templates = recordTool({
    name: 'sites.templates.list',
    title: 'List templates',
    mcp: { core: true },
    askedAs: ['website templates', 'site templates'],
    description:
      'Use this to find a template to start a Site, funnel, form, survey or quiz from, by type or words: ready-made projects (source built-in: pass to sites.projects.create as start { kind: "template", templateId }) and the ones the Account saved and shared here (source shared-item, with who saved each from which Sub-account: start { kind: "shared-item", id }), also as template cards (cards).',
    input: templateListInput({ type: ProjectType.optional() }),
    output: z.object({ templates: z.array(z.object({ id: z.string(), name: z.string(), type: ProjectType, description: z.string(), source: z.enum(['library', 'shared-item']) })) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [COPIES_LIST],
    examples: [{}, { type: 'funnel' }, { type: 'form', source: 'shared-item' }],
    handler: async (input, context) => {
      const card = (t: (typeof TEMPLATES)[number]): TemplateCard => ({ id: t.id, type: t.type, name: t.name, description: t.description, category: null, tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } });
      const wanted = (c: TemplateCard) => (input.type === undefined || c.type === input.type) && cardMatches(c, input);
      const shared = input.source === undefined || input.source === 'shared-item' ? (await sharedTemplateCards(context)).filter(wanted) : [];
      const found = TEMPLATES.filter((t) => wanted(card(t)));
      return {
        templates: [
          ...shared.map((c) => ({ id: c.id, name: c.name, type: c.type as z.infer<typeof ProjectType>, description: c.description ?? '', source: 'shared-item' as const })),
          ...found.map((t) => ({ id: t.id, name: t.name, type: t.type, description: t.description, source: 'library' as const })),
        ],
        cards: [...shared, ...found.map(card)],
        nextCursor: null,
      };
    },
  });

  return [create, get, list, remove, restore, rename, empty, emptyPreview, templates];
}
