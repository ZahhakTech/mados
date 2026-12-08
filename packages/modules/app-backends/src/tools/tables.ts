// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, actingUser, dbOf, kept, notFound, placeOf, recordTool } from '@mados/record-core';
import { sameValue, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { backendOut, isoNow } from '../deps.ts';
import { Backend, BackendTable } from '../schemas.ts';
import { MODULE, changeBackend, createBackend, loadBackend, projectOf, stateOf, type BackendState } from '../store.ts';
import { MAX_TABLES, checkTables, refuse } from '../values.ts';

export const DEFINITION = { snapshots: 'copy', sharedItems: 'not-applicable', reason: "A project's backend is copied with its project." } as const;

export function tableTools(): AnyTool[] {
  const define = recordTool({
    name: 'sites.backend.tables.define',
    title: "Define an app backend's tables",
    description:
      "Defines tables of a site project's backend, each with its fields (text, number, boolean, date, datetime, json) and one access rule: anyone, app-users (signed-in app users), own-row (only the row's own app user) or staff (the Sub-account's staff). A table named again is replaced by the new definition, rows kept; others stay. Our server enforces the rules; the project's code never does. The first definition makes the backend, with the App its functions run as and the sign-in organization of its app users. linkToContacts links each app user to a Contact once they confirm their email. Rows stay out of CRM lists.",
    input: z.object({
      projectId: Id,
      tables: z.array(z.object({ name: z.string().trim().min(1).max(100), fields: z.array(z.object({ name: z.string().max(100), type: z.string().max(40) })).max(200), access: z.string().max(100) })).max(MAX_TABLES),
      linkToContacts: z.boolean().optional(),
    }),
    output: z.object({ projectId: Id, tables: z.array(BackendTable), portalId: Id, appId: Id, linkToContacts: z.boolean() }),
    tables: ['app_backends'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: DEFINITION,
    examples: [
      { projectId: EXAMPLE_ID, tables: [{ name: 'requests', fields: [{ name: 'note', type: 'text' }], access: 'own-row' }] },
      { projectId: EXAMPLE_ID, tables: [{ name: 'prices', fields: [{ name: 'hours', type: 'number' }, { name: 'price', type: 'number' }], access: 'anyone' }], linkToContacts: true },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      if (!(await projectOf(db, place, input.projectId, now))) throw notFound();
      const { tables, problems } = checkTables(input.tables);
      if (problems.length > 0) refuse(problems);
      const existing = await loadBackend(db, place, input.projectId, true);
      const before = stateOf(existing);
      const merged = [...before.tables];
      for (const table of tables) {
        const at = merged.findIndex((t) => t.name === table.name);
        if (at >= 0) merged[at] = table;
        else merged.push(table);
      }
      if (merged.length > MAX_TABLES) refuse([{ path: 'tables', message: `A backend has at most ${MAX_TABLES} tables.` }]);
      const next: BackendState = { ...before, tables: merged, linkToContacts: input.linkToContacts ?? before.linkToContacts };
      if (existing && sameValue(next, before)) {
        const out = await backendOut(db, place, input.projectId, existing);
        return kept(context, { projectId: input.projectId, tables: out.tables, portalId: existing.portal_id, appId: existing.app_id, linkToContacts: existing.link_to_contacts });
      }
      const row = existing ?? (await createBackend(db, place, input.projectId, now, actingUser(context.tenant) !== null));
      const saved = await changeBackend(context, db, place, row, existing === null, next, now);
      const out = await backendOut(db, place, input.projectId, saved);
      return { projectId: input.projectId, tables: out.tables, portalId: saved.portal_id, appId: saved.app_id, linkToContacts: saved.link_to_contacts };
    },
  });

  const get = recordTool({
    name: 'sites.backend.get',
    title: "Read a project's app backend",
    description:
      "Reads a site project's backend: its tables with their fields, access rules and row counts, its functions' preview and live copies (source and the hosts they may reach), whether app users are linked to Contacts, and the App its functions run as. A project without one answers an empty backend.",
    input: z.object({ projectId: Id }),
    output: Backend,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: DEFINITION,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (!(await projectOf(db, place, input.projectId, isoNow(context)))) throw notFound();
      return backendOut(db, place, input.projectId, await loadBackend(db, place, input.projectId));
    },
  });

  return [define, get];
}
