// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  Filter,
  Id,
  ListCount,
  Sort,
  checkFields,
  checkOperators,
  dbOf,
  filterEnv,
  jsonParam,
  linkedColumns,
  listCounting,
  listKey,
  listParam,
  notFound,
  placeOf,
  queryRecords,
  readPosition,
  recordTool,
  listViewer,
  resolveSmartList,
  writeListPosition,
} from '@mados/record-core';
import { queryBoolean, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Company } from '../schemas.ts';
import { KIND, readCompanies } from '../store.ts';

const DEFAULT_LIMIT = 50;

export function listTools(): AnyTool[] {
  const list = recordTool({
    name: 'companies.list',
    title: 'List Companies',
    description:
      "Companies matching a filter (conditions in all/any groups), sorted, a page at a time, with the count of every match the caller may see. Fields: name, domain, phone, email, city, ownerId, followerIds, tags, createdAt, custom field keys, and a linked Record's field as \"linked.<kind or label>.<field>\", such as linked.contact.tags. Columns add fields to each row's fields. trash lists the trash instead, which needs delete in Companies.",
    input: z.object({
      filter: jsonParam(Filter).optional(),
      sort: listParam(jsonParam(Sort)).optional(),
      columns: listParam(z.string()).optional(),
      smartListId: Id.optional(),
      trash: queryBoolean().optional(),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      count: ListCount,
    }),
    output: z.object({ companies: z.array(Company), count: z.number().int(), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'view' },
    needs: [{ action: 'delete', for: 'the trash', when: (input) => input.trash === true }],
    examples: [{}, { filter: { field: 'city', op: 'is', value: 'Paris' }, sort: [{ field: 'name', direction: 'asc' }], limit: 20 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const trash = input.trash === true;
      const env = await filterEnv(db, place, KIND, context);
      let filter = input.filter ?? null;
      let sort = input.sort ?? [];
      let columns = input.columns ?? [];
      const broken: string[] = [];
      if (input.smartListId !== undefined) {
        const resolved = await resolveSmartList(db, place, input.smartListId, listViewer(context.tenant, context.visibility.viewerId), context.visibility);
        if (!resolved || resolved.list.kind !== KIND) throw notFound();
        for (const item of resolved.broken) broken.push(item);
        if (resolved.list.filter) filter = filter ? { all: [resolved.list.filter, filter] } : resolved.list.filter;
        if (sort.length === 0) sort = resolved.list.sort;
        columns = [...new Set([...resolved.list.columns, ...columns])];
      }
      for (const item of checkFields(env, input.filter ?? null, input.columns ?? [], input.sort ?? [])) broken.push(item);
      checkOperators(env, input.filter ?? null);
      const key = listKey({ filter, sort, trash, smartListId: input.smartListId ?? null });
      const position = readPosition(input.cursor, key);
      const limit = input.limit ?? DEFAULT_LIMIT;
      const result = await queryRecords(db, env, context.visibility, { filter, sort, limit, position, trash, ...listCounting(input.count) });
      if (broken.length || result.broken.length) return { companies: [], count: 0, cursor: null };
      const extra = await linkedColumns(db, env, result.ids, columns);
      const companies = await readCompanies(db, place, result.ids, context.visibility, { columns, extra });
      return { companies, count: result.count, cursor: result.next ? writeListPosition(result.next, key) : null };
    },
  });
  return [list];
}
