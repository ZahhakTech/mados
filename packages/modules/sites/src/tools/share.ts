// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac } from 'node:crypto';
import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, Id, changed, dbOf, kept, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { bearerText, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { STYLE_FILE, TOKEN_NAME, fileKind, stylesOf, tokenValueProblem, writeJson, type Files, type ProjectType } from '../format.ts';
import { FORM_KINDS, type Definition, type FormKind } from '../forms/definition.ts';
import { brandStyles, insertNewProject } from '../new-project.ts';
import { checked, refuse, saveFiles } from '../save.ts';
import { Project } from '../schemas.ts';
import { TEMPLATES, startFiles, template as findTemplate } from '../starters.ts';
import { MODULE, requireProject, type Origin, type ProjectRow } from '../store.ts';
import { CopiedDraft, copiedDraft, copyForm } from './forms.ts';

export const SHARE_KIND = 'sites-share';
const FORM_TYPES: readonly string[] = ['form', 'survey', 'quiz'];
const COPYABLE = ['website', 'funnel', 'store', 'webinar', 'blog'] as const;

export const Work = z.object({
  type: z.enum(COPYABLE),
  files: z.record(z.string().max(300), z.string()),
  forms: z.array(z.object({ id: Id, kind: z.enum(FORM_KINDS), name: z.string().trim().min(1).max(255), draft: CopiedDraft })).max(100),
});

interface ShareRow {
  generation: number;
  is_on: boolean;
  version: string;
  deleted_at: Date | null;
}

export function shareToken(key: Buffer, projectId: string, generation: number): string {
  const mac = createHmac('sha256', key).update(`sites.share:${projectId}:${generation}`).digest('base64url');
  return `${projectId.replace(/-/g, '')}${mac}`;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest();

async function loadShare(db: ClientBase, place: Place, projectId: string): Promise<ShareRow | null> {
  return (
    (await one<ShareRow>(db, 'SELECT generation, is_on, version::text AS version, deleted_at FROM sites_shares WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 FOR UPDATE', [
      place.subAccountId,
      place.accountId,
      projectId,
    ])) ?? null
  );
}

async function writeShare(key: Buffer, db: ClientBase, place: Place, projectId: string, state: { on: boolean; generation: number }, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO sites_shares (sub_account_id, account_id, project_id, generation, token_hash, is_on, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (sub_account_id, account_id, project_id) DO UPDATE SET generation = EXCLUDED.generation, token_hash = EXCLUDED.token_hash, is_on = EXCLUDED.is_on, deleted_at = NULL,
       version = sites_shares.version + 1, updated_at = greatest(EXCLUDED.updated_at, sites_shares.updated_at + interval '1 millisecond')
     RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, projectId, state.generation, sha256(shareToken(key, projectId, state.generation)), state.on, now],
  );
  return Number(row?.version ?? 0);
}

export function shareUndoTargets(deps: Deps): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [SHARE_KIND]: {
      async lockVersion(db, place, id) {
        const row = await loadShare(db, place, id);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        if (state === null) {
          const row = await one<{ version: string }>(
            db,
            `UPDATE sites_shares SET is_on = false, deleted_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 RETURNING version::text AS version`,
            [place.subAccountId, place.accountId, id, nowIso(deps)],
          );
          return { version: Number(row?.version ?? 0) };
        }
        const was = state as { on: boolean; generation: number };
        return { version: await writeShare(deps.previewKey, db, place, id, { on: was.on, generation: was.generation }, nowIso(deps)) };
      },
    },
  };
}

interface Shared {
  on: boolean;
  name?: string;
  type?: ProjectType;
  files?: Files;
  forms?: { id: string; kind: FormKind; name: string; draft: CopiedDraft }[];
}

function copiedFiles(source: Files, brand: Record<string, string>): { files: Files; warnings: string[] } {
  const out: Files = {};
  for (const [path, content] of Object.entries(source)) {
    const kind = fileKind(path);
    if (kind !== null) out[path] = content;
  }
  const styles = stylesOf(out);
  const problemOf = (name: string, value: string) => (TOKEN_NAME.test(name) ? tokenValueProblem(name, value) : `"${name}" is not a token name: write words joined by dots, such as colour.primary or space.card.`);
  const look = Object.fromEntries(Object.entries(brand).filter(([name, value]) => problemOf(name, value) === null));
  const warnings: string[] = [];
  const tokens = Object.entries({ ...styles.tokens, ...look }).filter(([name, value]) => {
    if (Object.hasOwn(look, name)) return true;
    const problem = problemOf(name, value);
    if (problem !== null) warnings.push(`The style token "${name}" was left out of the copy. ${problem}`);
    return problem === null;
  });
  out[STYLE_FILE] = writeJson({ ...styles, tokens: Object.fromEntries(tokens) });
  return { files: out, warnings };
}

type CopiedForm = { id: string; kind: FormKind; name: string; draft: CopiedDraft };

