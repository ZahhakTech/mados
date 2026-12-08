// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool } from '@mados/record-core';
import { SandboxRefusal, buildPage } from '@mados/pages';
import { uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { fieldsIn, readerFor, tokensFor } from '../context.ts';
import { projectOut, type Deps } from '../deps.ts';
import { Project } from '../schemas.ts';
import { MODULE, changeProject, requireProject, stateOf, versionOf } from '../store.ts';
import { refuse } from './projects.ts';

export function publishTools(deps: Deps): AnyTool[] {
  const right = { module: MODULE, action: 'publish' } as const;

  const publish = recordTool({
    name: 'builder.projects.publish',
    title: 'Publish a web page',
    description:
      "Builds a web project's draft (or the version named) to static files in the render sandbox and serves them at its address on the publish domain, which shares no cookies with the app. The address stays the same with every publish; the live page keeps its version while the draft changes. A failed build changes nothing. Only web pages publish.",
    input: z.object({ id: Id, version: z.number().int().positive().optional() }),
    output: Project,
    tables: ['builder_projects', 'builder_builds'],
    actionClass: 'reversible',
    permission: right,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.id, true);
      if (row.kind !== 'web') refuse([{ path: 'id', message: `Only web pages publish; this project is ${row.kind === 'email' ? 'an email' : 'a print document'}.` }]);
      const version = input.version ?? row.draft_version;
      const found = await versionOf(db, place, row, version);
      if (!found) refuse([{ path: 'version', message: `This project has no version ${version}; its versions go from 1 to ${row.draft_version}.` }]);
      const page = found.pages[0];
      if (!page) refuse([{ path: 'id', message: 'This project has no page to publish.' }]);
      const reader = await readerFor(context, db, place, { kinds: new Set(), fields: fieldsIn(page.document) });
      let html: string;
      try {
        html = (await buildPage(page.document, { title: found.name, tokens: await tokensFor(context, found.styles), fill: reader.fill, sandbox: deps.sandbox, owner: place.subAccountId })).html;
      } catch (error) {
        if (error instanceof SandboxRefusal) refuse([{ path: 'id', message: `The page did not build: ${error.message}` }]);
        throw error;
      }
      const files = { 'index.html': { contentType: 'text/html; charset=utf-8', body: html } };
      if (row.live !== null && row.live.version === version) {
        const current = await one<{ files: typeof files }>(db, 'SELECT files FROM builder_builds WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.live.buildId]);
        if (current?.files['index.html']?.body === html) return kept(context, projectOut(deps, row));
      }
      const buildId = uuidv7();
      const now = new Date(deps.now()).toISOString();
      await db.query('INSERT INTO builder_builds (sub_account_id, account_id, id, project_id, version, files, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        place.subAccountId,
        place.accountId,
        buildId,
        row.id,
        version,
        JSON.stringify(files),
        now,
      ]);
      const next = { ...stateOf(row), live: { version, buildId, publishedAt: now } };
      return projectOut(deps, await changeProject(context, db, place, row, next, now));
    },
  });

  const unpublish = recordTool({
    name: 'builder.projects.unpublish',
    title: 'Unpublish a web page',
    description: "Takes a web page off its address, which then answers not found. The draft and its versions stay; publishing again puts it back at the same address. A page that is not live stays as it is.",
    input: z.object({ id: Id }),
    output: Project,
    tables: ['builder_projects'],
    actionClass: 'reversible',
    permission: right,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await requireProject(db, place, input.id, true);
      if (row.live === null) return kept(context, projectOut(deps, row));
      const now = new Date(deps.now()).toISOString();
      return projectOut(deps, await changeProject(context, db, place, row, { ...stateOf(row), live: null }, now));
    },
  });

  return [publish, unpublish];
}
