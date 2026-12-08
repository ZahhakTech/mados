// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { capAttentionKey, defineTool, kept, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import type { Millionths } from '../money.ts';
import {
  type Deps,
  NOT_COPIED,
  PRINCIPALS,
  USD,
  dbOf,
  derivedId,
  forbidden,
  invalid,
  money,
  nextMidnight,
  ensurePlatformConnection,
  liveSubInReach,
  serviceFor,
  subInReach,
  subName,
  utcDay,
  utcMonth,
  wholeMinor,
} from './common.ts';
import { shownPrices } from '../follower.ts';
import { Alerts, AutoRecharge, Cap, Id, Money } from './shapes.ts';
import { type AutoRechargeRow, autoRechargeId, autoRechargeOut, autoUsedThisMonth, loadAutoRecharge, rebillingCurrency, subWallet } from './views.ts';

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const UNDO_TOOL = 'activity-log.undo';

export const CAP_KIND = 'wallet-cap';
export const ALERT_KIND = 'wallet-alert';
export const AUTO_RECHARGE_KIND = 'wallet-auto-recharge';

type Json = { [key: string]: unknown };
type MoneyIn = { amountMicros: number; currency: string };

export interface SettingUndoTarget {
  lockVersion(db: ClientBase, place: { subAccountId: string | null; accountId: string }, recordId: string): Promise<number | null>;
  restore(db: ClientBase, place: { subAccountId: string | null; accountId: string }, recordId: string, state: unknown, was?: unknown, context?: ToolContext): Promise<{ version: number }>;
  account?: { module: string; action: 'manage-settings' };
}

const ACCOUNT_SETTING = { module: 'billing', action: 'manage-settings' } as const;

const micros = (m: unknown): string | null => {
  if (m === null || m === undefined || typeof m !== 'object') return null;
  const v = (m as { amountMicros?: unknown }).amountMicros;
  return typeof v === 'number' ? String(v) : null;
};

function line(context: ToolContext, kind: string, id: string, before: Json | null, after: Json, versionBefore: number | null, versionAfter: number): void {
  context.activity.change({ recordKind: kind, recordId: id, before: before as never, after: after as never, versionBefore, versionAfter });
}

interface CapRow {
  id: string;
  sub_account_id: string;
  daily: string | null;
  monthly: string | null;
  currency: string;
  client_topups_per_day: string | null;
  client_currency: string | null;
  version: string;
}

const capId = (subAccountId: string): string => derivedId('wallet-cap', subAccountId);

async function loadCap(db: Pick<ClientBase, 'query'>, accountId: string, subAccountId: string, lock = false): Promise<CapRow | null> {
  const r = await db.query<CapRow>(
    `select id, sub_account_id, daily::text, monthly::text, currency, client_topups_per_day::text, client_currency, version::text
       from wallet.cap where sub_account_id = $1 and account_id = $2 ${lock ? 'for update' : ''}`,
    [subAccountId, accountId],
  );
  return r.rows[0] ?? null;
}

function capState(subAccountId: string, row: CapRow | null): Json {
  return {
    subAccountId,
    daily: row?.daily == null ? null : money(row.daily, row.currency),
    monthly: row?.monthly == null ? null : money(row.monthly, row.currency),
    clientTopUpsPerDay: row?.client_topups_per_day == null ? null : money(row.client_topups_per_day, row.client_currency ?? USD),
  };
}

async function writeCap(db: ClientBase, accountId: string, subAccountId: string, s: { daily: string | null; monthly: string | null; perDay: string | null; perDayCurrency: string | null }): Promise<number> {
  const r = await db.query<{ version: string }>(
    `insert into wallet.cap (sub_account_id, account_id, id, daily, monthly, client_topups_per_day, client_currency)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (sub_account_id, account_id) do update
       set daily = excluded.daily, monthly = excluded.monthly, client_topups_per_day = excluded.client_topups_per_day,
           client_currency = excluded.client_currency, version = wallet.cap.version + 1
     returning version::text`,
    [subAccountId, accountId, capId(subAccountId), s.daily, s.monthly, s.perDay, s.perDayCurrency],
  );
  return Number(r.rows[0]?.version ?? 1);
}

