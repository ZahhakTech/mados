// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, derivedId, forbidden, invalid, json, mayDoAll, notFound, one, type RecordUndoTarget } from '@mados/record-core';
import { kept, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Id, MODULES, Menu, MenuItem, brandTool } from '../shapes.ts';
import { MENU_KIND, lookHere, loadBrand, requireAccountScope, type BrandHosts } from '../store.ts';

interface MenuState {
  brandId: string;
  clientPlanId: string | null;
  items: MenuItem[];
  allowIds: boolean;
}

export function defaultItems(): MenuItem[] {
  return MODULES.map((m) => ({ key: m.key, label: m.label, hidden: false }));
}

const menuId = (accountId: string, brandId: string, clientPlanId: string | null) => derivedId('brand-menu', accountId, brandId, clientPlanId ?? '');

async function loadMenu(db: ClientBase, brandId: string, clientPlanId: string | null, lock = false): Promise<MenuState & { id: string | null; version: number }> {
  const row = await one<{ id: string; items: MenuItem[]; allow_ids: boolean; version: string }>(
    db,
    `SELECT id, items, allow_ids, version::text AS version FROM brand_menus
      WHERE account_id = tenancy.account_id() AND brand_id = $1 AND client_plan_id IS NOT DISTINCT FROM $2 ${lock ? 'FOR UPDATE' : ''}`,
    [brandId, clientPlanId],
  );
  if (!row) return { id: null, brandId, clientPlanId, items: clientPlanId === null ? defaultItems() : [], allowIds: false, version: 0 };
  return { id: row.id, brandId, clientPlanId, items: row.items, allowIds: row.allow_ids, version: Number(row.version) };
}

