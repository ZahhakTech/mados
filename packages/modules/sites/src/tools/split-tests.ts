// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, kept, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { withGlobalBlocks } from '../blocks.ts';
import { nowIso, type Deps } from '../deps.ts';
import { pageOf, pagePath, siteOf, writeJson, type Files, type SiteNode } from '../format.ts';
import { buildOutside, holdNewCode } from '../executables.ts';
import { fileFor, type BuiltFile } from '../render/render.ts';
import { BuildFailure } from '../render/sandbox.ts';
import { checked, refuse, saveFiles } from '../save.ts';
import { Document } from '../schemas.ts';
import { SPLIT_KIND } from '../split-tests.ts';
import { MODULE, requireProject, versionOf } from '../store.ts';
import { buildProject } from './publish.ts';

interface TestRow {
  id: string;
  project_id: string;
  page_id: string;
  variant: SiteNode[];
  share_a: number;
  share_b: number;
  status: 'running' | 'ended';
  kept: 'a' | 'b' | null;
  version: string;
  deleted_at: Date | null;
}

const SELECT = 'SELECT id, project_id, page_id, variant, share_a, share_b, status, kept, version::text AS version, deleted_at FROM sites_split_tests';

const SplitTest = z.object({
  id: Id,
  projectId: Id,
  pageId: Id,
  status: z.enum(['running', 'ended']),
  versions: z.array(z.object({ key: z.string(), pageId: Id, share: z.number().int() })),
  kept: z.string().nullable(),
});

const testOut = (row: TestRow): z.input<typeof SplitTest> => ({
  id: row.id,
  projectId: row.project_id,
  pageId: row.page_id,
  status: row.status,
  versions: [
    { key: 'a', pageId: row.page_id, share: row.share_a },
    { key: 'b', pageId: row.page_id, share: row.share_b },
  ],
  kept: row.kept,
});

const Shares = z
  .tuple([z.number().int().min(0).max(100), z.number().int().min(0).max(100)])
  .refine(([a, b]) => a + b === 100, { message: 'The shares must add up to 100, such as 50 and 50.' });

const stateOf = (row: TestRow) => ({ status: row.status, kept: row.kept, deletedAt: row.deleted_at?.toISOString() ?? null });