export async function workOf(db: ClientBase, place: Place, row: ProjectRow): Promise<{ type: (typeof COPYABLE)[number]; files: Files; forms: CopiedForm[] } | null> {
  const type = COPYABLE.find((t) => t === row.type);
  if (type === undefined) return null;
  const files = Object.fromEntries(Object.entries(row.files).filter(([path]) => fileKind(path) !== null));
  const placed = await rows<{ id: string; kind: FormKind; name: string; draft: Definition }>(
    db,
    `SELECT f.id, f.kind, f.name, f.draft FROM sites_forms f
       JOIN sites_projects p ON p.sub_account_id = f.sub_account_id AND p.account_id = f.account_id AND p.id = f.project_id
      WHERE f.sub_account_id = $1 AND f.account_id = $2 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND strpos($3, f.id::text) > 0
      ORDER BY f.id`,
    [place.subAccountId, place.accountId, JSON.stringify(files)],
  );
  return { type, files, forms: placed.map((f) => ({ id: f.id, kind: f.kind, name: f.name, draft: copiedDraft(f.draft) })) };
}

export async function copiedWork(deps: Deps, context: ToolContext, db: ClientBase, place: Place, work: { files: Files; forms: readonly CopiedForm[] }, brand: Record<string, string>): Promise<{ files: Files; warnings: string[] }> {
  const copied = copiedFiles(work.files, brand);
  let files = copied.files;
  for (const form of work.forms) {
    const made = await copyForm(deps, context, db, place, { kind: form.kind, name: form.name, draft: form.draft });
    files = Object.fromEntries(Object.entries(files).map(([path, content]) => [path, path.endsWith('.json') ? content.split(form.id).join(made.id) : content]));
  }
  return { files, warnings: copied.warnings };
}

const ShareLink = z.object({ on: z.boolean(), url: bearerText().nullable(), token: bearerText().nullable() });
const SHARE_BEARER = { paths: ['url', 'token'], right: 'edit' } as const;

