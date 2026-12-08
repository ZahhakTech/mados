// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, forbidden, invalid, kept, notFound, placeOf, userInSubAccount } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { createItem, findItem, listItems, saveItem, sameValue, type Item } from '../items.ts';
import { Id, Project } from '../assistant/shapes.ts';
import { projectFor, type ProjectData } from './assistant.ts';
import { aiTool } from './shapes.ts';

const BASELINE = { module: 'contacts', action: 'view' } as const;
const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const Name = z.string().trim().min(1).max(200);

const projectOut = (p: Item<ProjectData>, subAccountId: string) => ({
  id: p.id,
  name: p.name ?? '',
  instructions: p.data.instructions,
  fileIds: p.data.fileIds,
  ownerId: p.userId ?? '',
  sharedWith: p.data.sharedWith,
  subAccountId,
});

function me(context: ToolContext): string {
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('Projects belong to a User.');
  return user;
}

async function named(context: ToolContext, userId: string, name: string, except: string | null): Promise<Item<ProjectData> | undefined> {
  const [found] = await listItems<ProjectData>(dbOf(context), placeOf(context.tenant), 'project', 'user_id = $4 AND lower(name) = lower($5) AND id <> $6', [userId, name, except ?? '00000000-0000-0000-0000-000000000000']);
  return found;
}

async function nameFree(context: ToolContext, userId: string, name: string, except: string | null): Promise<void> {
  const clash = await named(context, userId, name, except);
  if (clash) throw invalid('name', `You already have a project called "${clash.name ?? name}".`);
}

export function projectTools(): AnyTool[] {
  const create = aiTool({
    name: 'assistant.projects.create',
    title: 'Create an assistant project',
    description: 'A project for your assistant chats in this Sub-account: instructions and reference files every chat in it follows. It is private to you until you share it.',
    input: z.object({ name: Name, instructions: z.string().max(20_000).optional(), fileIds: z.array(Id).max(50).optional() }),
    output: Project,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: ['user'],
    permission: BASELINE,
    examples: [{ name: 'Spring launch', instructions: 'Write in a friendly tone.' }],
    handler: async (input, context) => {
      const userId = me(context);
      const there = await named(context, userId, input.name, null);
      const wanted = { instructions: input.instructions ?? '', fileIds: [...new Set(input.fileIds ?? [])] };
      if (there && there.name === input.name && sameValue(wanted, { instructions: there.data.instructions, fileIds: there.data.fileIds })) return kept(context, projectOut(there, placeOf(context.tenant).subAccountId));
      await nameFree(context, userId, input.name, null);
      const made = await createItem<ProjectData>(context, {
        kind: 'project',
        userId,
        name: input.name,
        data: { instructions: input.instructions ?? '', fileIds: [...new Set(input.fileIds ?? [])], sharedWith: [] },
      });
      return projectOut(made, placeOf(context.tenant).subAccountId);
    },
  });

  const own = async (context: ToolContext, id: string): Promise<Item<ProjectData>> => {
    const p = await findItem<ProjectData>(dbOf(context), placeOf(context.tenant), 'project', id, { lock: true });
    if (!p || p.userId !== me(context)) throw notFound();
    return p;
  };

  const update = aiTool({
    name: 'assistant.projects.update',
    title: 'Change an assistant project',
    description: "Renames one of your projects, or changes its instructions or reference files; every chat in it follows them from its next message.",
    input: z.object({ id: Id, name: Name.optional(), instructions: z.string().max(20_000).optional(), fileIds: z.array(Id).max(50).optional() }),
    output: Project,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: ['user'],
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID, instructions: 'Write in a friendly tone.' }],
    handler: async (input, context) => {
      const before = await own(context, input.id);
      const name = input.name ?? before.name;
      if (input.name !== undefined && input.name.toLowerCase() !== (before.name ?? '').toLowerCase()) await nameFree(context, before.userId ?? '', input.name, before.id);
      const data = { ...before.data, instructions: input.instructions ?? before.data.instructions, fileIds: input.fileIds === undefined ? before.data.fileIds : [...new Set(input.fileIds)] };
      const saved = await saveItem(context, before, data, { name });
      const out = projectOut(saved, placeOf(context.tenant).subAccountId);
      return saved === before ? kept(context, out) : out;
    },
  });

  const share = aiTool({
    name: 'assistant.projects.share',
    title: 'Share an assistant project',
    description: "Shares one of your projects with chosen Users of this Sub-account (an empty list makes it private again). They see its instructions and files and start their own chats in it; it never shares your rights or your chats.",
    input: z.object({ id: Id, userIds: z.array(Id).max(200) }),
    output: Project,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: ['user'],
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID, userIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const before = await own(context, input.id);
      const place = placeOf(context.tenant);
      const db = dbOf(context);
      for (const [i, userId] of input.userIds.entries()) {
        if (!(await userInSubAccount(db, place, userId)).ok) throw invalid(`userIds.${i}`, 'That is not a User of this Sub-account.');
      }
      const sharedWith = [...new Set(input.userIds.filter((u) => u !== before.userId))].sort();
      const saved = sameValue(sharedWith, before.data.sharedWith) ? before : await saveItem(context, before, { ...before.data, sharedWith });
      const out = projectOut(saved, place.subAccountId);
      return saved === before ? kept(context, out) : out;
    },
  });

  const list = aiTool({
    name: 'assistant.projects.list',
    title: 'List your assistant projects',
    description: 'Your projects in this Sub-account, and those shared with you.',
    input: z.object({}),
    output: z.object({ projects: z.array(Project) }),
    tables: [],
    actionClass: 'read',
    principals: ['user'],
    permission: BASELINE,
    examples: [{}],
    handler: async (_input, context) => {
      const userId = actingUser(context.tenant) ?? '';
      const place = placeOf(context.tenant);
      const found = await listItems<ProjectData>(dbOf(context), place, 'project', "user_id = $4 OR data->'sharedWith' ? $4::text", [userId]);
      return { projects: found.map((p) => projectOut(p, place.subAccountId)) };
    },
  });

  const get = aiTool({
    name: 'assistant.projects.get',
    title: 'Open an assistant project',
    description: 'One of your projects, or one shared with you, with its instructions and files.',
    input: z.object({ id: Id }),
    output: Project,
    tables: [],
    actionClass: 'read',
    principals: ['user'],
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const p = await projectFor(dbOf(context), place, input.id, actingUser(context.tenant) ?? '');
      if (!p) throw notFound();
      return projectOut(p, place.subAccountId);
    },
  });

  return [create, update, share, list, get];
}