async function spentSince(deps: Deps, accountId: string, subAccountId: string, since: Date): Promise<Millionths> {
  const r = await deps.migrator.query<{ t: string }>(
    `select coalesce(sum(case when l.kind in ('reserve', 'charge') then l.amount else -l.amount end), 0)::text as t
       from wallet.line l
      where l.sub_account_id = $1 and l.account_id = $3 and l.ledger = 'USD' and l.applied_at >= $2
        and (l.kind in ('reserve', 'charge')
          or (l.kind in ('release', 'expire', 'credit') and coalesce(
                (select v.created_at from wallet.usage_event u join wallet.reservation v on v.id = u.reservation_id
                  where u.sub_account_id = l.sub_account_id and u.op_id = l.op_id limit 1),
                (select v.created_at from wallet.reservation v
                  where v.id = case when l.kind = 'expire' then split_part(l.op_id, ':', 2)::uuid end),
                (select min(c.applied_at) from wallet.line c
                  where l.kind = 'credit' and c.sub_account_id = l.sub_account_id and c.account_id = l.account_id and c.op_id = l.op_id and c.kind = 'charge'),
                l.applied_at) >= $2))`,
    [subAccountId, since, accountId],
  );
  const t = BigInt(r.rows[0]?.t ?? '0');
  return t < 0n ? 0n : t;
}

export async function capPassed(deps: Deps, accountId: string, subAccountId: string, adding: Millionths = 0n): Promise<'daily_cap' | 'monthly_cap' | null> {
  const row = await loadCap(deps.migrator, accountId, subAccountId);
  if (row === null || (row.daily === null && row.monthly === null)) return null;
  const at = deps.now();
  if (row.daily !== null && (await spentSince(deps, accountId, subAccountId, new Date(`${utcDay(at)}T00:00:00Z`))) + adding > BigInt(row.daily)) return 'daily_cap';
  if (row.monthly !== null && (await spentSince(deps, accountId, subAccountId, new Date(`${utcMonth(at)}-01T00:00:00Z`))) + adding > BigInt(row.monthly)) return 'monthly_cap';
  return null;
}

async function capOut(deps: Deps, accountId: string, subAccountId: string, row: CapRow | null, ours = true) {
  const at = deps.now();
  const day = new Date(`${utcDay(at)}T00:00:00Z`);
  const month = new Date(`${utcMonth(at)}-01T00:00:00Z`);
  return {
    subAccountId,
    daily: row?.daily == null || !ours ? null : money(row.daily, row.currency),
    monthly: row?.monthly == null || !ours ? null : money(row.monthly, row.currency),
    spentToday: ours ? money(await spentSince(deps, accountId, subAccountId, day), USD) : null,
    spentThisMonth: ours ? money(await spentSince(deps, accountId, subAccountId, month), USD) : null,
    resetsAt: nextMidnight(at).toISOString(),
    clientTopUpsPerDay: row?.client_topups_per_day == null ? null : money(row.client_topups_per_day, row.client_currency ?? USD),
  };
}

export const capUndoTarget: SettingUndoTarget = {
  account: ACCOUNT_SETTING,
  async lockVersion(db, _place, recordId) {
    const r = await db.query<{ version: string }>('select version::text from wallet.cap where id = $1 for update', [recordId]);
    return r.rows[0] ? Number(r.rows[0].version) : 0;
  },
  async restore(db, place, recordId, state, _was, context) {
    const s = (state ?? {}) as Json;
    const r = await db.query<{ sub_account_id: string }>('select sub_account_id from wallet.cap where id = $1', [recordId]);
    const sub = typeof s['subAccountId'] === 'string' ? s['subAccountId'] : r.rows[0]?.sub_account_id;
    if (!sub) return { version: 0 };
    const perDay = s['clientTopUpsPerDay'] as MoneyIn | null | undefined;
    context?.activity.event({ type: 'wallet.caps.changed', schemaVersion: 1, subAccountId: sub, data: { subAccountId: sub, attentionResolved: capAttentionKey(sub) } });
    return { version: await writeCap(db, place.accountId, sub, { daily: micros(s['daily']), monthly: micros(s['monthly']), perDay: micros(perDay), perDayCurrency: perDay?.currency ?? null }) };
  },
};

