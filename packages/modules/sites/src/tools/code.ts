// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, placeOf, recordTool } from '@mados/record-core';
import { scopedCssProblem } from '@mados/shared';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { nowIso, projectOut, type Deps } from '../deps.ts';
import { SCRIPT_PURPOSES, SITE_FILE, pageOf, pagePath, siteOf, writeJson, type Code, type Script } from '../format.ts';
import { Project } from '../schemas.ts';
import { refuse, saveFiles } from '../save.ts';
import { MODULE, requireProject } from '../store.ts';

const ScriptIn = z.object({
  name: z.string().trim().min(1).max(120),
  placement: z.enum(['head', 'body']),
  code: z.string(),
  purpose: z.enum(SCRIPT_PURPOSES).nullable().optional(),
  tracking: z.boolean().optional(),
});
const ScriptOut = z.object({ name: z.string(), placement: z.enum(['head', 'body']), code: z.string(), purpose: z.enum(SCRIPT_PURPOSES).nullable(), tracking: z.boolean() });

const scriptOut = (s: Script) => ({ name: s.name, placement: s.placement, code: s.code, purpose: s.purpose ?? null, tracking: s.tracking === true });

export function codeTools(deps: Deps): AnyTool[] {
  const update = recordTool({
    name: 'sites.code.update',
    title: "Change a project's custom code",
    description:
      "Sets custom CSS and scripts for one page (pageId) or the whole project: each script runs in the head or at the end of the body, with its purpose (necessary, preferences, analytics or marketing) for the consent banner, and whether it tracks visitors. What is left out stays as it is. Custom code runs only on the published site and in the sandboxed preview, never in the editor or the app; publish to put it live. Each change is a new version, undone as one.",
    input: z.object({ projectId: Id, pageId: Id.nullable().optional(), css: z.string().optional(), scripts: z.array(ScriptIn).max(50).optional(), expectedVersion: z.number().int().positive().optional() }),
    output: z.object({ project: Project, css: z.string(), scripts: z.array(ScriptOut) }),
    tables: ['sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [
      { projectId: EXAMPLE_ID, css: '.site-footer { display: none; }' },
      { projectId: EXAMPLE_ID, scripts: [{ name: 'Analytics', placement: 'head' as const, code: 'console.log("hi")', purpose: 'analytics' as const, tracking: true }] },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await requireProject(db, place, input.projectId, now, { lock: true });
      if (input.css !== undefined) {
        const problem = scopedCssProblem(input.css);
        if (problem) refuse([{ path: 'css', message: `The CSS cannot be read: ${problem}.` }]);
      }
      const apply = (code: Code): Code => {
        const next: Code = { ...code };
        if (input.css !== undefined) {
          if (input.css === '') delete next.css;
          else next.css = input.css;
        }
        if (input.scripts !== undefined) {
          const scripts: Script[] = input.scripts.map((s) => ({ name: s.name, placement: s.placement, code: s.code, purpose: s.purpose ?? null, ...(s.tracking !== undefined ? { tracking: s.tracking } : {}) }));
          if (scripts.length === 0) delete next.scripts;
          else next.scripts = scripts;
        }
        return next;
      };
      const map = (problem: { path: string; message: string }) => {
        const at = problem.path.indexOf('#code.');
        return at === -1 ? problem : { path: problem.path.slice(at + '#code.'.length), message: problem.message };
      };
      let code: Code;
      let files;
      if (input.pageId === undefined || input.pageId === null) {
        const site = siteOf(row.files);
        code = apply(site.code);
        files = { ...row.files, [SITE_FILE]: writeJson({ ...site, code }) };
      } else {
        const page = pageOf(row.files, input.pageId);
        if (!page) refuse([{ path: 'pageId', message: 'This project has no such page.' }]);
        code = apply(page.code ?? {});
        const rest = { ...page };
        delete rest.code;
        files = { ...row.files, [pagePath(input.pageId)]: writeJson(Object.keys(code).length === 0 ? rest : { ...rest, code }) };
      }
      const saved = await saveFiles(context, db, place, row, files, now, { summary: input.pageId ? 'Changed the custom code of a page' : 'Changed the custom code', map, expectedVersion: input.expectedVersion });
      return { project: projectOut(deps, saved), css: code.css ?? '', scripts: (code.scripts ?? []).map(scriptOut) };
    },
  });

  const get = recordTool({
    name: 'sites.code.get',
    title: "Read a project's custom code",
    description: "The custom CSS and scripts of a project's draft (or one page of it: pageId), each script with where it runs, its purpose for the consent banner and whether it tracks visitors, as sites.code.update sets them.",
    input: z.object({ projectId: Id, pageId: Id.optional() }),
    output: z.object({ css: z.string(), scripts: z.array(ScriptOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await requireProject(dbOf(context), placeOf(context.tenant), input.projectId, nowIso(deps));
      let code: Code = siteOf(row.files).code;
      if (input.pageId !== undefined) {
        const page = pageOf(row.files, input.pageId);
        if (!page) refuse([{ path: 'pageId', message: 'This project has no such page.' }]);
        code = page.code ?? {};
      }
      return { css: code.css ?? '', scripts: (code.scripts ?? []).map(scriptOut) };
    },
  });

  return [update, get];
}