export function shareTools(deps: Deps): AnyTool[] {
  const out = (row: Parameters<typeof projectOut>[1]) => projectOut(deps, row);
  const linkOf = (projectId: string, generation: number) => {
    const token = shareToken(deps.previewKey, projectId, generation);
    return { on: true, url: `${deps.sitesScheme}://${deps.sitesDomain}/share/${token}`, token };
  };

  const share = recordTool({
    name: 'sites.projects.share',
    title: 'Share a project by link',
    description:
      "Switches a project's share link on or off. Anyone who may create in Sites, in any Sub-account, copies the project's pages, components, styles and the forms it places through the link (sites.projects.copy with shareToken), never its domain, submissions, analytics or secrets. A link switched off no longer works; switching it on again gives a new one. The link (url and token) is answered only to a person whose Role may edit in Sites; anyone else, and code, gets null there.",
    input: z.object({ id: Id, on: z.boolean() }),
    output: ShareLink,
    tables: ['sites_shares'],
    actionClass: 'reversible',
    bearer: SHARE_BEARER,
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, on: true }, { id: EXAMPLE_ID, on: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const project = await requireProject(db, place, input.id, now, { lock: true });
      const found = await loadShare(db, place, project.id);
      const row = found?.deleted_at === null ? found : null;
      if (input.on && row?.is_on) return kept(context, linkOf(project.id, row.generation));
      if (!input.on && !row?.is_on) return kept(context, { on: false, url: null, token: null });
      const next = { on: input.on, generation: input.on ? (found ? found.generation + 1 : 1) : (row?.generation ?? 1) };
      const version = await writeShare(deps.previewKey, db, place, project.id, next, now);
      changed(context, SHARE_KIND, project.id, row ? { value: { on: row.is_on, generation: row.generation }, version: Number(row.version) } : null, { value: next, version });
      return input.on ? linkOf(project.id, next.generation) : { on: false, url: null, token: null };
    },
  });

  const shareGet = recordTool({
    name: 'sites.projects.share.get',
    title: "Read a project's share link",
    description: "Whether a project's share link is on, and the link while it is (the same one sites.projects.share answered), so a screen shows it without switching it on. The link (url and token) is answered only to a person whose Role may edit in Sites; anyone else, and code, gets null there.",
    input: z.object({ id: Id }),
    output: ShareLink,
    tables: [],
    actionClass: 'read',
    bearer: SHARE_BEARER,
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const project = await requireProject(db, place, input.id, nowIso(deps));
      const found = await one<Pick<ShareRow, 'generation' | 'is_on' | 'deleted_at'>>(db, 'SELECT generation, is_on, deleted_at FROM sites_shares WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3', [
        place.subAccountId,
        place.accountId,
        project.id,
      ]);
      return found?.deleted_at === null && found.is_on ? linkOf(project.id, found.generation) : { on: false, url: null, token: null };
    },
  });

  const copy = recordTool({
    name: 'sites.projects.copy',
    title: 'Copy a template or a shared project',
    description: `Makes this Sub-account's own draft from a template of the library (templateId: ${TEMPLATES.map((t) => t.id).join(', ')}; sites.templates.list) or from a share link (shareToken, the end of the link sites.projects.share gave), in the Brand's styles. A share link copies the pages, components, styles and the forms the pages place (each a new form here, with no submissions, recipients, payment account or theme of the source's), never a domain, analytics or a secret. A definition (what sites.projects.export answers, as a Snapshot carries it) is copied the same way. With into, the copy goes into an existing website, funnel, store, webinar or blog of this place as its next draft version, which keeps its id, domain and what it publishes until it is published again. Later changes to the source never reach the copy.`,
    input: z.object({
      templateId: z.string().max(100).optional(),
      shareToken: z.string().max(200).optional(),
      definition: Work.optional(),
      name: z.string().trim().min(1).max(255).optional(),
      into: Id.optional(),
    }),
    output: Project.extend({ warnings: z.array(z.string()).optional().describe('What the copy left out, such as a style token the rules refuse now.') }),
    tables: ['sites_projects', 'sites_versions', 'sites_forms'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    needs: [{ action: 'edit', for: "replacing a project's draft (into)", when: (input) => input.into !== undefined }],
    includes: ['brands.theme.get', 'custom-fields.list', 'sending-businesses.list', ACCOUNT_PLAN_LIMIT],
    examples: [{ templateId: 'local-business', name: 'Acme home' }],
    handler: async (input, context) => {
      const sources = [input.templateId, input.shareToken, input.definition].filter((given) => given !== undefined).length;
      if (sources !== 1) refuse([{ path: 'templateId', message: 'Name the template to copy (templateId), give a share link (shareToken) or a definition, one of them.' }]);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const target: ProjectRow | null = input.into === undefined ? null : await requireProject(db, place, input.into, now, { lock: true });
      if (target !== null && !(COPYABLE as readonly string[]).includes(target.type)) refuse([{ path: 'into', message: 'Only a website, funnel, store, webinar or blog takes a copy into it.' }]);
      const brand = await brandStyles(context);
      const id = uuidv7();
      const keep = async (name: string, type: ProjectType, files: Files, origin: Origin) => {
        checked(files);
        if (target === null) {
          await insertNewProject(context, db, place, id, { name, type, origin }, files, now);
          return out(await requireProject(db, place, id, now));
        }
        if (type !== target.type) refuse([{ path: 'into', message: `This is a ${type}; it goes only into a ${type}, and '${target.name}' is a ${target.type}.` }]);
        return out(await saveFiles(context, db, place, target, files, now, { summary: 'Copied in' }));
      };
      if (input.templateId !== undefined) {
        const from = findTemplate(input.templateId);
        if (!from) throw notFound();
        const name = input.name ?? from.name;
        return keep(name, from.type, startFiles(from.type, name, target?.id ?? id, brand, from), { kind: 'template', template: from.id });
      }
      let work: { name: string; type: ProjectType; files: Files; forms: CopiedForm[] };
      if (input.definition !== undefined) {
        work = { name: input.name ?? target?.name ?? 'Copy', ...input.definition };
      } else {
        const opened = await one<{ shared: Shared | null }>(db, 'SELECT public.sites_share_open($1) AS shared', [input.shareToken ?? '']);
        const shared = opened?.shared ?? null;
        if (shared === null) throw notFound();
        if (!shared.on) refuse([{ path: 'shareToken', message: 'This share link was switched off, so it no longer works. Ask whoever shared it for a new link.' }]);
        if (shared.type === undefined || shared.files === undefined || shared.name === undefined) throw new ToolError({ code: 'internal', message: 'The shared project could not be read; nothing was copied.' });
        const forms = shared.forms ?? [];
        if (FORM_TYPES.includes(shared.type)) {
          if (target !== null) refuse([{ path: 'into', message: 'A shared form is copied as a form of its own, never into a project.' }]);
          const form = forms.find((f) => f.kind === shared.type);
          if (!form) throw notFound();
          const made = await copyForm(deps, context, db, place, { kind: form.kind, name: input.name ?? form.name, draft: form.draft });
          return out(await requireProject(db, place, made.project_id, now));
        }
        work = { name: input.name ?? shared.name, type: shared.type, files: shared.files, forms };
      }
      const copied = await copiedWork(deps, context, db, place, work, brand);
      const made = await keep(work.name, work.type, copied.files, { kind: 'copy' });
      return copied.warnings.length > 0 ? { ...made, warnings: copied.warnings } : made;
    },
  });

  const exported = recordTool({
    name: 'sites.projects.export',
    title: "Read a project's work to copy it",
    description:
      "A website's, funnel's, store's, webinar's or blog's work as a copy takes it: its files (pages, components, styles, translations, assets and its settings file, its own code as written) and the forms its pages place, as drafts with nobody to notify or email and no payment account or theme; never its domain, submissions, analytics, tracking key, secrets or share link. sites.projects.copy takes it back as a definition, here or in another place. A form, survey or quiz is not exported this way.",
    input: z.object({ id: Id }),
    output: Work.extend({ name: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    limitedObject: (input) => input.id,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.id, nowIso(deps));
      const work = await workOf(db, place, row);
      if (work === null) throw notFound();
      return { name: row.name, ...work };
    },
  });

  return [share, shareGet, copy, exported];
}