async function writeMenu(db: ClientBase, id: string, s: MenuState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO brand_menus (account_id, id, brand_id, client_plan_id, items, allow_ids) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5)
     ON CONFLICT (account_id, id) DO UPDATE SET items = EXCLUDED.items, allow_ids = EXCLUDED.allow_ids, version = brand_menus.version + 1
     RETURNING version::text AS version`,
    [id, s.brandId, s.clientPlanId, JSON.stringify(s.items), s.allowIds],
  );
  return Number(row?.version ?? 1);
}

export const menuUndoTarget: RecordUndoTarget = {
  account: { module: 'brands', action: 'manage-settings' },
  async lockVersion(db: ClientBase, _place: unknown, id: string): Promise<number | null> {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM brand_menus WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db: ClientBase, _place: unknown, id: string, state: unknown): Promise<{ version: number }> {
    if (state === null) {
      const row = await one<{ version: string }>(
        db,
        `UPDATE brand_menus SET items = CASE WHEN client_plan_id IS NULL THEN $2::jsonb ELSE '[]'::jsonb END, allow_ids = false, version = version + 1
          WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version`,
        [id, JSON.stringify(defaultItems())],
      );
      return { version: Number(row?.version ?? 0) };
    }
    return { version: await writeMenu(db, id, state as MenuState) };
  },
};

function opened(url: string, passIds: boolean, allowIds: boolean, userId: string | null, subAccountId: string): string {
  if (!passIds || !allowIds || userId === null) return url;
  const target = new URL(url);
  target.searchParams.set('userId', userId);
  target.searchParams.set('subAccountId', subAccountId);
  return target.toString();
}

const isModule = (key: string) => MODULES.some((m) => m.key === key);

async function planAndSwitches(context: ToolContext): Promise<{ clientPlanId: string | null; off: Set<string> }> {
  const seats = await context.tools.call('client-plans.seats.get', {});
  if (!seats.ok) return { clientPlanId: null, off: new Set() };
  const data = seats.data as { clientPlanId?: string | null; features?: { module: string; on: boolean }[] };
  return { clientPlanId: data.clientPlanId ?? null, off: new Set((data.features ?? []).filter((f) => !f.on).map((f) => f.module)) };
}

function actingUserOf(context: ToolContext): string | null {
  const { kind, id, onBehalfOf } = context.tenant.principal;
  if (kind === 'user') return id;
  return onBehalfOf ?? null;
}

export function menuTools(hosts: BrandHosts): AnyTool[] {
  const get = brandTool({
    name: 'brands.menu.get',
    title: "Read a Brand's menu",
    description:
      "At Account scope with a brandId (and optionally a Client plan), the menu as set. From a Sub-account session, the caller's own menu there (a brandId may name only its own Brand): the Brand's items then its Client plan's, in order, without hidden items, modules switched off or modules the caller has no right in, each link's url as it opens.",
    input: z.object({ brandId: Id.optional(), clientPlanId: Id.optional() }),
    output: Menu,
    scope: 'either',
    principals: PRINCIPALS,
    tables: [],
    actionClass: 'read',
    permission: { module: 'brands', action: 'view' },
    callerOwn: true,
    examples: [{ brandId: EXAMPLE_ID }, {}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const subAccountId = context.tenant.subAccountId;
      if ((subAccountId === null || input.brandId !== undefined) && context.mayDo && !(await context.mayDo('brands', 'view'))) throw forbidden('Your Role does not allow you to see Brands.');
      if (subAccountId === null) {
        if (input.brandId === undefined) throw invalid('brandId', 'Name the Brand whose menu to read, or read your own menu from a Sub-account.');
        const brand = await loadBrand(db, hosts, input.brandId);
        const menu = await loadMenu(db, input.brandId, input.clientPlanId ?? null);
        return { brandId: brand.id, clientPlanId: input.clientPlanId ?? null, items: menu.items, allowIds: menu.allowIds, layout: brand.layout };
      }
      const sub = await one<{ brand_id: string }>(db, 'SELECT brand_id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = $1', [subAccountId]);
      if (!sub) throw notFound();
      const brand = await lookHere(db, hosts, sub.brand_id);
      const own = await loadMenu(db, brand.id, null);
      const { clientPlanId, off } = await planAndSwitches(context);
      const planItems = clientPlanId === null ? [] : (await loadMenu(db, brand.id, clientPlanId)).items;
      const place = { subAccountId, accountId: context.tenant.accountId };
      const userId = actingUserOf(context);
      const items: MenuItem[] = [];
      const words = brand.words[brand.defaultLocale] ?? {};
      const listed = [...own.items, ...planItems].filter((shown) => !shown.hidden && !off.has(shown.key));
      const asked = [...new Set(listed.filter((shown) => isModule(shown.key) && shown.key !== 'dashboard').map((shown) => shown.key))];
      const answers = await mayDoAll(context, place, asked.map((module) => ({ module, action: 'view' as const })));
      const sees = new Set(asked.filter((_, at) => answers[at] === true));
      for (const shown of listed) {
        if (isModule(shown.key) && shown.key !== 'dashboard' && !sees.has(shown.key)) continue;
        const word = words[`module.${shown.key}`];
        const item = word !== undefined && MODULES.find((m) => m.key === shown.key)?.label === shown.label ? { ...shown, label: word } : shown;
        items.push(item.link ? { ...item, link: { ...item.link, url: opened(item.link.url, item.link.passIds, own.allowIds, userId, subAccountId) } } : item);
      }
      return { brandId: sub.brand_id, clientPlanId, items, allowIds: own.allowIds, layout: brand.layout };
    },
  });

  const update = brandTool({
    name: 'brands.menu.update',
    forAgencies: true,
    title: "Change a Brand's menu",
    description:
      "Replaces the menu's items, in order: module pages by key, renamed, hidden or moved, and custom links (https only). A Client plan's menu adds its items after the Brand's. allowIds is the Admin's switch that lets links pass the User's and Sub-account's ids; it is off by default. Hiding an item changes no rights.",
    input: z.object({ brandId: Id, clientPlanId: Id.optional(), items: z.array(MenuItem), allowIds: z.boolean().optional() }),
    output: Menu,
    tables: ['brand_menus'],
    actionClass: 'reversible',
    permission: { module: 'brands', action: 'manage-settings' },
    examples: [{ brandId: EXAMPLE_ID, items: [{ key: 'contacts', label: 'Clients', hidden: false }] }],
    handler: async (input, context) => {
      requireAccountScope(context);
      const db = dbOf(context);
      const brand = await loadBrand(db, hosts, input.brandId);
      const seen = new Set<string>();
      input.items.forEach((item, n) => {
        if (seen.has(item.key)) throw invalid(`items.${n}.key`, `The menu already has an item "${item.key}".`);
        seen.add(item.key);
        if (item.link) {
          let ok: boolean;
          try {
            ok = new URL(item.link.url).protocol === 'https:';
          } catch {
            ok = false;
          }
          if (!ok) throw invalid(`items.${n}.link.url`, 'Custom links must use https, such as https://learn.example.com.');
        } else if (!isModule(item.key)) {
          throw invalid(`items.${n}.key`, `"${item.key}" is not a module; a custom item needs a link.`);
        }
      });
      const clientPlanId = input.clientPlanId ?? null;
      const before = await loadMenu(db, input.brandId, clientPlanId, true);
      const next: MenuState = { brandId: input.brandId, clientPlanId, items: input.items, allowIds: input.allowIds ?? before.allowIds };
      const was: MenuState = { brandId: before.brandId, clientPlanId: before.clientPlanId, items: before.items, allowIds: before.allowIds };
      if (JSON.stringify(was) === JSON.stringify(next)) return kept(context, { brandId: input.brandId, clientPlanId, items: was.items, allowIds: was.allowIds, layout: brand.layout });
      const id = before.id ?? menuId(context.tenant.accountId, input.brandId, clientPlanId);
      const version = await writeMenu(db, id, next);
      context.activity.change({
        recordKind: MENU_KIND,
        recordId: id,
        subAccountId: null,
        before: before.id === null ? null : json(was),
        after: json(next),
        versionBefore: before.id === null ? null : before.version,
        versionAfter: version,
      });
      return { brandId: input.brandId, clientPlanId, items: next.items, allowIds: next.allowIds, layout: brand.layout };
    },
  });

  return [get, update];
}
