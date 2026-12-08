// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, EXAMPLE_ID, dbOf, derivedId, invalid, json, kept, notFound, one, requireAccountPlanFeature, rows, type RecordUndoTarget } from '@mados/record-core';
import { ToolError, sameValue, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { loadPlan } from '../plan-store.ts';
import { Currency, Id, LocalDate, Money, OUR_PRICES, REBILL_ITEMS, RebillItem, RebillTarget, PageInput, accountTool, jsonParam, type RebillItem as Item, type RebillTarget as Target } from '../shapes.ts';
import { allClients, findClients, loadClient, requireAccountScope } from '../store.ts';

export const REBILLING_KIND = 'rebilling';

const DefaultTarget = z.union([z.object({ clientPlanId: Id }), z.object({ brandId: Id })]);

const MARGIN_USAGE = 'wallet.rebilling.usage';

type TargetKind = 'sub-account' | 'client-plan' | 'brand';

interface SettingState {
  targetKind: TargetKind;
  targetId: string;
  item: Item;
  rebill: boolean;
  markupBps: number | null;
  currency: string | null;
}

function targetOf(target: Target): { kind: TargetKind; id: string } {
  if ('subAccountId' in target) return { kind: 'sub-account', id: target.subAccountId };
  if ('clientPlanId' in target) return { kind: 'client-plan', id: target.clientPlanId };
  return { kind: 'brand', id: target.brandId };
}

function targetOut(kind: TargetKind, id: string): Target {
  return kind === 'sub-account' ? { subAccountId: id } : kind === 'client-plan' ? { clientPlanId: id } : { brandId: id };
}

async function requireTarget(db: ClientBase, kind: TargetKind, id: string): Promise<void> {
  if (kind === 'sub-account') await loadClient(db, id);
  else if (kind === 'client-plan') await loadPlan(db, id);
  else if (!(await one(db, 'SELECT 1 FROM brands WHERE account_id = tenancy.account_id() AND id = $1', [id]))) throw notFound();
}

async function loadSetting(db: ClientBase, kind: TargetKind, targetId: string, item: Item, lock = false): Promise<(Omit<SettingState, 'rebill'> & { rebill: boolean | null; id: string; version: number }) | null> {
  const row = await one<{ id: string; rebill: boolean | null; markup_bps: number | null; currency: string | null; version: string }>(
    db,
    `SELECT id, rebill, markup_bps, currency, version::text AS version FROM rebilling_settings
      WHERE account_id = tenancy.account_id() AND target_kind = $1 AND target_id = $2 AND item = $3 ${lock ? 'FOR UPDATE' : ''}`,
    [kind, targetId, item],
  );
  return row ? { id: row.id, targetKind: kind, targetId, item, rebill: row.rebill, markupBps: row.markup_bps, currency: row.currency, version: Number(row.version) } : null;
}

function held(row: Awaited<ReturnType<typeof loadSetting>>): SettingState | null {
  return row === null || row.rebill === null ? null : { targetKind: row.targetKind, targetId: row.targetId, item: row.item, rebill: row.rebill, markupBps: row.markupBps, currency: row.currency };
}

async function writeSetting(db: ClientBase, id: string, s: SettingState): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `INSERT INTO rebilling_settings (account_id, id, target_kind, target_id, item, rebill, markup_bps, currency) VALUES (tenancy.account_id(), $1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (account_id, id) DO UPDATE SET rebill = EXCLUDED.rebill, markup_bps = EXCLUDED.markup_bps, currency = EXCLUDED.currency, version = rebilling_settings.version + 1
     RETURNING version::text AS version`,
    [id, s.targetKind, s.targetId, s.item, s.rebill, s.markupBps, s.currency],
  );
  return Number(row?.version ?? 1);
}

async function clearSetting(db: ClientBase, id: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    'UPDATE rebilling_settings SET rebill = NULL, markup_bps = NULL, version = version + 1 WHERE account_id = tenancy.account_id() AND id = $1 RETURNING version::text AS version',
    [id],
  );
  return Number(row?.version ?? 0);
}

