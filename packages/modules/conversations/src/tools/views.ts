// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, actingUser, dbOf, forbidden, isAdmin, notFound, invalid, one, placeOf, recordTool, requireStaff, rows, kept, type Place } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { unreadCount } from '../filter.ts';
import { VIEW, changeObject, loadObject, logObject, type Row, str } from '../objects.ts';
import { ConversationFilter, SharedWith, View } from '../schemas.ts';
import { MODULE } from '../store.ts';
import { databaseNow } from '@mados/db';

type ViewOut = z.input<typeof View>;

function sharedWithOf(row: Row): z.infer<typeof SharedWith> {
  const value = row['shared_with'];
  return Array.isArray(value) ? (value as string[]) : value === 'sub-account' ? 'sub-account' : 'nobody';
}

function sees(row: Row, me: string | null): boolean {
  if (me !== null && row['owner_id'] === me) return true;
  const shared = sharedWithOf(row);
  return shared === 'sub-account' || (Array.isArray(shared) && me !== null && shared.includes(me));
}

async function viewOut(context: ToolContext, db: ClientBase, place: Place, row: Row): Promise<ViewOut> {
  const filter = (row['filter'] ?? {}) as z.infer<typeof ConversationFilter>;
  return {
    id: row.id,
    name: str(row['name']),
    filter,
    ownerId: str(row['owner_id']),
    sharedWith: sharedWithOf(row),
    unreadCount: await unreadCount(db, place, context, filter),
  };
}

export async function viewsFor(context: ToolContext, db: ClientBase, place: Place): Promise<ViewOut[]> {
  const me = actingUser(context.tenant);
  const found = await rows<Row>(db, 'SELECT * FROM conversation_views WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at, id', [
    place.subAccountId,
    place.accountId,
  ]);
  const out: ViewOut[] = [];
  for (const row of found.filter((r) => sees(r, me))) out.push(await viewOut(context, db, place, row));
  return out;
}

async function changeable(context: ToolContext, db: ClientBase, place: Place, id: string, what: string): Promise<Row> {
  const row = await loadObject(db, place, VIEW, id, true);
  const me = actingUser(context.tenant);
  if (!row || row['deleted_at'] !== null || !sees(row, me)) throw notFound();
  if (row['owner_id'] !== me && !(await isAdmin(context, place, MODULE))) throw forbidden(`Only the User who made this view, or an Admin, may ${what} it.`);
  return row;
}

async function nameTaken(db: ClientBase, place: Place, ownerId: string, name: string, except: string | null): Promise<void> {
  const clash = await one(
    db,
    'SELECT 1 FROM conversation_views WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 AND lower(name) = lower($4) AND deleted_at IS NULL AND id <> coalesce($5::uuid, gen_random_uuid())',
    [place.subAccountId, place.accountId, ownerId, name, except],
  );
  if (clash) throw invalid('name', `The name "${name}" is taken: you already have a view called that.`);
}

export function viewTools(): AnyTool[] {
  const save = recordTool({
    name: 'conversations.views.save',
    title: 'Save an inbox view',
    description: 'Saves a filter of the inbox under a name, as a new view or a change to one of yours (with its id). Views start private.',
    input: z.object({ id: Id.optional(), name: z.string().trim().min(1).max(200), filter: ConversationFilter }),
    output: View,
    tables: ['conversation_views'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ name: 'Unread texts', filter: { unread: true, channel: 'sms' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const me = actingUser(context.tenant);
      if (me === null) throw forbidden('Views belong to a User; this principal has none.');
      if (input.id === undefined) {
        await nameTaken(db, place, me, input.name, null);
        const row = await one<Row>(
          db,
          `INSERT INTO conversation_views (sub_account_id, account_id, id, owner_id, name, filter) VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
          [place.subAccountId, place.accountId, uuidv7(), me, input.name, JSON.stringify(input.filter)],
        );
        if (!row) throw new Error('a new view came back empty');
        logObject(context, VIEW, null, row);
        return viewOut(context, db, place, row);
      }
      const row = await changeable(context, db, place, input.id, 'change');
      await nameTaken(db, place, str(row['owner_id']), input.name, row.id);
      if (row['name'] === input.name && sameValue(row['filter'], input.filter)) return kept(context, await viewOut(context, db, place, row));
      const after = await changeObject(context, db, place, VIEW, row, { name: input.name, filter: input.filter });
      return viewOut(context, db, place, after);
    },
  });

  const share = recordTool({
    name: 'conversations.views.share',
    title: 'Share an inbox view',
    description: 'Sets who sees a view: nobody else, the whole Sub-account, or chosen Users. Its maker or an Admin may share it.',
    input: z.object({ id: Id, with: SharedWith }),
    output: View,
    tables: ['conversation_views'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, with: 'sub-account' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await changeable(context, db, place, input.id, 'share');
      if (Array.isArray(input.with)) {
        for (const [i, userId] of input.with.entries()) await requireStaff(db, place, userId, `with.${i}`);
      }
      const next = Array.isArray(input.with) ? [...new Set(input.with)].sort() : input.with;
      if (sameValue(sharedWithOf(row), next)) return kept(context, await viewOut(context, db, place, row));
      const after = await changeObject(context, db, place, VIEW, row, { shared_with: next });
      return viewOut(context, db, place, after);
    },
  });

  const remove = recordTool({
    name: 'conversations.views.delete',
    title: 'Delete an inbox view',
    description: 'Deletes a view for everyone who sees it. Its maker or an Admin may delete it; undo brings it back, shared as before.',
    input: z.object({ id: Id }),
    output: View,
    tables: ['conversation_views'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await changeable(context, db, place, input.id, 'delete');
      const after = await changeObject(context, db, place, VIEW, row, { deleted_at: (await databaseNow(db)).toISOString() });
      return viewOut(context, db, place, after);
    },
  });

  return [save, share, remove];
}
