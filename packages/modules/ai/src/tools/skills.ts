// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { actingUser, dbOf, forbidden, invalid, kept, notFound, placeOf } from '@mados/record-core';
import type { AnyTool, ToolContext } from '@mados/tools';
import * as z from 'zod';
import { createItem, findItem, listItems, saveItem, sameValue, type Item } from '../items.ts';
import { Id, Skill } from '../assistant/shapes.ts';
import { skillsFor, type SkillData } from './assistant.ts';
import { MODULE, SETTINGS_PRINCIPALS, aiTool } from './shapes.ts';

const BASELINE = { module: 'contacts', action: 'view' } as const;
const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const Name = z.string().trim().min(1).max(200);
const Instructions = z.string().max(50_000);

const SHARED_ITEM_CALLS = ['shared-items.link', 'shared-items.publish', 'shared-items.push', 'shared-items.pushes.step', 'shared-items.follow', 'shared-items.pushes.rollback', 'shared-items.unlink'];
const byAccount = (context: ToolContext): boolean => (context.via ?? []).some((name) => SHARED_ITEM_CALLS.includes(name));

const COPY = { snapshots: 'not-applicable', sharedItems: 'link', reason: 'A skill the Account sets is a Shared item; Snapshots do not carry skills yet.' } as const;

const skillOut = (s: Item<SkillData>) => ({ id: s.id, name: s.name ?? '', instructions: s.data.instructions, fileIds: s.data.fileIds, scope: s.data.scope, ownerId: s.data.scope === 'mine' ? s.userId : null });

async function mayPublish(context: ToolContext): Promise<boolean> {
  return (await context.mayDo?.(MODULE, 'manage-settings')) ?? false;
}

async function named(context: ToolContext, owner: string | null, name: string, except: string | null): Promise<Item<SkillData> | undefined> {
  const [found] = await listItems<SkillData>(
    dbOf(context),
    placeOf(context.tenant),
    'skill',
    'user_id IS NOT DISTINCT FROM $4::uuid AND lower(name) = lower($5) AND id <> $6',
    [owner, name, except ?? '00000000-0000-0000-0000-000000000000'],
  );
  return found;
}

async function nameFree(context: ToolContext, owner: string | null, name: string, except: string | null): Promise<void> {
  const clash = await named(context, owner, name, except);
  if (clash) throw invalid('name', `There is already a skill called "${clash.name ?? name}".`);
}

function needsInstructions(text: string | undefined): void {
  if (text !== undefined && text.trim() === '') throw invalid('instructions', 'A skill needs instructions: say what the AI should do when it uses it.');
}