export const rebillingUndoTarget: RecordUndoTarget = {
  account: { module: 'rebilling', action: 'manage-settings' },
  includes: [ACCOUNT_PLAN_LIMIT],
  async afterUndo(context, _place, items) {
    const ids = items.filter((i) => (i.was as SettingState | null)?.rebill !== true).map((i) => i.recordId);
    if (ids.length && await one(dbOf(context), 'SELECT 1 FROM rebilling_settings WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[]) AND rebill', [ids])) {
      await requireAccountPlanFeature(context, 'rebilling', 'entryId');
    }
  },
  async lockVersion(db, _place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM rebilling_settings WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, _place, id, state) {
    if (state === null) return { version: await clearSetting(db, id) };
    return { version: await writeSetting(db, id, state as SettingState) };
  },
};

async function requireRebillable(context: ToolContext): Promise<void> {
  const found = await context.tools.call('payments.accounts.list', {});
  const accounts = found.ok ? (found.data as { accounts: { subAccountId: string | null; lossesCarriedBy: string | null; canTakePayments: boolean }[] }).accounts : [];
  const own = accounts.filter((a) => a.subAccountId === null && a.canTakePayments);
  if (!own.some((a) => a.lossesCarriedBy === 'provider')) {
    throw invalid(
      'rebill',
      own.length === 0
        ? 'Rebilling needs a Payment account of the Account that can take payments; none is set. Connect one in Payments first.'
        : "Rebilling needs a Payment account whose negative balances the provider carries; change the account's losses setting with the provider first.",
    );
  }
}

async function chooseRebillingCurrency(db: ClientBase, currency: string): Promise<void> {
  await db.query('INSERT INTO rebilling_currency (account_id, currency) VALUES (tenancy.account_id(), $1) ON CONFLICT (account_id) DO NOTHING', [currency]);
  const chosen = await one<{ currency: string }>(db, 'SELECT currency FROM rebilling_currency WHERE account_id = tenancy.account_id()', []);
  if (chosen && chosen.currency !== currency) throw invalid('currency', `This Account rebills in ${chosen.currency}, and its clients' Sub-account Wallets are kept in ${chosen.currency}: it cannot also rebill in ${currency}.`);
}

export async function setRebilling(
  context: ToolContext,
  db: ClientBase,
  change: { target: Target; item: Item; rebill: boolean; markupBps?: number | undefined; currency?: string | undefined },
): Promise<{ changed: boolean; state: SettingState }> {
  const { kind, id: targetId } = targetOf(change.target);
  if (change.rebill) {
    if (change.markupBps === undefined) throw invalid('markupBps', 'Give the markup in basis points: 20000 is twice our price.');
    if (change.markupBps < 10_000) throw invalid('markupBps', 'The markup must be at least our price: 10000 basis points or more.');
  }
  if (change.currency !== undefined && kind !== 'sub-account') throw invalid('currency', 'Only a Sub-account target is charged in a currency of its own.');
  const before = await loadSetting(db, kind, targetId, change.item, true);
  const next: SettingState = {
    targetKind: kind,
    targetId,
    item: change.item,
    rebill: change.rebill,
    markupBps: change.rebill ? (change.markupBps ?? null) : null,
    currency: change.currency ?? before?.currency ?? null,
  };
  const was = held(before);
  if (sameValue(was, next)) return { changed: false, state: next };
  if (change.rebill) {
    await requireAccountPlanFeature(context, 'rebilling', 'rebill');
    await requireRebillable(context);
  }
  const id = before?.id ?? derivedId('rebilling', context.tenant.accountId, kind, targetId, change.item);
  const version = await writeSetting(db, id, next);
  context.activity.change({
    recordKind: REBILLING_KIND,
    recordId: id,
    subAccountId: kind === 'sub-account' && (context.tenant.subAccountId === null || context.tenant.subAccountId === targetId) ? targetId : null,
    before: was ? json(was) : null,
    after: json(next),
    versionBefore: before?.version ?? null,
    versionAfter: version,
  });
  if (kind === 'sub-account') {
    const currency = next.currency ?? (await loadClient(db, targetId)).currency;
    if (next.rebill) await chooseRebillingCurrency(db, currency);
    const applied = await context.tools.call(
      'wallet.rebilling.apply',
      { currency, kinds: [{ kind: change.item, markupBps: next.rebill ? next.markupBps : null }] },
      { subAccountId: targetId, key: `${targetId}:${change.item}` },
    );
    if (!applied.ok) throw new ToolError(applied.error);
  }
  return { changed: true, state: next };
}

