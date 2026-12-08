// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, PRINCIPALS, changed, inputKey, kept, notFound, readCursor, recordTool, writeCursor, requireRight } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { reach, refusedBy, tableOf } from '../access.ts';
import { openBackend, rowOut } from '../deps.ts';
import { PageInput, Row } from '../schemas.ts';
import { BACKEND_TOKEN, MODULE, ROW_KIND, insertRow, limitKeyOf, withinLimit, listRows, rowStateOf, rowsById, saveRow, type RowRecord, type RowState } from '../store.ts';
import { MAX_PROBLEMS, ROW_TOO_LARGE, checkValues, fitsInRow, refuse, type Problem } from '../values.ts';

export const PAGE_PRINCIPALS = [...PRINCIPALS, 'member', 'visitor'] as const;

export const APP_DATA = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: "An app backend's rows and app users are its data, never copied." } as const;

const MAX_WRITE = 100;
const ROWS_PER_MINUTE = 120;

export function rowTools(): AnyTool[] {
  const list = recordTool({
    name: 'sites.backend.rows.list',
    title: "List an app backend's rows",
    description:
      "Lists a table's rows, newest first, or reads one by id. Staff with view in Sites and the project's own functions see every row; the project's pages see what the table's access rule allows (anyone, signed-in app users, or only the row's own app user), and a row the rule hides is not found.",
    input: z.object({ projectId: Id, table: z.string().min(1).max(100), id: Id.optional(), ...PageInput }),
    output: z.object({ rows: z.array(Row), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: PAGE_PRINCIPALS,
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, table: 'requests' }],
    handler: async (input, context) => {
      const { db, place, backend, caller } = await openBackend(context, input.projectId);
      const table = tableOf(backend, input.table);
      const may = reach(table.access, caller);
      if (may === 'none') refusedBy(table, caller);
      const limit = input.limit ?? 50;
      const key = inputKey('sites.backend.rows.list', input);
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const found = await listRows(db, place, {
        projectId: backend.project_id,
        table: table.name,
        ownerId: may === 'own' && caller.kind === 'app-user' ? caller.userId : null,
        id: input.id ?? null,
        limit,
        offset,
      });
      if (input.id !== undefined && found.length === 0) throw notFound();
      return { rows: found.slice(0, limit).map(rowOut), cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const write = recordTool({
    name: 'sites.backend.rows.write',
    title: "Write an app backend's rows",
    description:
      "Adds rows to a table (no id), changes rows (with their id: the values given replace those fields, the rest stay) and removes rows (remove: their ids), checked against the table's fields. A row's values take at most 64 KB, those a change keeps included, and a write names each row once. A row an app user adds is theirs. The project's pages write what the table's access rule allows; staff need create in Sites to add, edit to change and delete to remove.",
    input: z.object({
      projectId: Id,
      table: z.string().min(1).max(100),
      rows: z.array(z.object({ id: Id.optional(), values: z.record(z.string(), z.unknown()) })).max(MAX_WRITE).optional(),
      remove: z.array(Id).max(MAX_WRITE).optional(),
    }),
    output: z.object({ rows: z.array(Row) }),
    tables: ['app_backend_rows'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    principals: PAGE_PRINCIPALS,
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, table: 'requests', rows: [{ values: { note: 'Need a plumber' } }] }],
    handler: async (input, context) => {
      const { db, place, now, backend, caller } = await openBackend(context, input.projectId);
      const table = tableOf(backend, input.table);
      const may = reach(table.access, caller);
      if (may === 'none') refusedBy(table, caller);
      const asked = input.rows ?? [];
      const removing = [...new Set(input.remove ?? [])];
      const changing = asked.flatMap((r) => (r.id === undefined ? [] : [r.id]));
      if (caller.kind === 'staff') {
        if (changing.length > 0) await requireRight(context, place, MODULE, 'edit', 'changing rows');
        if (removing.length > 0) await requireRight(context, place, MODULE, 'delete', 'removing rows');
      }
      const problems: Problem[] = [];
      asked.forEach((r, n) => checkValues(table, r.values, `rows.${n}.values`, problems));
      const named = new Set<string>(removing);
      asked.forEach((r, n) => {
        if (r.id === undefined) return;
        if (named.has(r.id) && problems.length < MAX_PROBLEMS) problems.push({ path: `rows.${n}.id`, message: `The row ${r.id} is named more than once in this write; name each row once.` });
        named.add(r.id);
      });
      if (problems.length > 0) refuse(problems);
      const existing = await rowsById(db, place, backend.project_id, table.name, [...named], true);
      const visible = (row: RowRecord | undefined): RowRecord => {
        if (!row || (may === 'own' && (caller.kind !== 'app-user' || row.owner_id !== caller.userId))) throw notFound();
        return row;
      };
      const client = limitKeyOf(context, caller);
      await withinLimit(db, place, 'app_backend_rows', backend.project_id, client, asked.length - changing.length, ROWS_PER_MINUTE, 60, now, 'rows');
      const out: RowRecord[] = [];
      for (const [n, r] of asked.entries()) {
        if (r.id === undefined) {
          const id = uuidv7();
          const state: RowState = { projectId: backend.project_id, table: table.name, values: r.values, ownerId: caller.kind === 'app-user' ? caller.userId : null, deletedAt: null };
          const made = await insertRow(db, place, id, state, now, client);
          changed(context, ROW_KIND, id, null, { value: state, version: 1 });
          out.push(made);
          continue;
        }
        const row = visible(existing.get(r.id));
        const before = rowStateOf(row);
        const next: RowState = { ...before, values: { ...before.values, ...r.values } };
        if (sameValue(next.values, before.values)) {
          out.push(row);
          continue;
        }
        if (!fitsInRow(next.values)) refuse([{ path: `rows.${n}.values`, message: `${ROW_TOO_LARGE} With the values the row holds already, this change would leave it larger.` }]);
        const version = await saveRow(db, place, row.id, next, now);
        changed(context, ROW_KIND, row.id, { value: before, version: Number(row.version) }, { value: next, version });
        out.push({ ...row, data: next.values, version: String(version) });
      }
      for (const id of removing) {
        const row = visible(existing.get(id));
        const before = rowStateOf(row);
        const next: RowState = { ...before, deletedAt: now };
        const version = await saveRow(db, place, row.id, next, now);
        changed(context, ROW_KIND, row.id, { value: before, version: Number(row.version) }, { value: next, version });
      }
      const answer = { rows: out.map(rowOut) };
      return context.activity.recorded ? answer : kept(context, answer);
    },
  });

  return [list, write];
}