export function skillTools(): AnyTool[] {
  const create = aiTool({
    name: 'ai.skills.create',
    title: 'Save a skill for AI',
    description: "Saves a named set of instructions, with optional files, that the assistant, Routines and workflow AI steps load when a task matches it, such as 'monthly client report'. scope 'mine' keeps it for you; 'sub-account' publishes it to everyone here, which needs manage-settings in AI. It never adds rights or skips a preview card or approval.",
    input: z.object({ name: Name, instructions: Instructions, fileIds: z.array(Id).max(20).optional(), scope: z.enum(['mine', 'sub-account']).optional() }),
    output: Skill,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: BASELINE,
    copy: COPY,
    examples: [{ name: 'call notes', instructions: 'Lay out call notes as: Who, What was said, Next step.', scope: 'mine' }],
    handler: async (input, context) => {
      needsInstructions(input.instructions);
      const account = byAccount(context);
      const scope = account ? 'account' : (input.scope ?? 'mine');
      const userId = actingUser(context.tenant);
      if (scope === 'sub-account' && !(await mayPublish(context))) throw forbidden('Publishing a skill to the whole Sub-account needs manage-settings in AI.');
      if (scope === 'mine' && userId === null) throw invalid('scope', 'Only a User keeps skills of their own; publish it to the Sub-account instead.');
      const owner = scope === 'mine' ? userId : null;
      const there = await named(context, owner, input.name, null);
      const wanted = { instructions: input.instructions, fileIds: [...new Set(input.fileIds ?? [])], scope };
      if (there && there.name === input.name && sameValue(wanted, there.data)) return kept(context, skillOut(there));
      await nameFree(context, owner, input.name, null);
      const made = await createItem<SkillData>(context, { kind: 'skill', userId: owner, name: input.name, data: { instructions: input.instructions, fileIds: [...new Set(input.fileIds ?? [])], scope } });
      return skillOut(made);
    },
  });

  const visible = async (context: ToolContext, id: string, lock = false): Promise<Item<SkillData>> => {
    const s = await findItem<SkillData>(dbOf(context), placeOf(context.tenant), 'skill', id, { lock });
    if (!s || (s.data.scope === 'mine' && s.userId !== actingUser(context.tenant))) throw notFound();
    return s;
  };

  const mayChange = async (context: ToolContext, s: Item<SkillData>, publishing: boolean): Promise<void> => {
    if (byAccount(context)) return;
    if (s.data.scope === 'account') throw forbidden('The Account set this skill; it changes it through its Shared item.');
    if ((s.data.scope === 'sub-account' || publishing) && !(await mayPublish(context))) throw forbidden('Publishing a skill, or changing a published one, needs manage-settings in AI.');
  };

  const update = aiTool({
    name: 'ai.skills.update',
    title: 'Change a skill',
    description: "Renames a skill or changes its instructions; scope 'sub-account' publishes your own skill to everyone here, which needs manage-settings in AI, as changing a published skill does.",
    input: z.object({ id: Id, name: Name.optional(), instructions: Instructions.optional(), fileIds: z.array(Id).max(20).optional(), scope: z.enum(['mine', 'sub-account']).optional() }),
    output: Skill,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: BASELINE,
    copy: COPY,
    examples: [{ id: EXAMPLE_ID, scope: 'sub-account' }],
    handler: async (input, context) => {
      needsInstructions(input.instructions);
      const before = await visible(context, input.id, true);
      const scope = byAccount(context) ? before.data.scope : (input.scope ?? before.data.scope);
      await mayChange(context, before, scope === 'sub-account' && before.data.scope === 'mine');
      if (scope === 'mine' && before.data.scope !== 'mine') throw forbidden('A published skill stays published; delete it instead.');
      const owner = scope === 'mine' ? before.userId : null;
      const name = input.name ?? before.name ?? '';
      if (name.toLowerCase() !== (before.name ?? '').toLowerCase() || owner !== before.userId) await nameFree(context, owner, name, before.id);
      const data: SkillData = { ...before.data, scope, instructions: input.instructions ?? before.data.instructions, fileIds: input.fileIds === undefined ? before.data.fileIds : [...new Set(input.fileIds)] };
      const saved = await saveItem(context, before, data, { name, userId: owner });
      const out = skillOut(saved);
      return saved === before ? kept(context, out) : out;
    },
  });

  const remove = aiTool({
    name: 'ai.skills.delete',
    title: 'Delete a skill',
    description: 'Deletes one of your skills, or (with manage-settings in AI) one published to the Sub-account; undo puts it back. A skill the Account set goes when the Account unlinks it.',
    input: z.object({ id: Id }),
    output: Skill,
    tables: ['ai_items'],
    actionClass: 'reversible',
    principals: SETTINGS_PRINCIPALS,
    permission: BASELINE,
    copy: COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const before = await visible(context, input.id, true);
      await mayChange(context, before, false);
      return skillOut(await saveItem(context, before, before.data, { deleted: true }));
    },
  });

  const list = aiTool({
    name: 'ai.skills.list',
    title: 'List skills',
    description: 'The skills AI may load for you here: your own, those published to the Sub-account, and those the Account set.',
    input: z.object({}),
    output: z.object({ skills: z.array(Skill) }),
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: BASELINE,
    examples: [{}],
    handler: async (_input, context) => ({ skills: (await skillsFor(dbOf(context), placeOf(context.tenant), actingUser(context.tenant) ?? '00000000-0000-0000-0000-000000000000')).map(skillOut) }),
  });

  const get = aiTool({
    name: 'ai.skills.get',
    title: 'Open a skill',
    description: 'One skill you may use here, with its instructions and files.',
    input: z.object({ id: Id }),
    output: Skill,
    tables: [],
    actionClass: 'read',
    principals: SETTINGS_PRINCIPALS,
    permission: BASELINE,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => skillOut(await visible(context, input.id)),
  });

  return [create, update, remove, list, get];
}
