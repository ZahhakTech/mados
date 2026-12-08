// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Filter,
  Id,
  RecordKind,
  SMART_LIST_COLUMNS as COLUMNS,
  SmartList,
  Sort,
  actingUser,
  changed,
  checkFields,
  dbOf,
  filterEnv,
  forbidden,
  invalid,
  isAdmin,
  listOut,
  loadSmartList,
  notFound,
  one,
  ownerOf,
  placeOf,
  recordTool,
  requireStaff,
  rows,
  savedFilterEnv,
  listViewer,
  seesList,
  toSmartList as toList,
  kept,
  type Place,
  type SmartListDbRow as Row,
  type SmartListRow,
} from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';

async function visibleList(context: ToolContext, place: Place, id: string, lock = false): Promise<SmartListRow> {
  const list = await loadSmartList(context.db as ClientBase, place, id, lock);
  if (!list || !seesList(list, listViewer(context.tenant))) throw notFound();
  return list;
}

async function mayChange(context: ToolContext, place: Place, list: SmartListRow): Promise<void> {
  if (list.ownerId === actingUser(context.tenant)) return;
  if (await isAdmin(context, place)) return;
  throw forbidden('Only the User who saved this smart list, or an Admin, may change it. Save your own copy instead.');
}

function log(context: ToolContext, before: SmartListRow | null, after: SmartListRow): void {
  changed(context, 'smart-list', after.id, before && { value: listOut(before), version: before.version }, { value: listOut(after), version: after.version });
}