interface Terms {
  rebill: boolean;
  markup_bps: number | null;
  currency: string;
  source: 'sub-account' | 'client-plan' | 'brand';
}

const Line = z.object({ item: RebillItem, rebilled: z.boolean(), markupBps: z.number().int().nullable(), price: Money.nullable(), ourPrice: Money, from: z.enum(['sub-account', 'client-plan', 'brand', 'none']) });

export type OurPrice = (item: Item) => number;

const SHOWN_AS: Readonly<Record<Item, string>> = { texts: 'sms.out', calls: 'voice.out', email: 'email.out', ai: 'ai.image', numbers: 'number.local.month' };

export function ourPriceFrom(guide: (() => ((item: string, units: number) => number) | null) | undefined): OurPrice {
  return (item) => {
    const price = guide?.() ?? null;
    if (price === null) return OUR_PRICES[item];
    try {
      return price(SHOWN_AS[item], 1);
    } catch {
      return OUR_PRICES[item];
    }
  };
}

async function ourPriceFor(pricing: RebillPricing | undefined, accountId: string, fallback: OurPrice): Promise<OurPrice> {
  const got = pricing ? await pricing.ours(accountId, REBILL_ITEMS.map((item) => ({ item: SHOWN_AS[item], units: 1 }))).catch(() => null) : null;
  return (item) => got?.[REBILL_ITEMS.indexOf(item)] ?? fallback(item);
}

function lineOf(item: Item, setting: Terms | undefined, clientCurrency: string, ourPrice: OurPrice) {
  const rebilled = setting?.rebill ?? false;
  const markupBps = rebilled ? (setting?.markup_bps ?? null) : null;
  const currency = setting?.currency ?? (clientCurrency || 'USD');
  const ours = ourPrice(item);
  return {
    item,
    rebilled,
    markupBps,
    price: rebilled && markupBps !== null ? { amountMicros: Math.ceil((ours * markupBps) / 10_000), currency } : null,
    ourPrice: { amountMicros: ours, currency: 'USD' },
    from: setting?.source ?? ('none' as const),
  };
}

export interface RebillPricing {
  rebilled(accountId: string, asks: readonly { item: string; markupBps: number; currency: string }[]): Promise<(number | null)[]>;
  ours(accountId: string, asks: readonly { item: string; units: number }[]): Promise<(number | null)[]>;
}

async function walletPriced<L extends ReturnType<typeof lineOf>>(db: ClientBase, pricing: RebillPricing | undefined, accountId: string, lines: L[]): Promise<L[]> {
  const asked = lines.filter((l) => l.price !== null && l.markupBps !== null);
  if (asked.length === 0) return lines;
  const chosen = (await one<{ currency: string }>(db, 'SELECT currency FROM rebilling_currency WHERE account_id = tenancy.account_id()', []))?.currency ?? null;
  const currencyOf = (l: L): string => chosen ?? l.price?.currency ?? 'USD';
  const got = pricing ? await pricing.rebilled(accountId, asked.map((l) => ({ item: SHOWN_AS[l.item], markupBps: l.markupBps ?? 0, currency: currencyOf(l) }))).catch(() => null) : null;
  return lines.map((l) => {
    const i = asked.indexOf(l);
    if (i < 0 || l.price === null) return l;
    const currency = currencyOf(l);
    const amountMicros = got?.[i] ?? (currency === 'USD' ? l.price.amountMicros : null);
    return { ...l, price: amountMicros === null ? null : { amountMicros, currency } };
  });
}