interface AlertRow {
  id: string;
  sub_account_id: string | null;
  level: string | null;
  currency: string;
  version: string;
}

const alertId = (accountId: string, subAccountId: string | null): string => derivedId('wallet-alert', accountId, subAccountId ?? 'account');

async function loadAlert(db: ClientBase, accountId: string, subAccountId: string | null): Promise<AlertRow | null> {
  const r = await db.query<AlertRow>(
    `select id, sub_account_id, level::text, currency, version::text from wallet.alert_setting where account_id = $1 and id = $2 for update`,
    [accountId, alertId(accountId, subAccountId)],
  );
  return r.rows[0] ?? null;
}

async function writeAlert(db: ClientBase, accountId: string, subAccountId: string | null, level: string | null, currency: string): Promise<number> {
  const r = await db.query<{ version: string }>(
    `insert into wallet.alert_setting (account_id, id, sub_account_id, level, currency) values ($1, $2, $3, $4, $5)
     on conflict (account_id, id) do update set level = excluded.level, currency = excluded.currency, version = wallet.alert_setting.version + 1
     returning version::text`,
    [accountId, alertId(accountId, subAccountId), subAccountId, level, currency],
  );
  return Number(r.rows[0]?.version ?? 1);
}

export const alertUndoTarget: SettingUndoTarget = {
  account: ACCOUNT_SETTING,
  async lockVersion(db, place, recordId) {
    const r = await db.query<{ version: string }>('select version::text from wallet.alert_setting where account_id = $1 and id = $2 for update', [place.accountId, recordId]);
    return r.rows[0] ? Number(r.rows[0].version) : 0;
  },
  async restore(db, place, recordId, state) {
    if (state === null) {
      const r = await db.query<{ sub_account_id: string | null; currency: string }>('select sub_account_id, currency from wallet.alert_setting where account_id = $1 and id = $2', [place.accountId, recordId]);
      const row = r.rows[0];
      if (!row) return { version: 0 };
      return { version: await writeAlert(db, place.accountId, row.sub_account_id, null, row.currency) };
    }
    const s = state as Json;
    const sub = typeof s['subAccountId'] === 'string' ? s['subAccountId'] : null;
    const level = s['level'] as MoneyIn | null | undefined;
    return { version: await writeAlert(db, place.accountId, sub, micros(level), level?.currency ?? USD) };
  },
};

function autoState(subAccountId: string | null, row: AutoRechargeRow | null): Json | null {
  if (!row) return null;
  return {
    subAccountId,
    on: row.is_on,
    threshold: money(row.threshold, row.currency),
    amount: money(row.amount, row.currency),
    monthlyLimit: money(row.monthly_limit, row.currency),
  };
}

async function writeAuto(db: ClientBase, accountId: string, subAccountId: string | null, s: { on: boolean; threshold: string; amount: string; monthlyLimit: string; currency: string }): Promise<number> {
  try {
    const r = await db.query<{ v: string }>('select wallet.auto_recharge_set($1, $2, $3, $4, $5, $6, $7)::text as v', [
      autoRechargeId(accountId, subAccountId),
      subAccountId,
      s.on,
      s.threshold,
      s.amount,
      s.monthlyLimit,
      s.currency,
    ]);
    return Number(r.rows[0]?.v ?? 1);
  } catch (error) {
    if ((error as { code?: unknown }).code === '42501') {
      throw forbidden(
        subAccountId === null
          ? "Automatic top-up of the Account Wallet is changed by its Owners and Admins (or a Role that manages billing settings) who reach every Sub-account."
          : "This Sub-account Wallet's automatic top-up is changed by staff whose Role manages billing settings.",
      );
    }
    throw error;
  }
}

