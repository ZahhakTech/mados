// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { SCOPED_PREFIX, type ScopedCredentialLookup } from '@mados/identity';
import type { Pool } from 'pg';
import { EXAMPLE_ID, Id, dbOf, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { tokenRef } from '@mados/pages';
import { atAccountPrice, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { DictationAudio } from '@mados/shared';
import * as z from 'zod';
import { nowIso, type Deps } from '../deps.ts';
import { customName, pageOf, siteOf, type Files, type SiteNode } from '../format.ts';
import { propLabel } from '../prop-labels.ts';
import { librarySpec } from '../library.ts';
import { readComponent } from '../components.ts';
import { Instant } from '../schemas.ts';
import { refuse } from '../save.ts';
import { MODULE, requireProject } from '../store.ts';
import { editorComponents } from '../render/sandbox.ts';
import type { TenantDatabase } from '@mados/db';

export const EDITOR_SECONDS = 60 * 60;

const bundled = new Map<string, Promise<string>>();

export const EDITOR_TOOLS: readonly string[] = ['sites.editor.forms', 'sites.editor.generation', 'sites.editor.media', 'sites.editor.media.upload', 'sites.files.read', 'sites.files.write', 'sites.pages.update', 'sites.previews.create', 'sites.projects.publish', 'sites.studio.ask', 'sites.studio.runs.get', 'sites.studio.runs.discard', 'sites.versions.list', 'sites.versions.restore', 'sites.editor.components', 'sites.editor.transcribe'];

export function editorCredentials(reader: Pool, now: () => number, editor?: { scheme: string; domain: string }): ScopedCredentialLookup {
  return {
    async find(query) {
      const { rows } = await reader.query<{ sub_account_id: string; project_id: string; principal_id: string; expires_at: Date; created_at: Date; site_key: string | null }>(
        `SELECT e.sub_account_id::text, e.project_id::text, e.principal_id, e.expires_at, e.created_at, p.site_key FROM sites_editor_sessions e
           LEFT JOIN sites_projects p ON p.sub_account_id = e.sub_account_id AND p.account_id = e.account_id AND p.id = e.project_id
         WHERE e.token_hash = $1 AND e.account_id = $2 AND e.principal_kind = 'user' AND e.closed_at IS NULL AND e.expires_at > $3`,
        [query.secretHash, query.accountId, new Date(now())],
      );
      const found = rows[0];
      if (!found) return null;
      const origin = editor !== undefined && found.site_key !== null ? { origin: `${editor.scheme}://${found.site_key}.${editor.domain}` } : {};
      return { userId: found.principal_id, openedAt: found.created_at.getTime(), subAccountId: found.sub_account_id, tools: EDITOR_TOOLS, object: found.project_id, expiresAt: found.expires_at.getTime(), ...origin };
    },
  };
}

export const projectOfInput = (input: { projectId: string }): string => input.projectId;

export const hashEditorToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface EditorDeps extends Deps {
  db: Pick<TenantDatabase, 'withTenantClient'>;
  editorDomain: string;
}

interface Holder {
  principal_kind: string;
  principal_id: string;
  name: string;
}

const sameCaller = (context: ToolContext, holder: Pick<Holder, 'principal_kind' | 'principal_id'>) =>
  holder.principal_kind === context.tenant.principal.kind && holder.principal_id === context.tenant.principal.id;

async function holderOf(db: ClientBase, place: Place, projectId: string, pageId: string, now: string): Promise<Holder | null> {
  const found = await one<Holder>(
    db,
    `SELECT principal_kind, principal_id, name FROM sites_editor_sessions
     WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND page_id = $4 AND mode = 'edit' AND closed_at IS NULL AND expires_at > $5
     ORDER BY created_at LIMIT 1`,
    [place.subAccountId, place.accountId, projectId, pageId, now],
  );
  return found ?? null;
}

export async function checkLocks(context: ToolContext, db: ClientBase, place: Place, projectId: string, pageIds: readonly string[], now: string, madeFor?: { kind: string; id: string }): Promise<void> {
  for (const pageId of new Set(pageIds)) {
    const holder = await holderOf(db, place, projectId, pageId, now);
    const theirs = madeFor !== undefined && holder !== null && holder.principal_kind === madeFor.kind && holder.principal_id === madeFor.id;
    if (holder && !theirs && !sameCaller(context, holder)) {
      refuse([{ path: 'expectedVersion', message: `${holder.name} is editing this page in the visual editor, so it cannot be saved now; nothing of their work is overwritten. Try again once they leave the page.` }]);
    }
  }
}

export function pagesTouched(before: Files, after: Files): string[] {
  const ids = new Set<string>();
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[path] === after[path]) continue;
    const id = /^(?:pages|content\/[a-z]{2})\/([0-9a-f-]{36})\.json$/.exec(path)?.[1];
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

export function partsOf(files: Files, pageId: string): { path: string; type: string; editable: boolean; custom: boolean; controls: string[]; labels: Record<string, string>; overrides: string[] }[] {
  const page = pageOf(files, pageId);
  if (!page) return [];
  const custom = new Map<string, { name: string; label: string | null }[]>();
  for (const [path, source] of Object.entries(files)) {
    if (!path.startsWith('components/')) continue;
    const info = readComponent(path, source).info;
    if (info) custom.set(info.name, info.editable.map((e) => ({ name: e.name, label: e.label })));
  }
  const out: ReturnType<typeof partsOf> = [];
  const walk = (nodes: readonly SiteNode[], base: string) => {
    nodes.forEach((node, i) => {
      const path = `${base}.${i}`;
      const spec = librarySpec(node.type);
      const name = customName(node.type);
      const props = node.props ?? {};
      const overrides = (spec?.props ?? []).filter((p) => p.token !== null && props[p.name] !== undefined && tokenRef(props[p.name]) === null).map((p) => p.token as string);
      const controls = spec ? spec.props.map((p) => ({ name: p.name, label: null })) : (custom.get(name ?? '') ?? []);
      out.push({ path, type: node.type, editable: spec !== undefined, custom: name !== null, controls: controls.map((c) => c.name), labels: Object.fromEntries(controls.map((c) => [c.name, propLabel(c.name, c.label)])), overrides });
      if (node.children) walk(node.children, `${path}.children`);
    });
  };
  walk(page.body, 'body');
  return out;
}

export function editorTools(deps: EditorDeps): AnyTool[] {
  const open = recordTool({
    name: 'sites.editor.open',
    title: 'Open a page in the visual editor',
    description:
      "Opens a page of a project (its first page unless named) in the visual editor, which runs on the editor's own domain, a host for this project that holds no app session. It answers the editor's address and a token, living at most an hour, that reads, saves and previews this one project only, which the app hands the editor. One person edits a page at a time: while someone else edits it, or without the right to edit, it opens read-only (lockedBy names who edits). It also answers the page's parts as the editor shows them: library components as editable parts, custom code as one block with its controls, and the tokens each part overrides.",
    input: z.object({ projectId: Id, pageId: Id.optional() }),
    output: z.object({
      id: Id,
      url: z.url(),
      token: z.string(),
      expiresAt: Instant,
      mode: z.enum(['edit', 'read-only']),
      lockedBy: z.object({ kind: z.string(), id: z.string(), name: z.string() }).nullable(),
      pageId: Id,
      parts: z.array(z.object({ path: z.string(), type: z.string(), editable: z.boolean(), custom: z.boolean(), controls: z.array(z.string()), labels: z.record(z.string(), z.string()), overrides: z.array(z.string()) })),
    }),
    tables: [],
    answersCredential: 'an editor token that reads, saves and previews the project as the caller for an hour',
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['users.get'],
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now);
      const pages = siteOf(row.files).pages;
      const pageId = input.pageId ?? pages[0]?.id;
      if (pageId === undefined || !pages.some((p) => p.id === pageId)) throw notFound();
      const mayEdit = (await context.mayDo?.(MODULE, 'edit')) ?? false;
      const holder = await holderOf(db, place, row.id, pageId, now);
      const lockedBy = holder && !sameCaller(context, holder) ? holder : null;
      const mode = mayEdit && lockedBy === null ? ('edit' as const) : ('read-only' as const);
      const { kind, id, onBehalfOf } = context.tenant.principal;
      let name = kind === 'user' ? id : 'An assistant';
      const person = kind === 'user' ? id : onBehalfOf;
      if (person !== undefined) {
        const user = await context.tools.call('users.get', { id: person });
        if (user.ok) {
          const named = (user.data as { name?: unknown }).name;
          if (typeof named === 'string' && named !== '') name = named;
        }
        if (kind !== 'user') name = `An assistant for ${name}`;
      }
      const token = `${SCOPED_PREFIX}${randomBytes(32).toString('base64url')}`;
      const sessionId = uuidv7();
      const expiresAt = new Date(deps.now() + EDITOR_SECONDS * 1000);
      context.keep(async (tx) => {
        await tx.query(
          `INSERT INTO sites_editor_sessions (sub_account_id, account_id, id, project_id, page_id, token_hash, principal_kind, principal_id, on_behalf_of, name, mode, expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [place.subAccountId, place.accountId, sessionId, row.id, pageId, hashEditorToken(token), kind, id, onBehalfOf ?? null, name, mode, expiresAt, new Date(deps.now())],
        );
      });
      return {
        id: sessionId,
        url: `${deps.sitesScheme}://${row.site_key}.${deps.editorDomain}/?page=${pageId}`,
        token,
        expiresAt: expiresAt.toISOString(),
        mode,
        lockedBy: lockedBy === null ? null : { kind: lockedBy.principal_kind, id: lockedBy.principal_id, name: lockedBy.name },
        pageId,
        parts: partsOf(row.files, pageId),
      };
    },
  });

  const close = recordTool({
    name: 'sites.editor.close',
    title: 'Leave the visual editor',
    description: "Ends an editor session when its person leaves the page: its token stops working and the page's edit lock is released, so the next person may edit it. A session already ended stays as it is.",
    input: z.object({ token: z.string().min(1).max(200) }),
    output: z.object({ closed: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ token: 'editor-token' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const { kind, id } = context.tenant.principal;
      const where = 'sub_account_id = $1 AND account_id = $2 AND token_hash = $3 AND principal_kind = $4 AND principal_id = $5 AND closed_at IS NULL';
      const args = [place.subAccountId, place.accountId, hashEditorToken(input.token), kind, id];
      const open = await one<{ id: string }>(dbOf(context), `SELECT id FROM sites_editor_sessions WHERE ${where}`, args);
      if (!open) return { closed: false };
      context.keep(async (tx) => {
        await tx.query(`UPDATE sites_editor_sessions SET closed_at = $6 WHERE ${where}`, [...args, new Date(deps.now())]);
      });
      return { closed: true };
    },
  });

  const forms = recordTool({
    name: 'sites.editor.forms',
    title: "List the forms a page's Form block may place",
    description: "The Sub-account's forms by name, for the visual editor's Form block, which places one by name: the editor's token reads them on its project, as it may list no projects.",
    input: z.object({ projectId: Id }),
    output: z.object({ forms: z.array(z.object({ name: z.string(), formId: Id })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireProject(db, place, input.projectId, nowIso(deps));
      const found = await rows<{ name: string; form_id: string }>(
        db,
        `SELECT p.name, f.id::text AS form_id FROM sites_projects p JOIN sites_forms f ON f.sub_account_id = p.sub_account_id AND f.account_id = p.account_id AND f.project_id = p.id
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.type = 'form' AND p.deleted_at IS NULL ORDER BY p.name LIMIT 500`,
        [place.subAccountId, place.accountId],
      );
      return { forms: found.map((f) => ({ name: f.name, formId: f.form_id })) };
    },
  });

  const media = recordTool({
    name: 'sites.editor.media',
    title: "List the media library's pictures for a page",
    description: "The Sub-account's media library pictures, newest first, by name (query finds any part of it), each with its public address to place on a page: the visual editor's picture picker reads them with its token on its project, as it may read no media library tool itself.",
    input: z.object({ projectId: Id, query: z.string().max(255).optional() }),
    output: z.object({ pictures: z.array(z.object({ id: Id, name: z.string(), url: z.string(), width: z.number().nullable(), height: z.number().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: projectOfInput,
    includes: ['media.files.search'],
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      if (!((await context.mayDo?.('media', 'view')) ?? false)) return { pictures: [] };
      const found = await context.tools.call('media.files.search', { kind: 'image', limit: 60, ...(input.query ? { query: input.query } : {}) });
      if (!found.ok) return { pictures: [] };
      const files = (found.data as { files: { id: string; name: string; publicUrl: string; width: number | null; height: number | null }[] }).files;
      return { pictures: files.map((f) => ({ id: f.id, name: f.name, url: f.publicUrl, width: f.width, height: f.height })) };
    },
  });

  const mediaUpload = recordTool({
    name: 'sites.editor.media.upload',
    title: 'Upload a picture for a page',
    description: "Adds a picture to the Sub-account's media library from the visual editor (the editor's token, on its project, uploads nothing else) and answers its public address to place on a page. The library checks it as any upload: its real type read from its bytes, at most 5 MB here.",
    input: z.object({ projectId: Id, name: z.string().trim().min(1).max(200), contentType: z.string().regex(/^image\/(png|jpeg|webp|gif|svg\+xml)$/, 'A picture: PNG, JPEG, WebP, GIF or SVG.'), contentBase64: z.string().max(7_000_000) }),
    output: z.object({ id: Id, name: z.string(), url: z.string() }),
    tables: ['media_files', 'media_file_versions', 'owned_files', 'record_file_blobs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    limitedObject: projectOfInput,
    includes: ['media.files.upload'],
    examples: [{ projectId: EXAMPLE_ID, name: 'hero.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' }],
    handler: async (input, context) => {
      await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      if (!((await context.mayDo?.('media', 'create')) ?? false)) throw new ToolError({ code: 'forbidden', message: 'Uploading a picture needs the right to add files to the media library.' });
      const made = await context.tools.call('media.files.upload', { name: input.name, contentType: input.contentType, contentBase64: input.contentBase64 });
      if (!made.ok) throw new ToolError(made.error);
      const file = made.data as { id: string; name: string; publicUrl: string };
      return { id: file.id, name: file.name, url: file.publicUrl };
    },
  });

  const components = recordTool({
    name: 'sites.editor.components',
    title: "Load a project's components for the editor",
    description: "The project's own components as one browser module for the visual editor's canvas, which mounts each where a page places it (its own React, the site packages): the draft's, bundled once per version. A component that does not bundle answers problem and none.",
    input: z.object({ projectId: Id }),
    output: z.object({ names: z.array(z.string()), components: z.array(z.object({ name: z.string(), controls: z.array(z.object({ name: z.string(), label: z.string() })) })), module: z.string(), problem: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: projectOfInput,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      const infos = Object.keys(row.files).filter((path) => path.startsWith('components/')).flatMap((path) => readComponent(path, row.files[path] ?? '').info ?? []).sort((a, b) => a.name.localeCompare(b.name));
      const names = infos.map((info) => info.name);
      const listed = infos.map((info) => ({ name: info.name, controls: info.editable.map((e) => ({ name: e.name, label: propLabel(e.name, e.label) })) }));
      if (names.length === 0) return { names, components: listed, module: '', problem: null };
      const key = `${row.id}:${row.draft_version}`;
      let module = bundled.get(key);
      if (!module) {
        const files = row.files;
        module = context.outside(() => editorComponents(files, names), { again: 'reads' });
        bundled.set(key, module);
        if (bundled.size > 20) bundled.delete(bundled.keys().next().value ?? key);
      }
      try {
        return { names, components: listed, module: await module, problem: null };
      } catch (error) {
        bundled.delete(key);
        return { names, components: listed, module: '', problem: String((error as Error).message ?? error).split('\n')[0]?.slice(0, 500) ?? 'The components did not bundle.' };
      }
    },
  });

  const transcribe = recordTool({
    name: 'sites.editor.transcribe',
    title: 'Write down what was said, in the editor',
    description: "Use this from the visual editor's Ask AI box to turn a short recording (at most about a minute) into text the person reads before sending. Nothing is saved; it is charged to the Wallet as AI (ai.speech.transcribe), and refused when drafting is switched off.",
    input: z.object({
      projectId: Id,
      audio: DictationAudio,
    }),
    output: z.object({ text: z.string() }),
    tables: ['ai_calls'],
    actionClass: 'irreversible',
    undo: { none: 'Writing down what was said saves nothing; what the model call cost stays charged.' },
    spends: { estimate: atAccountPrice([['ai', 1]], { amountMicros: 30_000, currency: 'USD', description: 'Writing down what was said, a few cents at most' }) },
    permission: { module: MODULE, action: 'edit' },
    limitedObject: projectOfInput,
    includes: ['ai.speech.transcribe'],
    examples: [{ projectId: EXAMPLE_ID, audio: { name: 'spoken.webm', contentType: 'audio/webm', contentBase64: 'GkXfow==' } }],
    handler: async (input, context) => {
      await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      const heard = await context.tools.call('ai.speech.transcribe', { audio: input.audio });
      if (!heard.ok) throw new ToolError(heard.error);
      return { text: (heard.data as { text: string }).text };
    },
  });
  return [open, close, forms, media, mediaUpload, components, transcribe];
}
