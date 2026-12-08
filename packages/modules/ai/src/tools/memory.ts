// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, forbidden, kept, notFound, placeOf } from '@mados/record-core';
import { EventJobInput, type AnyTool, type PrincipalKind, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { createItem, findItem, listItems, saveItem, type Item } from '../items.ts';
import { Id, MemoryItem } from '../assistant/shapes.ts';
import { ERASURE_READ, erasedHere, memoryEnabled, memoryOf, type MemoryData } from './assistant.ts';
import { aiTool } from './shapes.ts';

const BASELINE = { module: 'contacts', action: 'view' } as const;
const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const OWNERS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine'];

export const MEMORY_UPDATE = 'assistant.memory.update';

const itemOut = (m: Item<MemoryData>) => ({ id: m.id, text: m.data.text, recordIds: m.data.recordIds, routineId: m.data.routineId, createdAt: m.createdAt });

function me(context: ToolContext): string {
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('Memory belongs to a User.');
  return user;
}

export function memoryTools(): AnyTool[] {
  const own = async (context: ToolContext, id: string, lock = false): Promise<Item<MemoryData>> => {
    const m = await findItem<MemoryData>(dbOf(context), placeOf(context.tenant), 'memory', id, { lock });
    if (!m || m.userId !== actingUser(context.tenant)) throw notFound();
    return m;
  };

  const list = aiTool({
    name: 'assistant.memory.list',
    title: 'See what the assistant remembers',
    description: "What your assistant remembers for you in this Sub-account (or one of your Routines), and whether memory is on.",
    input: z.object({ routineId: Id.optional() }),
    output: z.object({ items: z.array(MemoryItem), enabled: z.boolean() }),
    tables: [],
    actionClass: 'read',
    principals: OWNERS,
    permission: BASELINE,
    includes: [ERASURE_READ],
    examples: [{}],
    handler: async (input, context) => {
      const userId = me(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return { items: (await memoryOf(context, userId, input.routineId ?? null)).map(itemOut), enabled: await memoryEnabled(db, place, userId) };
    },
  });

  const get = aiTool({
    name: 'assistant.memory.get',
    title: 'Open a memory item',
    description: 'One fact your assistant remembers for you.',
    input: z.object({ id: Id }),
    output: MemoryItem,
    tables: [],
    actionClass: 'read',
    principals: OWNERS,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => itemOut(await own(context, input.id)),
  });

  const update = aiTool({
    name: MEMORY_UPDATE,
    title: 'Remember something, or change what is remembered',
    description:
      'Adds a fact for your assistant to remember (text without an id: what the assistant calls when you ask it to remember something, linked to the Records it names), edits one (id and text), or turns memory on or off (enabled). Memory is yours alone, in this Sub-account.',
    input: z.object({ id: Id.optional(), text: z.string().trim().min(1).max(2_000).optional(), recordIds: z.array(Id).max(50).optional(), enabled: z.boolean().optional() }),
    output: z.object({ item: MemoryItem.nullable(), enabled: z.boolean() }),
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: OWNERS,
    permission: BASELINE,
    examples: [{ text: 'Sam wants reports as tables.' }, { enabled: false }],
    handler: async (input, context) => {
      const userId = me(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let changedAny = false;
      let enabled = await memoryEnabled(db, place, userId);
      if (input.enabled !== undefined && input.enabled !== enabled) {
        const [setting] = await listItems<{ enabled: boolean }>(db, place, 'memory-settings', 'user_id = $4', [userId]);
        if (setting) await saveItem(context, setting, { enabled: input.enabled });
        else await createItem(context, { kind: 'memory-settings', userId, data: { enabled: input.enabled } });
        enabled = input.enabled;
        changedAny = true;
      }
      let item: Item<MemoryData> | null = null;
      if (input.id !== undefined) {
        const before = await own(context, input.id, true);
        const data = { ...before.data, text: input.text ?? before.data.text, recordIds: input.recordIds === undefined ? before.data.recordIds : [...new Set(input.recordIds)] };
        item = await saveItem(context, before, data);
        changedAny ||= item !== before;
      } else if (input.text !== undefined) {
        item = await createItem<MemoryData>(context, { kind: 'memory', userId, data: { text: input.text, recordIds: [...new Set(input.recordIds ?? [])], routineId: null } });
        changedAny = true;
      }
      const out = { item: item ? itemOut(item) : null, enabled };
      return changedAny ? out : kept(context, out);
    },
  });

  const remove = aiTool({
    name: 'assistant.memory.delete',
    title: 'Forget a memory item',
    description: 'Deletes one fact your assistant remembers; undo puts it back.',
    input: z.object({ id: Id }),
    output: MemoryItem,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: OWNERS,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const before = await own(context, input.id, true);
      return itemOut(await saveItem(context, before, before.data, { deleted: true }));
    },
  });

  const forget = aiTool({
    name: 'assistant.memory.forget',
    title: 'Forget what was remembered about an erased Contact',
    description: "The platform's own job: once a Contact is erased, every memory item of any User or Routine here that names it is deleted for good.",
    input: EventJobInput,
    output: z.object({ forgotten: z.number().int() }),
    tables: ['ai_items'],
    actionClass: 'irreversible',
    undo: { none: "An erased Contact's memory stays forgotten." },
    principals: ['system'],
    permission: BASELINE,
    onEvents: ['contacts.erased'],
    platformCalls: [ERASURE_READ],
    examples: [{ eventId: EXAMPLE_ID, type: 'contacts.erased', recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordKind !== 'contact' || input.recordId === null) return kept(context, { forgotten: 0 });
      if (!(await erasedHere(context, 'assistant.memory.forget', { eventId: input.eventId, recordId: input.recordId }))) return kept(context, { forgotten: 0 });
      const place = placeOf(context.tenant);
      const named = await listItems<MemoryData>(dbOf(context), place, 'memory', "data->'recordIds' ? $4::text", [input.recordId]);
      if (named.length === 0) return kept(context, { forgotten: 0 });
      await dbOf(context).query("DELETE FROM ai_items WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'memory' AND data->'recordIds' ? $3::text", [place.subAccountId, place.accountId, input.recordId]);
      for (const m of named) {
        context.activity.change({ recordKind: 'ai.memory', recordId: m.id, before: { forgotten: false }, after: { forgotten: true }, versionBefore: m.version, versionAfter: m.version + 1 });
      }
      return { forgotten: named.length };
    },
  });

  return [list, get, update, remove, forget];
}
