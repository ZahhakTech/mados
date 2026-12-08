// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, dbOf, kept, notFound, placeOf, recordTool, type Place } from '@mados/record-core';
import { ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere, openedFor, opens, type OfferData, type OfferItem } from '../access.ts';
import { PAGE_LINK, pageHolders, publishedPageLink, type PageData } from '../pages.ts';
import { portalOfPlace, PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, getObject, insertObject, listObjects, logObject, updateObject, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER, nameOf, unique } from './common.ts';
import { offerData } from './offers.ts';
import { memberPart } from './portal.ts';

const MemberPageOut = z.object({
  id: Id,
  name: z.string(),
  projectId: Id,
  pageId: Id,
  offerIds: z.array(Id),
  status: z.enum(['draft', 'published']),
  url: z.string().nullable(),
  publishedAt: Instant.nullable(),
  version: z.number().int(),
});

async function pageOut(context: ToolContext, db: ClientBase, place: Place, row: ObjectRow<Partial<PageData>>) {
  const base = await portalUrl(context, await portalOfPlace(db, place));
  return {
    id: row.id,
    name: row.name,
    projectId: row.data.projectId ?? '',
    pageId: row.data.pageId ?? '',
    offerIds: (await pageHolders(db, place, [row.id])).get(row.id) ?? [],
    status: row.status === 'published' ? ('published' as const) : ('draft' as const),
    url: base === null ? null : `${base.replace(/\/$/, '')}/pages/${row.id}`,
    publishedAt: row.data.publishedAt ?? null,
    version: Number(row.version),
  };
}

async function putBehind(context: ToolContext, db: ClientBase, place: Place, pageId: string, offerIds: readonly string[]): Promise<void> {
  for (const offerId of unique(offerIds)) {
    const before = await getObject<Partial<OfferData>>(db, place, 'offer', offerId, { lock: true });
    const was = offerData(before);
    if (was.items.some((i) => i.kind === 'page' && i.id === pageId)) continue;
    const items: OfferItem[] = [...was.items, { kind: 'page', id: pageId }];
    const after = await updateObject(db, place, before, context.now(), { data: { ...was, items } });
    logObject(context, before, after);
  }
}

async function sitesPage(context: ToolContext, projectId: string, pageId: string | undefined): Promise<string> {
  const read = await context.tools.call('sites.projects.get', { id: projectId });
  if (!read.ok) throw read.error.code === 'not_found' || read.error.code === 'forbidden' ? notFound() : new ToolError(read.error);
  const project = read.data as { pages: { id: string }[]; deletedAt: string | null };
  if (project.deletedAt !== null) throw notFound();
  const page = pageId === undefined ? project.pages[0] : project.pages.find((p) => p.id === pageId);
  if (!page) throw notFound();
  return page.id;
}

async function projectVersion(context: ToolContext, projectId: string): Promise<number> {
  const read = await context.tools.call('sites.projects.get', { id: projectId });
  if (!read.ok) throw read.error.code === 'not_found' || read.error.code === 'forbidden' ? notFound() : new ToolError(read.error);
  return (read.data as { version: number }).version;
}