async function loadTest(db: ClientBase, place: Place, id: string, lock = false): Promise<TestRow | null> {
  return (await one<TestRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

export function splitUndoTargets(deps: Deps): Readonly<Record<string, RecordUndoTarget>> {
  return {
    [SPLIT_KIND]: {
      async lockVersion(db, place, id) {
        const row = await loadTest(db, place, id, true);
        return row ? Number(row.version) : null;
      },
      async restore(db, place, id, state) {
        const was = state as { status: 'running' | 'ended'; kept: 'a' | 'b' | null; deletedAt: string | null } | null;
        const row = await one<{ version: string }>(
          db,
          `UPDATE sites_split_tests SET status = $4, kept = $5, kept_build = CASE WHEN $5::text IS NULL THEN NULL ELSE kept_build END, deleted_at = $6, updated_at = $7, version = version + 1
           WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
          [place.subAccountId, place.accountId, id, was?.status ?? 'ended', was === null ? 'a' : was.kept, was === null ? nowIso(deps) : was.deletedAt, nowIso(deps)],
        );
        return { version: Number(row?.version ?? 0) };
      },
    },
  };
}

export function splitTestTools(deps: Deps): AnyTool[] {
  const edit = { module: MODULE, action: 'edit' } as const;

  const start = recordTool({
    name: 'sites.split-tests.start',
    title: 'Start a split test',
    description:
      "Adds a second version (variant, a page in our page format) to a published page, such as a funnel step, and sets each version's share of visitors (shares, adding up to 100). It takes effect at once, with no publish: a visitor sees the same version each time they return, their visits record which (sites.visits.record), and sites.analytics.query by version counts views and conversions to the next step apart. One test runs on a page at a time.",
    input: z.object({ projectId: Id, pageId: Id, variant: Document, shares: Shares }),
    output: SplitTest,
    tables: ['sites_split_tests'],
    actionClass: 'reversible',
    permission: edit,
    includes: ['send-limits.check'],
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, variant: { format: 1, kind: 'web' as const, body: [{ type: 'section', children: [{ type: 'heading', props: { text: 'Second version' } }] }] }, shares: [50, 50] as [number, number] }],
    handler: async (input, context) => {
      const [shareA, shareB] = input.shares;
      const place = placeOf(context.tenant);
      const project = await requireProject(dbOf(context), place, input.projectId, nowIso(deps));
      const entry = siteOf(project.files).pages.find((p) => p.id === input.pageId);
      if (!entry) throw notFound();
      if (project.live === null) refuse([{ path: 'projectId', message: `${project.name} is not published: publish it, then test a second version of its page.` }]);
      const running = await one<{ id: string }>(dbOf(context), `SELECT id FROM sites_split_tests WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND page_id = $4 AND status = 'running' AND deleted_at IS NULL`, [
        place.subAccountId,
        place.accountId,
        project.id,
        entry.id,
      ]);
      if (running) {
        const same = await loadTest(dbOf(context), place, running.id);
        if (same && same.share_a === shareA && same.share_b === shareB && sameValue(same.variant, input.variant.body)) return kept(context, testOut(same));
        refuse([{ path: 'pageId', message: 'A split test already runs on this page: end it, keeping one version, before starting another.' }]);
      }
      const live = await versionOf(dbOf(context), place, project.id, project.live.version);
      if (!live) throw notFound();
      const page = pageOf(live.files, entry.id);
      if (!page) refuse([{ path: 'pageId', message: 'This page is not on the live site yet: publish it first.' }]);
      const files: Files = { ...live.files, [pagePath(entry.id)]: writeJson({ ...page, body: input.variant.body }) };
      checked(files, (problem) => ({ path: problem.path.includes('#body') ? `variant.${problem.path.slice(problem.path.indexOf('#body') + 1)}` : 'variant', message: problem.message }));
      const livePath = siteOf(live.files).pages.find((p) => p.id === entry.id)?.path ?? entry.path;
      let html = '';
      try {
        const withBlocks = await withGlobalBlocks(dbOf(context), place, files);
        await buildOutside(context, async () => {
          const built = await buildProject(deps, context, project, withBlocks, nowIso(deps));
          html = built.files[fileFor(livePath)]?.body ?? '';
        });
      } catch (error) {
        if (error instanceof BuildFailure) refuse([{ path: 'variant', message: error.message }]);
        throw error;
      }
      if (html === '') refuse([{ path: 'variant', message: 'The second version did not render a page.' }]);
      const db = dbOf(context);
      const liveBuild = await one<{ files: Record<string, BuiltFile> }>(db, 'SELECT files FROM sites_builds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, project.live.buildId]);
      await holdNewCode(context, deps.formBase, [{ next: { 'page/index.html': { contentType: 'text/html; charset=utf-8', body: html } }, live: liveBuild?.files ?? null }]);
      const id = uuidv7();
      const now = nowIso(deps);
      await db.query(
        `INSERT INTO sites_split_tests (sub_account_id, account_id, id, project_id, page_id, variant, variant_html, share_a, share_b, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', $10, $10)`,
        [place.subAccountId, place.accountId, id, project.id, entry.id, JSON.stringify(input.variant.body), html, shareA, shareB, now],
      );
      const row = await loadTest(db, place, id);
      if (!row) throw new Error('a new split test came back empty');
      changed(context, SPLIT_KIND, id, null, { value: stateOf(row), version: 1 });
      return testOut(row);
    },
  });

  const end = recordTool({
    name: 'sites.split-tests.end',
    title: 'End a split test',
    description:
      "Ends a split test, keeping one version (keep: a, the page as it was, or b, the second version), which then every visitor gets. Keeping the second puts it in the draft as a new version (the first stays an earlier version) and serves it at once until the project is published again. The test's figures stay readable through sites.analytics.query by version.",
    input: z.object({ id: Id, keep: z.string() }),
    output: SplitTest,
    tables: ['sites_split_tests', 'sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: edit,
    examples: [{ id: EXAMPLE_ID, keep: 'b' }],
    handler: async (input, context) => {
      if (input.keep !== 'a' && input.keep !== 'b') refuse([{ path: 'keep', message: 'Keep a (the page as it was) or b (the second version).' }]);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await loadTest(db, place, input.id, true);
      if (!row || row.deleted_at !== null) throw notFound();
      if (row.status === 'ended') {
        if (row.kept === input.keep) return kept(context, testOut(row));
        refuse([{ path: 'keep', message: `This test already ended, keeping version ${row.kept ?? ''}.` }]);
      }
      const project = await requireProject(db, place, row.project_id, now, { lock: true });
      let keptBuild: string | null = null;
      if (input.keep === 'b') {
        const page = pageOf(project.files, row.page_id);
        if (page) {
          await saveFiles(context, db, place, project, { ...project.files, [pagePath(row.page_id)]: writeJson({ ...page, body: row.variant }) }, now, { summary: 'Kept the second version of a split test' });
        }
        keptBuild = project.live?.buildId ?? null;
      }
      const saved = await one<{ version: string }>(
        db,
        `UPDATE sites_split_tests SET status = 'ended', kept = $4, kept_build = $5, ended_at = $6, updated_at = $6, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
        [place.subAccountId, place.accountId, row.id, input.keep, keptBuild, now],
      );
      const after = await loadTest(db, place, row.id);
      if (!after) throw new Error('the split test vanished during the call');
      changed(context, SPLIT_KIND, row.id, { value: stateOf(row), version: Number(row.version) }, { value: stateOf(after), version: Number(saved?.version ?? 0) });
      return testOut(after);
    },
  });

  const list = recordTool({
    name: 'sites.split-tests.list',
    title: "List a project's split tests",
    description: "A project's split tests (or one page's: pageId), newest first: each running or ended, its two versions with their shares of visitors, and the one kept once ended. Their figures are sites.analytics.query by version.",
    input: z.object({ projectId: Id, pageId: Id.optional() }),
    output: z.object({ tests: z.array(SplitTest) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const project = await requireProject(dbOf(context), place, input.projectId, nowIso(deps));
      const found = await rows<TestRow>(
        dbOf(context),
        `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND project_id = $3 AND ($4::uuid IS NULL OR page_id = $4) AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 100`,
        [place.subAccountId, place.accountId, project.id, input.pageId ?? null],
      );
      return { tests: found.map(testOut) };
    },
  });

  return [start, end, list];
}