export async function priceList(db: ClientBase, accountId: string, subAccountId: string, guide: OurPrice = ourPriceFrom(undefined), pricing?: RebillPricing) {
  const client = await loadClient(db, subAccountId);
  const ourPrice = await ourPriceFor(pricing, accountId, guide);
  const terms = await rows<Terms & { item: Item }>(
    db,
    'SELECT item, rebill, markup_bps, currency, source FROM public.rebilling_terms(tenancy.account_id(), $1)',
    [client.id],
  );
  const won = new Map(terms.map((t) => [t.item, t]));
  const lines = await walletPriced(db, pricing, accountId, REBILL_ITEMS.map((item) => lineOf(item, won.get(item), client.currency, ourPrice)));
  const currency = (await one<{ currency: string | null }>(
    db,
    "SELECT currency FROM rebilling_settings WHERE account_id = tenancy.account_id() AND target_kind = 'sub-account' AND target_id = $1 AND currency IS NOT NULL LIMIT 1",
    [subAccountId],
  ))?.currency ?? null;
  return { subAccountId, currency, lines };
}

export function rebillingTools(ourPrice: OurPrice = ourPriceFrom(undefined), pricing?: RebillPricing): AnyTool[] {
  const set = accountTool({
    name: 'rebilling.set',
    forAgencies: true,
    title: 'Set rebilling for a Sub-account, Client plan or Brand',
    description:
      "Whether a kind of usage (texts, calls, email, AI, numbers) is passed on to clients, and at what markup over our price, in basis points (20000 is twice our price, never below 10000). Set for a Sub-account, a Client plan or a Brand; the most specific wins. A Sub-account target may name the currency its Wallet is charged in. Rebilling needs the Account's Payment account to let the provider carry its negative balances, and a Plan with rebilling (not Free: turning it on there is refused, naming the Plan that has it; turning it off never is).",
    input: z.object({ target: RebillTarget, item: RebillItem, rebill: z.boolean(), markupBps: z.number().int().optional(), currency: Currency.optional() }),
    output: z.object({ target: RebillTarget, item: RebillItem, rebill: z.boolean(), markupBps: z.number().int().nullable(), currency: Currency.nullable() }),
    tables: ['rebilling_settings'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'rebilling', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ target: { subAccountId: EXAMPLE_ID }, item: 'texts', rebill: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const { kind, id } = targetOf(input.target);
      await requireTarget(db, kind, id);
      const { changed, state } = await setRebilling(context, db, input);
      const out = { target: targetOut(state.targetKind, state.targetId), item: state.item, rebill: state.rebill, markupBps: state.markupBps, currency: state.currency };
      return changed ? out : kept(context, out);
    },
  });

  const get = accountTool({
    name: 'rebilling.get',
    forAgencies: true,
    title: "Read a Sub-account's price list",
    description: "One Sub-account's price list as the Account sees it: per kind of usage, whether it is rebilled, at what markup and price, our price, and which setting won.",
    input: z.object({ subAccountId: Id }),
    output: z.object({
      subAccountId: Id,
      currency: Currency.nullable(),
      lines: z.array(Line),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'rebilling', action: 'view' },
    examples: [{ subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => priceList(dbOf(context), context.tenant.accountId, input.subAccountId, ourPrice, pricing),
  });

  const clear = accountTool({
    name: 'rebilling.clear',
    forAgencies: true,
    title: "Clear a Sub-account's own rebilling setting",
    description:
      "Removes a Sub-account's own setting for a kind of usage, so it follows its Client plan's setting again, then its Brand's, from its next usage on. Answers that kind's line as it now stands, with the setting it follows. The currency its Sub-account Wallet is charged in stays. To set its own again, use rebilling.set.",
    input: z.object({ subAccountId: Id, item: RebillItem }),
    output: z.object({ subAccountId: Id, line: Line }),
    tables: ['rebilling_settings'],
    actionClass: 'reversible',
    sensitive: { kind: 'keys-permissions-payments' },
    permission: { module: 'rebilling', action: 'manage-settings' },
    examples: [{ subAccountId: EXAMPLE_ID, item: 'texts' }],
    handler: async (input, context) => {
      requireAccountScope(context, "Which setting a client's rebilling follows is the Account's to choose");
      const db = dbOf(context);
      await loadClient(db, input.subAccountId);
      const before = await loadSetting(db, 'sub-account', input.subAccountId, input.item, true);
      const was = held(before);
      const answer = async () => {
        const line = (await priceList(db, context.tenant.accountId, input.subAccountId, ourPrice, pricing)).lines.find((l) => l.item === input.item);
        if (!line) throw notFound();
        return { subAccountId: input.subAccountId, line };
      };
      if (before === null || was === null) return kept(context, await answer());
      const version = await clearSetting(db, before.id);
      context.activity.change({ recordKind: REBILLING_KIND, recordId: before.id, subAccountId: input.subAccountId, before: json(was), after: null, versionBefore: before.version, versionAfter: version });
      return answer();
    },
  });

  const list = accountTool({
    name: 'rebilling.list',
    forAgencies: true,
    title: "List every Sub-account's rebilling for a kind of usage",
    description:
      "Use this to read one kind of usage across the Sub-accounts you can reach, in name order: for each, whether it is rebilled, at what markup and price, our price, and which setting it follows (its own, its Client plan's, its Brand's or none), as rebilling.get answers that kind for it. Searchable by name (q).",
    input: PageInput.extend({ item: RebillItem, q: z.string().optional() }),
    output: z.object({ rows: z.array(Line.extend({ subAccountId: Id, name: z.string(), brandId: Id, clientPlanId: Id.nullable() })), cursor: z.string().nullable(), count: z.number().int() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'rebilling', action: 'view' },
    examples: [{ item: 'texts' }],
    handler: async (input, context) => {
      requireAccountScope(context, "Every client's rebilling is the Account's to list");
      const db = dbOf(context);
      const only = context.visibility.subAccounts;
      const q = input.q?.trim().toLowerCase();
      const matching = (await allClients(db, 'name')).filter(
        (c) => c.deletedAt === null && (only === undefined || only.includes(c.id)) && (q === undefined || q === '' || c.name.toLowerCase().includes(q)),
      );
      const offset = Math.max(0, Number.parseInt(input.cursor ?? '0', 10) || 0);
      const limit = input.limit ?? 25;
      const page = matching.slice(offset, offset + limit);
      const won = new Map(
        (
          await rows<Terms & { id: string }>(
            db,
            `SELECT s.id, t.rebill, t.markup_bps, t.currency, t.source
               FROM unnest($1::uuid[]) AS s (id) CROSS JOIN LATERAL public.rebilling_terms(tenancy.account_id(), s.id) t
              WHERE t.item = $2`,
            [page.map((c) => c.id), input.item],
          )
        ).map((t) => [t.id, t]),
      );
      const ours = await ourPriceFor(pricing, context.tenant.accountId, ourPrice);
      return {
        rows: await walletPriced(
          db,
          pricing,
          context.tenant.accountId,
          page.map((c) => ({ subAccountId: c.id, name: c.name, brandId: c.brandId, clientPlanId: c.clientPlanId, ...lineOf(input.item, won.get(c.id), c.currency, ours) })),
        ),
        cursor: offset + limit < matching.length ? String(offset + limit) : null,
        count: matching.length,
      };
    },
  });

  const defaults = accountTool({
    name: 'rebilling.defaults.get',
    forAgencies: true,
    title: "Read a Brand's or Client plan's rebilling default",
    description:
      "What a Brand or a Client plan itself holds for each kind of usage, which its Sub-accounts follow unless something more specific is set: rebill is null when it holds no setting for the kind, false when it is set not to rebill (a Client plan's then wins over its Brand's), and true with its markup in basis points. What wins for one Sub-account is rebilling.get.",
    input: z.object({ target: jsonParam(DefaultTarget) }),
    output: z.object({ target: DefaultTarget, lines: z.array(z.object({ item: RebillItem, rebill: z.boolean().nullable(), markupBps: z.number().int().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'rebilling', action: 'view' },
    examples: [{ target: { brandId: EXAMPLE_ID } }],
    handler: async (input, context) => {
      requireAccountScope(context, "A Brand's and a Client plan's rebilling defaults are the Account's");
      const db = dbOf(context);
      const { kind, id } = targetOf(input.target);
      await requireTarget(db, kind, id);
      const held = new Map(
        (
          await rows<{ item: Item; rebill: boolean | null; markup_bps: number | null }>(
            db,
            'SELECT item, rebill, markup_bps FROM rebilling_settings WHERE account_id = tenancy.account_id() AND target_kind = $1 AND target_id = $2',
            [kind, id],
          )
        ).map((r) => [r.item, r]),
      );
      return {
        target: input.target,
        lines: REBILL_ITEMS.map((item) => {
          const s = held.get(item);
          return { item, rebill: s?.rebill ?? null, markupBps: s?.rebill ? s.markup_bps : null };
        }),
      };
    },
  });

  const report = accountTool({
    name: 'rebilling.report',
    forAgencies: true,
    title: "Report each Sub-account's rebilling margin",
    description:
      "Per Sub-account in reach, period and kind of usage: units, what it cost the Account at our prices, what the client was charged at the Account's prices, and the margin. Figures come from the Wallet's usage events and ledger, never from the Activity log.",
    input: z.object({ from: LocalDate, to: LocalDate, subAccountId: Id.optional(), kind: RebillItem.optional(), by: z.enum(['day', 'month']).optional() }),
    output: z.object({
      rows: z.array(
        z.object({ subAccountId: Id, name: z.string(), period: z.string(), kind: RebillItem, units: z.number().int(), cost: Money, charged: Money.nullable(), margin: Money.nullable() }),
      ),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'rebilling', action: 'view' },
    includes: [MARGIN_USAGE],
    examples: [{ from: '2026-11-01', to: '2026-11-05' }],
    handler: async (input, context) => {
      requireAccountScope(context, "The rebilling margin is the Account's; Sub-accounts see only the Account's prices in their usage");
      if (input.to < input.from) throw invalid('to', `The range ${input.from} to ${input.to} ends before it starts.`);
      const db = dbOf(context);
      if (input.subAccountId !== undefined) await loadClient(db, input.subAccountId);
      const summed = await context.tools.call(MARGIN_USAGE, {
        from: input.from,
        to: input.to,
        ...(input.subAccountId === undefined ? {} : { subAccountId: input.subAccountId }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.by === undefined ? {} : { by: input.by }),
      });
      if (!summed.ok) {
        if (summed.error.code === 'unknown_tool') return { rows: [] };
        throw new ToolError(summed.error);
      }
      const usage = (summed.data as { rows: { subAccountId: string; period: string; kind: Item; units: number; cost: { amountMicros: number; currency: string }; charged: { amountMicros: number; currency: string } | null }[] }).rows;
      const clients = await findClients(db, [...new Set(usage.map((u) => u.subAccountId))]);
      const rows = [];
      for (const u of usage) {
        const client = clients.get(u.subAccountId);
        if (!client) continue;
        const margin = u.charged === null || u.charged.currency !== u.cost.currency ? null : { amountMicros: u.charged.amountMicros - u.cost.amountMicros, currency: u.cost.currency };
        rows.push({ subAccountId: u.subAccountId, name: client.name, period: u.period, kind: u.kind, units: u.units, cost: u.cost, charged: u.charged, margin });
      }
      return { rows };
    },
  });

  return [set, clear, get, list, defaults, report];
}