export function pageTools(): AnyTool[] {
  const create = recordTool({
    name: 'memberships.pages.create',
    title: 'Make a member page',
    description:
      "Makes a member page as a draft: a page built in the one builder (an existing Sites project's page, or a new website project made for it), optionally behind Offers, which then hold it. Members see it only once it is published, and only those whose entitlement includes it.",
    input: z.object({ name: z.string().max(255), offerIds: z.array(Id).max(50).optional(), projectId: Id.optional(), pageId: Id.optional() }),
    output: MemberPageOut,
    tables: ['membership_objects', 'sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    includes: ['sites.projects.get', 'sites.projects.create', ...PORTAL_URL_CALLS],
    examples: [{ name: 'Recipes' }, { name: 'Recipes', offerIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = nameOf(input.name);
      for (const offerId of unique(input.offerIds ?? [])) await getObject(db, place, 'offer', offerId);
      let projectId = input.projectId;
      let pageId: string;
      if (projectId === undefined) {
        if (input.pageId !== undefined) throw notFound();
        const made = await context.tools.call('sites.projects.create', { type: 'website', name });
        if (!made.ok) throw new ToolError(made.error);
        const project = made.data as { id: string; pages: { id: string }[] };
        projectId = project.id;
        const first = project.pages[0];
        if (!first) throw new Error('a new website project came back with no page');
        pageId = first.id;
      } else {
        pageId = await sitesPage(context, projectId, input.pageId);
      }
      const row = await insertObject<PageData>(db, place, context.now(), { kind: 'page', status: 'draft', name, data: { projectId, pageId, publishedAt: null } });
      logObject(context, null, row);
      await putBehind(context, db, place, row.id, input.offerIds ?? []);
      return pageOut(context, db, place, row);
    },
  });

  const publish = recordTool({
    name: 'memberships.pages.publish',
    title: 'Publish a member page',
    description:
      "Publishes a member page as its Sites page is saved now, so Members whose entitlement includes it open that version in the portal at once, and nothing saved after reaches them until it is published again; offerIds puts it behind those Offers too. Publishing one already published at the page's latest version, behind the same Offers, changes nothing.",
    input: z.object({ id: Id, offerIds: z.array(Id).max(50).optional() }),
    output: MemberPageOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'publish' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS, 'sites.projects.get'],
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, offerIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<PageData>>(db, place, 'page', input.id, { lock: true });
      for (const offerId of unique(input.offerIds ?? [])) await getObject(db, place, 'offer', offerId);
      await putBehind(context, db, place, before.id, input.offerIds ?? []);
      const version = await projectVersion(context, before.data.projectId ?? '');
      if (before.status === 'published' && before.data.publishedVersion === version) {
        if (!context.activity.recorded) return kept(context, await pageOut(context, db, place, before));
        return pageOut(context, db, place, before);
      }
      const after = await updateObject(db, place, before, context.now(), { status: 'published', data: { ...before.data, publishedAt: new Date(context.now()).toISOString(), publishedVersion: version } });
      logObject(context, before, after);
      return pageOut(context, db, place, after);
    },
  });

  const unpublish = recordTool({
    name: 'memberships.pages.unpublish',
    title: 'Unpublish a member page',
    description:
      "Takes a member page back to draft: no Member opens it until it is published again, and the links Members already got stop working at once (every preview link of its Sites project ends; staff make a new preview when they need one). The Offers keep holding it.",
    input: z.object({ id: Id }),
    output: MemberPageOut,
    tables: ['membership_objects', 'sites_previews'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'publish' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS, 'sites.projects.end-previews'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<PageData>>(db, place, 'page', input.id, { lock: true });
      if (before.status !== 'published') return kept(context, await pageOut(context, db, place, before));
      const after = await updateObject(db, place, before, context.now(), { status: 'draft' });
      logObject(context, before, after);
      const projectId = before.data.projectId ?? null;
      if (projectId !== null) {
        const ended = await context.tools.call('sites.projects.end-previews', { projectId });
        if (!ended.ok && ended.error.code !== 'not_found') throw new ToolError(ended.error);
      }
      return pageOut(context, db, place, after);
    },
  });

  const list = recordTool({
    name: 'memberships.pages.list',
    title: 'List member pages',
    description: 'The member pages, with the Sites page each is built in, the Offers that hold it, whether it is published and its portal address.',
    input: z.object({ status: z.enum(['draft', 'published']).optional() }),
    output: z.object({ pages: z.array(MemberPageOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS],
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await listObjects<Partial<PageData>>(db, place, 'page', input.status === undefined ? {} : { status: input.status });
      const pages = [];
      for (const row of found) pages.push(await pageOut(context, db, place, row));
      return { pages };
    },
  });

  const open = recordTool({
    name: 'memberships.pages.open',
    title: 'Open a member page',
    description:
      "A signed-in Member opens a published member page their entitlement includes: its name and a short-lived link to the page as it was published, on a host of its own that holds no session (its custom code runs sandboxed there). Anything else is not found, and holds nothing of the page.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, name: z.string(), url: z.string(), expiresAt: Instant }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: [PAGE_LINK],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPart(db, place, 'pages');
      const row = await getObject<Partial<PageData>>(db, place, 'page', input.id);
      if (row.status !== 'published' || !opens(await openedFor(db, place, contactId, context.now()), 'page', row.id)) throw notFound();
      const link = await publishedPageLink(context, row);
      if (!link) throw notFound();
      return { id: row.id, name: row.name, url: link.url, expiresAt: link.expiresAt };
    },
  });

  return [create, publish, unpublish, list, open];
}