async function nameFree(db: ClientBase, place: Place, ownerId: string, kind: string, name: string, except: string | null): Promise<void> {
  const clash = await one<{ id: string; name: string }>(
    db,
    `SELECT id, name FROM smart_lists WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 AND kind = $4 AND lower(name) = lower($5) AND deleted_at IS NULL`,
    [place.subAccountId, place.accountId, ownerId, kind, name],
  );
  if (clash && clash.id !== except) throw invalid('name', `You already have a smart list named "${clash.name}".`);
}
export function smartListTools(): AnyTool[] {
  const save = recordTool({
    name: 'records.smart-lists.save',
    title: 'Save a smart list',
    description: "Saves the current filters, columns and sort of a list of Records as a named smart list, private to the caller until shared. With an id, changes that smart list.",
    input: z.object({
      id: Id.optional(),
      name: z.string().trim().min(1),
      kind: RecordKind.default('contact'),
      filter: Filter.nullable().default(null),
      columns: z.array(z.string()).default([]),
      sort: z.array(Sort).default([]),
    }),
    output: SmartList,
    tables: ['smart_lists'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ name: 'VIP clients', filter: { field: 'tags', op: 'is', value: 'vip' }, columns: ['email'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ownerId = ownerOf(context.tenant);
      const env = await filterEnv(db, place, input.kind, context);
      const stored = input.id === undefined ? null : await loadSmartList(db, place, input.id);
      const broken = checkFields(stored !== null && sameValue(stored.filter, input.filter) ? savedFilterEnv(env) : env, input.filter, input.columns, input.sort);
      if (broken.length) throw invalid('filter', `These fields were deleted: ${broken.join(', ')}.`);
      if (input.id === undefined) {
        await nameFree(db, place, ownerId, input.kind, input.name, null);
        const made = await one<Row>(
          db,
          `INSERT INTO smart_lists (sub_account_id, account_id, id, kind, name, owner_id, filter, columns, sort)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb) RETURNING ${COLUMNS}`,
          [place.subAccountId, place.accountId, uuidv7(), input.kind, input.name, ownerId, JSON.stringify(input.filter), JSON.stringify(input.columns), JSON.stringify(input.sort)],
        );
        const list = toList(made as Row);
        log(context, null, list);
        return listOut(list);
      }
      const before = await visibleList(context, place, input.id, true);
      await mayChange(context, place, before);
      if (before.kind !== input.kind) throw invalid('kind', 'A smart list keeps its kind; save a new one instead.');
      await nameFree(db, place, before.ownerId, before.kind, input.name, before.id);
      const same =
        before.name === input.name &&
        sameValue(before.filter, input.filter) &&
        sameValue(before.columns, input.columns) &&
        sameValue(before.sort, input.sort);
      if (same) return kept(context, listOut(before));
      const saved = await one<Row>(
        db,
        `UPDATE smart_lists SET name = $4, filter = $5::jsonb, columns = $6::jsonb, sort = $7::jsonb, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, input.name, JSON.stringify(input.filter), JSON.stringify(input.columns), JSON.stringify(input.sort)],
      );
      const after = toList(saved as Row);
      log(context, before, after);
      return listOut(after);
    },
  });

  const share = recordTool({
    name: 'records.smart-lists.share',
    title: 'Share a smart list',
    description: 'Shares a smart list with chosen Users or the whole Sub-account (both empty makes it private). Each sees only the Records their own Role lets them see.',
    input: z.object({
      id: Id,
      userIds: z.array(Id).default([]),
      wholeSubAccount: z.boolean().default(false).describe("Share with every User of the Sub-account."),
    }),
    output: SmartList,
    tables: ['smart_lists'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID, userIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await visibleList(context, place, input.id, true);
      await mayChange(context, place, before);
      for (const [i, userId] of input.userIds.entries()) await requireStaff(db, place, userId, `userIds.${i}`);
      const userIds = [...new Set(input.userIds)].filter((id) => id !== before.ownerId).sort();
      if (sameValue(userIds, before.sharedWith.userIds) && input.wholeSubAccount === before.sharedWith.subAccount) {
        return kept(context, listOut(before));
      }
      const saved = await one<Row>(
        db,
        `UPDATE smart_lists SET shared_user_ids = $4::uuid[], shared_sub_account = $5, version = version + 1
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, userIds, input.wholeSubAccount],
      );
      const after = toList(saved as Row);
      log(context, before, after);
      return listOut(after);
    },
  });

  const remove = recordTool({
    name: 'records.smart-lists.delete',
    title: 'Delete a smart list',
    description: 'Deletes a smart list for everyone it is shared with. No Record changes.',
    input: z.object({ id: Id }),
    output: SmartList,
    tables: ['smart_lists'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await visibleList(context, place, input.id, true);
      await mayChange(context, place, before);
      const saved = await one<Row>(
        db,
        `UPDATE smart_lists SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [place.subAccountId, place.accountId, before.id],
      );
      const after = toList(saved as Row);
      log(context, before, after);
      return listOut(after);
    },
  });

  const list = recordTool({
    name: 'records.smart-lists.list',
    title: 'List smart lists',
    description: "The caller's smart lists and those shared with them, optionally of one kind.",
    input: z.object({ kind: RecordKind.optional() }),
    output: z.object({ smartLists: z.array(SmartList) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ kind: 'contact' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const userId = actingUser(context.tenant);
      if (userId === null) return { smartLists: [] };
      const found = await rows<Row>(
        db,
        `SELECT ${COLUMNS} FROM smart_lists WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR kind = $3)
           AND (owner_id = $4 OR shared_sub_account OR $4 = ANY (shared_user_ids))
         ORDER BY lower(name), id`,
        [place.subAccountId, place.accountId, input.kind ?? null, userId],
      );
      return { smartLists: found.map((r) => listOut(toList(r))) };
    },
  });

  const get = recordTool({
    name: 'records.smart-lists.get',
    title: 'Get a smart list',
    description: 'One smart list the caller owns or that is shared with them.',
    input: z.object({ id: Id }),
    output: SmartList,
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => listOut(await visibleList(context, placeOf(context.tenant), input.id)),
  });

  return [save, share, remove, list, get];
}

export async function restoreSmartList(db: ClientBase, place: Place, id: string, state: Record<string, unknown> | null): Promise<number> {
  if (state === null) {
    const row = await one<{ version: string }>(
      db,
      'UPDATE smart_lists SET deleted_at = now(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version',
      [place.subAccountId, place.accountId, id],
    );
    return Number(row?.version ?? 0);
  }
  const shared = (state['sharedWith'] ?? { userIds: [], subAccount: false }) as { userIds: string[]; subAccount: boolean };
  const row = await one<{ version: string }>(
    db,
    `UPDATE smart_lists SET name = $4, filter = $5::jsonb, columns = $6::jsonb, sort = $7::jsonb, shared_user_ids = $8::uuid[],
       shared_sub_account = $9, deleted_at = $10, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [
      place.subAccountId,
      place.accountId,
      id,
      state['name'],
      JSON.stringify(state['filter'] ?? null),
      JSON.stringify(state['columns'] ?? []),
      JSON.stringify(state['sort'] ?? []),
      shared.userIds,
      shared.subAccount,
      state['deletedAt'] ?? null,
    ],
  );
  return Number(row?.version ?? 0);
}