export const autoRechargeUndoTarget: SettingUndoTarget = {
  account: ACCOUNT_SETTING,
  async lockVersion(db, _place, recordId) {
    const r = await db.query<{ v: string }>('select wallet.auto_recharge_lock($1)::text as v', [recordId]);
    return Number(r.rows[0]?.v ?? 0);
  },
  async restore(db, place, recordId, state) {
    const s = (state ?? null) as Json | null;
    if (s === null) {
      const r = await db.query<{ sub_account_id: string | null; threshold: string; amount: string; monthly_limit: string; currency: string }>(
        'select sub_account_id, threshold::text, amount::text, monthly_limit::text, currency from wallet.auto_recharge where account_id = $1 and id = $2',
        [place.accountId, recordId],
      );
      const row = r.rows[0];
      if (!row) return { version: 0 };
      return { version: await writeAuto(db, place.accountId, row.sub_account_id, { on: false, threshold: row.threshold, amount: row.amount, monthlyLimit: row.monthly_limit, currency: row.currency }) };
    }
    const sub = typeof s['subAccountId'] === 'string' ? s['subAccountId'] : null;
    const t = s['threshold'] as MoneyIn;
    return {
      version: await writeAuto(db, place.accountId, sub, {
        on: s['on'] === true,
        threshold: micros(t) ?? '1',
        amount: micros(s['amount']) ?? '1',
        monthlyLimit: micros(s['monthlyLimit']) ?? '1',
        currency: t.currency,
      }),
    };
  },
};

async function settingWallet(deps: Deps, context: ToolContext, subAccountId: string | undefined): Promise<{ subAccountId: string | null; currency: string }> {
  const scope = context.tenant.subAccountId;
  const sub = subAccountId ?? scope;
  if (sub === null) return { subAccountId: null, currency: USD };
  await liveSubInReach(context, sub);
  await serviceFor(deps).ensureRebilledWallet(context.tenant.accountId, sub);
  const w = await subWallet(deps.migrator, context.tenant.accountId, sub);
  if (!w) {
    const name = await subName(deps.migrator, sub);
    throw invalid('subAccountId', `${name} has no Sub-account Wallet: the Account does not rebill ${name}.`);
  }
  return { subAccountId: sub, currency: w.currency };
}

