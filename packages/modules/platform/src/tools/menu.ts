// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { create, find, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, PEOPLE, derivedId, dbOf, forbidden, invalid, notFound, platformTool, requireUser, rows, same } from '../util.ts';

export const MENU_LAYOUT = 'menu-layout';
export const MENU_PINS = 'menu-pins';
export const MENU_ASSIGNMENTS = 'menu-assignments';

const PageKey = z.string().regex(/^[a-z][a-z0-9:._-]{0,79}$/, 'A page key is lower-case letters, digits and : . _ -, such as contacts.');
const Label = z.string().trim().min(1).max(40);
const LayoutItem = z.object({ key: PageKey, label: Label.optional(), hidden: z.boolean().default(false) });
const Group = z.object({
  type: z.literal('group'),
  id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'A group id is lower-case letters, digits and -, such as crm.'),
  label: Label,
  hidden: z.boolean().default(false),
  items: z.array(LayoutItem).max(40),
});
const Entry = z.discriminatedUnion('type', [z.object({ type: z.literal('item'), key: PageKey, label: Label.optional(), hidden: z.boolean().default(false) }), Group]);
const Entries = z.array(Entry).max(40);
type Entries = z.output<typeof Entries>;

interface LayoutData {
  name: string;
  entries: Entries;
}

interface AssignmentsData {
  bySubAccount: Record<string, string>;
}

const Layout = z.object({ id: Id, name: z.string(), entries: Entries, subAccountIds: z.array(Id), version: z.number().int() });
const layoutOut = (o: PlatformObject<LayoutData>, on: AssignmentsData['bySubAccount']) => ({
  id: o.id,
  name: o.data.name,
  entries: o.data.entries,
  subAccountIds: Object.keys(on).filter((sub) => on[sub] === o.id),
  version: o.version,
});

async function assignmentsOf(context: ToolContext, lock = false): Promise<PlatformObject<AssignmentsData> | null> {
  const [found] = await list<AssignmentsData>(dbOf(context), MENU_ASSIGNMENTS, 'o.sub_account_id IS NULL');
  return found && lock ? find<AssignmentsData>(dbOf(context), MENU_ASSIGNMENTS, found.id, { lock: true }) : (found ?? null);
}
const onOf = async (context: ToolContext) => (await assignmentsOf(context))?.data.bySubAccount ?? {};

function refuseRepeats(entries: Entries): void {
  const keys = new Set<string>();
  const groups = new Set<string>();
  entries.forEach((entry, n) => {
    if (entry.type === 'group') {
      if (groups.has(entry.id)) throw invalid(`entries.${n}.id`, `The layout already has a group "${entry.id}".`);
      groups.add(entry.id);
    }
    const items = entry.type === 'group' ? entry.items.map((item, m) => ({ key: item.key, path: `entries.${n}.items.${m}.key` })) : [{ key: entry.key, path: `entries.${n}.key` }];
    for (const { key, path } of items) {
      if (keys.has(key)) throw invalid(path, `The layout already lists the page "${key}".`);
      keys.add(key);
    }
  });
}

const sameEntries = (a: Entries, b: Entries) => same(a, b);

function requireAccount(context: ToolContext): void {
  if (context.tenant.subAccountId !== null) throw forbidden("A layout is the Account's: change it from the agency view.");
}

async function liveLayout(context: ToolContext, id: string, lock = false): Promise<PlatformObject<LayoutData>> {
  const found = await find<LayoutData>(dbOf(context), MENU_LAYOUT, id, { lock });
  if (!found || found.subAccountId !== null) throw notFound();
  return found;
}

async function refuseName(context: ToolContext, name: string, except: string | null): Promise<void> {
  const taken = (await list<LayoutData>(dbOf(context), MENU_LAYOUT)).some((l) => l.id !== except && l.data.name.toLowerCase() === name.toLowerCase());
  if (taken) throw invalid('name', `A layout named "${name}" already exists. Choose another name.`);
}

const pinsId = (accountId: string, userId: string) => derivedId('menu-pins', accountId, userId);
const AGENCY = 'agency';
const MAX_PINS = 20;

interface PinsData {
  places: Record<string, string[]>;
}

