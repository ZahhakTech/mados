// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  Filter,
  Id,
  ListCount,
  PRINCIPALS,
  Sort,
  checkFields,
  checkOperators,
  dbOf,
  filterEnv,
  invalid,
  jsonParam,
  linkedColumns,
  listParam,
  notFound,
  placeOf,
  queryRecords,
  recordTool,
  listViewer,
  resolveSmartList,
  rows,
  listCounting,
  listKey,
  readPosition,
  writeListPosition,
} from '@mados/record-core';
import type { AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Contact } from '../schemas.ts';
import { KIND, readContacts } from '../store.ts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

export function listTools(): AnyTool[] {
  const list = recordTool({
    name: 'contacts.list',
    title: 'List Contacts',
    description:
      "Use this to find Contacts with a filter of field conditions, or by a smart list, sorted and a page at a time, or to read many Contacts at once by their ids. Returns each Contact's id, name, emails and phones, and the count of every match.",
    input: z.object({
      filter: jsonParam(Filter).optional().describe('A condition such as {"field": "email", "op": "contains", "value": "@acme.com"}, or {"all": [...]} or {"any": [...]} groups of them.'),
      sort: listParam(jsonParam(Sort)).optional(),
      columns: listParam(z.string()).optional(),
      smartListId: Id.optional(),
      ids: listParam(Id).optional().describe(`Only these Contacts (at most ${MAX_LIMIT}), answered in the order asked, in one page; ones you cannot see are left out.`),
      trash: z.boolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
      count: ListCount,
    }),
    output: z.object({
      contacts: z.array(Contact),
      count: z.number().int(),
      cursor: z.string().nullable(),
      broken: z.array(z.object({ field: z.string(), reason: z.string() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    needs: [{ action: 'delete', for: 'the trash', when: (input) => input.trash === true }],
    examples: [{}, { filter: { field: 'city', op: 'is', value: 'Paris' }, sort: [{ field: 'lastName', direction: 'asc' }], limit: 20 }],
    mcp: { core: true },
    principals: [...PRINCIPALS, 'provider'],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const trash = input.trash === true;
      const env = await filterEnv(db, place, KIND, context);
      let filter = input.filter ?? null;
      let sort = input.sort ?? [];
      let columns = input.columns ?? [];
      const brokenFields: string[] = [];
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== KIND) throw notFound();
        for (const item of resolved.broken) brokenFields.push(item);
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
        columns = [...new Set([...resolved.list.columns, ...columns])];
      }
      for (const item of checkFields(env, input.filter ?? null, input.columns ?? [], input.sort ?? [])) brokenFields.push(item);
      checkOperators(env, input.filter ?? null);
      if (input.ids !== undefined && input.ids.length > MAX_LIMIT) throw invalid('ids', `Ask for at most ${MAX_LIMIT} ids at once, one page of the list.`);
      const ids = input.ids === undefined ? undefined : [...new Set(input.ids)];
      if (ids !== undefined && input.cursor !== undefined) throw invalid('cursor', 'A list by ids answers in one page, so it takes no cursor.');
      if (ids !== undefined && ids.length === 0) return { contacts: [], count: 0, cursor: null, broken: [] };
      const key = listKey({ filter, sort, trash, smartListId: input.smartListId ?? null });
      const position = readPosition(input.cursor, key);
      const limit = ids?.length ?? input.limit ?? DEFAULT_LIMIT;
      const erased = trash
        ? (await rows<{ id: string }>(db, 'SELECT id FROM contacts WHERE sub_account_id = $1 AND account_id = $2 AND erased_at IS NOT NULL', [place.subAccountId, place.accountId])).map((r) => r.id)
        : [];
      const result = await queryRecords(db, env, context.visibility, { filter, sort, limit, position, trash, ...(ids ? { ids } : {}), ...(erased.length ? { exclude: erased } : {}), ...listCounting(input.count) });
      if (ids) {
        const found = new Set(result.ids);
        result.ids = ids.filter((id) => found.has(id));
        result.next = null;
      }
      const broken = [...new Set([...brokenFields, ...result.broken])].map((field) => ({ field, reason: `The field ${field} was deleted, so the list shows no Contacts until the condition is changed.` }));
      if (broken.length) return { contacts: [], count: 0, cursor: null, broken };
      const extra = await linkedColumns(db, env, result.ids, columns);
      const contacts = (await readContacts(db, place, result.ids, context.visibility, columns)).map((c) => {
        const linked = extra.get(c.id);
        return linked ? { ...c, fields: { ...c.fields, ...linked } } : c;
      });
      return { contacts, count: result.count, cursor: result.next ? writeListPosition(result.next, key) : null, broken: [] };
    },
  });
  return [list];
}