export function settingsTools(deps: Deps): AnyTool[] {
  const capsGet = defineTool({
    name: 'wallet.caps.get',
    title: 'Read spending caps',
    description: "Reads a Sub-account's daily and monthly spending caps at our prices, what it reserved and spent against them today and this month, when the daily cap resets, and the most its client may top up per day. The caps and spend are at our prices, so they read null for the staff of a Sub-account the Account rebills.",
    input: z.object({ subAccountId: Id }),
    output: Cap,
    scope: 'either',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ subAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await subInReach(context, input.subAccountId);
      const ours = context.tenant.subAccountId === null || (await shownPrices(serviceFor(deps), context.tenant.accountId, input.subAccountId, [])) === null;
      return capOut(deps, context.tenant.accountId, input.subAccountId, await loadCap(dbOf(context), context.tenant.accountId, input.subAccountId), ours);
    },
  });

  const capsUpdate = defineTool({
    name: 'wallet.caps.update',
    title: 'Set spending caps',
    description: "Sets a Sub-account's daily and monthly spending caps at our prices, and the most its client may top up per day. Only the Account caps a Sub-account; null removes a cap. Paid actions past a cap are refused before they reserve.",
    input: z.object({ subAccountId: Id, daily: Money.nullable().optional(), monthly: Money.nullable().optional(), clientTopUpsPerDay: Money.nullable().optional() }),
    output: Cap,
    scope: 'account',
    fromSubAccount: "Only the Account caps a Sub-account's spending; a Sub-account's own staff cannot change its caps.",
    tables: ['wallet.cap'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: { kind: 'keys-permissions-payments' },
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ subAccountId: EXAMPLE_ID, daily: { amountMicros: 10_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      await ensurePlatformConnection(deps, context);
      await liveSubInReach(context, input.subAccountId);
      const names: Record<string, string> = { daily: 'The daily cap', monthly: 'The monthly cap', clientTopUpsPerDay: 'The daily limit for client top-ups' };
      for (const key of ['daily', 'monthly', 'clientTopUpsPerDay'] as const) {
        const m = input[key];
        if (m === undefined || m === null) continue;
        if (m.amountMicros < 0) throw invalid(key, `${names[key]} cannot be negative (the cap given is ${m.amountMicros} millionths).`);
        if (key !== 'clientTopUpsPerDay' && m.currency !== USD) throw invalid(key, `${names[key]} is at our prices, in USD.`);
      }
      if (input.clientTopUpsPerDay) {
        const currency = (await rebillingCurrency(deps.migrator, context.tenant.accountId)) ?? USD;
        if (input.clientTopUpsPerDay.currency !== currency) throw invalid('clientTopUpsPerDay', `The daily limit for client top-ups is in the Account's rebilling currency, ${currency}.`);
        if (!wholeMinor(input.clientTopUpsPerDay.amountMicros, currency)) throw invalid('clientTopUpsPerDay', 'The daily limit for client top-ups is a whole number of minor units.');
      }
      const db = dbOf(context);
      const before = await loadCap(db, context.tenant.accountId, input.subAccountId, true);
      const pick = (key: 'daily' | 'monthly' | 'clientTopUpsPerDay', old: string | null | undefined): string | null => {
        const m = input[key];
        return m === undefined ? old ?? null : m === null ? null : String(m.amountMicros);
      };
      const next = {
        daily: pick('daily', before?.daily),
        monthly: pick('monthly', before?.monthly),
        perDay: pick('clientTopUpsPerDay', before?.client_topups_per_day),
        perDayCurrency: input.clientTopUpsPerDay === undefined ? before?.client_currency ?? null : input.clientTopUpsPerDay?.currency ?? null,
      };
      if (before && next.daily === before.daily && next.monthly === before.monthly && next.perDay === before.client_topups_per_day) {
        return kept(context, capOut(deps, context.tenant.accountId, input.subAccountId, before));
      }
      if (!before && next.daily === null && next.monthly === null && next.perDay === null) return kept(context, capOut(deps, context.tenant.accountId, input.subAccountId, before));
      const version = await writeCap(db, context.tenant.accountId, input.subAccountId, next);
      const after = await loadCap(db, context.tenant.accountId, input.subAccountId);
      line(context, CAP_KIND, capId(input.subAccountId), before ? capState(input.subAccountId, before) : null, capState(input.subAccountId, after), before ? Number(before.version) : null, version);
      context.activity.event({ type: 'wallet.caps.changed', schemaVersion: 1, subAccountId: input.subAccountId, data: { subAccountId: input.subAccountId, attentionResolved: capAttentionKey(input.subAccountId) } });
      return capOut(deps, context.tenant.accountId, input.subAccountId, after);
    },
  });

  const alertsUpdate = defineTool({
    name: 'wallet.alerts.update',
    title: 'Set the low-balance level',
    description: "Sets the balance below which the Wallet's admins get a Needs attention item with a top-up button: the Account Wallet's at Account scope, or with subAccountId that Sub-account Wallet's (its own Admins may set it). Null turns it off.",
    input: z.object({ subAccountId: Id.optional(), level: Money.nullable() }),
    output: Alerts,
    scope: 'either',
    tables: ['wallet.alert_setting'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ level: { amountMicros: 20_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      await ensurePlatformConnection(deps, context);
      if (input.level !== null && input.level.amountMicros < 0) throw invalid('level', `The alert level cannot be negative (the level given is ${input.level.amountMicros} millionths).`);
      const target = await settingWallet(deps, context, input.subAccountId);
      if (input.level !== null && input.level.currency !== target.currency) throw invalid('level', `The alert level is in this Wallet's currency, ${target.currency}.`);
      const db = dbOf(context);
      const { accountId } = context.tenant;
      const before = await loadAlert(db, accountId, target.subAccountId);
      const level = input.level === null ? null : String(input.level.amountMicros);
      const state = (l: string | null) => ({ subAccountId: target.subAccountId, level: l === null ? null : money(l, target.currency) });
      if ((before?.level ?? null) === level) return kept(context, state(level));
      const version = await writeAlert(db, accountId, target.subAccountId, level, target.currency);
      line(context, ALERT_KIND, alertId(accountId, target.subAccountId), before ? state(before.level) : null, state(level), before ? Number(before.version) : null, version);
      return state(level);
    },
  });

  const autoRecharge = defineTool({
    name: 'wallet.auto-recharge.update',
    title: 'Set automatic top-up',
    description:
      "Sets automatic top-up: when the Wallet drops below the threshold, the amount is charged to its saved card, never past the monthly limit. The Account Wallet's at Account scope, charged to the Account's card on file; with subAccountId, that Sub-account Wallet's, charged to its client's billing card (wallet.billing-card.set) at the Payment account its Brand sells through. It never raises its own amount or limit.",
    input: z.object({ subAccountId: Id.optional(), on: z.boolean(), threshold: Money, amount: Money, monthlyLimit: Money }),
    output: AutoRecharge,
    scope: 'either',
    tables: ['wallet.auto_recharge'],
    actionClass: 'reversible',
    undo: { tool: UNDO_TOOL },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: { kind: 'keys-permissions-payments' },
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ on: true, threshold: { amountMicros: 10_000_000, currency: 'USD' }, amount: { amountMicros: 50_000_000, currency: 'USD' }, monthlyLimit: { amountMicros: 200_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      await ensurePlatformConnection(deps, context);
      const target = await settingWallet(deps, context, input.subAccountId);
      for (const key of ['amount', 'threshold', 'monthlyLimit'] as const) {
        const m = input[key];
        if (m.currency !== target.currency) throw invalid(key, `Automatic top-up is in this Wallet's currency, ${target.currency}.`);
        if (m.amountMicros <= 0 || !wholeMinor(m.amountMicros, m.currency)) throw invalid(key, `The ${key === 'monthlyLimit' ? 'monthly limit' : key} must be a positive whole number of cents.`);
      }
      const db = dbOf(context);
      const { accountId } = context.tenant;
      const before = await loadAutoRecharge(db, accountId, target.subAccountId, true);
      const next = { on: input.on, threshold: String(input.threshold.amountMicros), amount: String(input.amount.amountMicros), monthlyLimit: String(input.monthlyLimit.amountMicros), currency: target.currency };
      if (before && before.is_on === next.on && before.threshold === next.threshold && before.amount === next.amount && before.monthly_limit === next.monthlyLimit && before.stopped_reason === null) {
        return kept(context, autoRechargeOut(before, await autoUsedThisMonth(deps.migrator, accountId, target.subAccountId, deps.now())));
      }
      const version = await writeAuto(db, accountId, target.subAccountId, next);
      const after = await loadAutoRecharge(db, accountId, target.subAccountId);
      if (!after) throw new Error('wallet: automatic top-up was not saved');
      line(context, AUTO_RECHARGE_KIND, after.id, autoState(target.subAccountId, before), autoState(target.subAccountId, after) ?? {}, before ? Number(before.version) : null, version);
      return autoRechargeOut(after, await autoUsedThisMonth(deps.migrator, accountId, target.subAccountId, deps.now()));
    },
  });

  return [capsGet, capsUpdate, alertsUpdate, autoRecharge];
}

export const settingUndoTargets: Readonly<Record<string, SettingUndoTarget>> = {
  [CAP_KIND]: capUndoTarget,
  [ALERT_KIND]: alertUndoTarget,
  [AUTO_RECHARGE_KIND]: autoRechargeUndoTarget,
};