export function menuTools(): AnyTool[] {
  const layoutsList = platformTool({
    name: 'menu.layouts.list',
    title: 'List menu layouts',
    description: "The Account's menu layouts: each one's name, groups and pages in order, and the Sub-accounts that use it. A Sub-account on none shows the Default layout.",
    input: z.object({}),
    output: z.object({ layouts: z.array(Layout) }),
    tables: [],
    actionClass: 'read',
    scope: 'account',
    permission: { module: 'brands', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const on = await onOf(context);
      return { layouts: (await list<LayoutData>(dbOf(context), MENU_LAYOUT, 'o.sub_account_id IS NULL')).map((l) => layoutOut(l, on)) };
    },
  });

  const layoutGet = platformTool({
    name: 'menu.layout.get',
    title: 'Read your menu layout',
    description:
      "The menu layout of the Sub-account you are in: its name, groups and pages in order, or null when it shows the Default layout. Pages hidden here still open for whoever may open them; the menu also leaves out what your Brand hides and what your Role cannot see.",
    input: z.object({}),
    output: z.object({ layout: Layout.omit({ subAccountIds: true }).nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'settings', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (_input, context) => {
      const here = context.tenant.subAccountId;
      const layoutId = here === null ? undefined : (await onOf(context))[here];
      const found = layoutId === undefined ? null : await find<LayoutData>(dbOf(context), MENU_LAYOUT, layoutId);
      if (!found || found.subAccountId !== null) return { layout: null };
      return { layout: { id: found.id, name: found.data.name, entries: found.data.entries, version: found.version } };
    },
  });

  const layoutCreate = platformTool({
    name: 'menu.layouts.create',
    forAgencies: true,
    title: 'Add a menu layout',
    description:
      'Saves a named menu layout: groups (each a name and its pages in order, hidden or shown) and pages on their own, by page key (contacts, calendars, media, marketplace). It applies to no Sub-account until menu.layouts.assign. Hiding a page changes no rights.',
    input: z.object({ name: Label, entries: Entries }),
    output: Layout,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ name: 'Dental clinics', entries: [{ type: 'item', key: 'home' }, { type: 'group', id: 'crm', label: 'Patients', items: [{ key: 'contacts' }, { key: 'calendars' }] }] }],
    handler: async (input, context) => {
      requireAccount(context);
      refuseRepeats(input.entries);
      const already = (await list<LayoutData>(dbOf(context), MENU_LAYOUT, 'o.sub_account_id IS NULL')).find((l) => l.data.name === input.name && sameEntries(l.data.entries, input.entries));
      if (already) return kept(context, layoutOut(already, await onOf(context)));
      await refuseName(context, input.name, null);
      return layoutOut(await create<LayoutData>(context, { kind: MENU_LAYOUT, subAccountId: null, data: { name: input.name, entries: input.entries } }), {});
    },
  });

  const layoutUpdate = platformTool({
    name: 'menu.layouts.update',
    forAgencies: true,
    title: 'Change a menu layout',
    description:
      'Renames a menu layout or replaces its groups and pages: rename, reorder, hide or show a group or page, move a page to another group, add or remove one. Every Sub-account on it shows the change at once. Hiding a page changes no rights.',
    input: z.object({ id: Id, name: Label.optional(), entries: Entries.optional() }),
    output: Layout,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, name: 'Dental clinics' }],
    handler: async (input, context) => {
      requireAccount(context);
      const found = await liveLayout(context, input.id, true);
      if (input.entries) refuseRepeats(input.entries);
      if (input.name !== undefined && input.name.toLowerCase() !== found.data.name.toLowerCase()) await refuseName(context, input.name, found.id);
      const saved = await save(context, found, { ...found.data, name: input.name ?? found.data.name, entries: input.entries ?? found.data.entries });
      const on = await onOf(context);
      return saved === found ? kept(context, layoutOut(saved, on)) : layoutOut(saved, on);
    },
  });

  const layoutDelete = platformTool({
    name: 'menu.layouts.delete',
    forAgencies: true,
    title: 'Delete a menu layout',
    description: 'Deletes a menu layout. The Sub-accounts on it show the Default layout; undo brings the layout back with them on it.',
    input: z.object({ id: Id }),
    output: Layout,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccount(context);
      const found = await liveLayout(context, input.id, true);
      return layoutOut(await save(context, found, found.data, { deleted: true }), await onOf(context));
    },
  });

  const layoutAssign = platformTool({
    name: 'menu.layouts.assign',
    forAgencies: true,
    title: 'Apply a menu layout to Sub-accounts',
    description:
      "Puts the named Sub-accounts on a menu layout, taking them off any other, or back on the Default layout with layoutId null. Each Sub-account must be one of this Account's. Their Users see it on their next page.",
    input: z.object({ layoutId: Id.nullable(), subAccountIds: z.array(Id).min(1).max(1000) }),
    output: z.object({ layoutId: Id.nullable(), subAccountIds: z.array(Id) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ layoutId: EXAMPLE_ID, subAccountIds: [EXAMPLE_ID] }, { layoutId: null, subAccountIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      requireAccount(context);
      const db = dbOf(context);
      const asked = [...new Set(input.subAccountIds)];
      const ours = new Set(
        (await rows<{ id: string }>(db, 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[]) AND tenancy.sub_account_live(account_id, id)', [asked])).map((r) => r.id),
      );
      const missing = input.subAccountIds.findIndex((id) => !ours.has(id));
      if (missing !== -1) throw invalid(`subAccountIds.${missing}`, 'That is not a Sub-account of this Account.');
      if (input.layoutId !== null) await liveLayout(context, input.layoutId);
      const before = await assignmentsOf(context, true);
      const bySubAccount = { ...(before?.data.bySubAccount ?? {}) };
      for (const sub of asked) {
        if (input.layoutId === null) delete bySubAccount[sub];
        else bySubAccount[sub] = input.layoutId;
      }
      let changed = true;
      if (!before) {
        if (Object.keys(bySubAccount).length === 0) changed = false;
        else await create<AssignmentsData>(context, { kind: MENU_ASSIGNMENTS, id: derivedId('menu-assignments', context.tenant.accountId), subAccountId: null, data: { bySubAccount } });
      } else changed = (await save(context, before, { bySubAccount })) !== before;
      const out = { layoutId: input.layoutId, subAccountIds: asked };
      return changed ? out : kept(context, out);
    },
  });

  const pinsOf = async (context: ToolContext, me: string) => find<PinsData>(dbOf(context), MENU_PINS, pinsId(context.tenant.accountId, me), { accountId: context.tenant.accountId });
  const placeOf = (context: ToolContext) => context.tenant.subAccountId ?? AGENCY;

  const pinsGet = platformTool({
    name: 'menu.pins.get',
    title: 'Read your pinned pages',
    description: 'The pages you pinned to the top of the menu where you are (this Sub-account, or the agency view), in order, by page key.',
    input: z.object({}),
    output: z.object({ pins: z.array(PageKey) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (_input, context) => {
      const me = requireUser(context.tenant);
      return { pins: (await pinsOf(context, me))?.data.places[placeOf(context)] ?? [] };
    },
  });

  const pinsSet = platformTool({
    name: 'menu.pins.set',
    title: 'Pin pages to your menu',
    description: `Replaces the pages you pin to the top of the menu where you are (this Sub-account, or the agency view), in order, by page key: at most ${MAX_PINS}. An empty list unpins all. Only you see your pins; pinning changes no rights.`,
    input: z.object({ pins: z.array(PageKey).max(MAX_PINS) }),
    output: z.object({ pins: z.array(PageKey) }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    examples: [{ pins: ['contacts', 'calendars'] }, { pins: [] }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const pins = [...new Set(input.pins)];
      const found = await pinsOf(context, me);
      const place = placeOf(context);
      const places = { ...(found?.deletedAt === null ? found.data.places : {}) };
      if (pins.length === 0) delete places[place];
      else places[place] = pins;
      if (!found) {
        await create<PinsData>(context, { kind: MENU_PINS, id: pinsId(context.tenant.accountId, me), subAccountId: null, userId: me, data: { places } });
        return { pins };
      }
      const saved = await save(context, found, { places }, { deleted: false });
      return saved === found ? kept(context, { pins }) : { pins };
    },
  });

  return [layoutsList, layoutGet, layoutCreate, layoutUpdate, layoutDelete, layoutAssign, pinsGet, pinsSet];
}
