// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, rows } from '@mados/record-core';
import { format, money, roundMinor, type Money } from '@mados/shared/money';
import type { Pool } from 'pg';
import { currentPeriod, intervalFrom, periodComing, periodHolding, periodPriceOf, planOf, planOut, planPriceOf, readRow, taxOn, type Deps, type Period, type Row } from './core.ts';
import type { PlanConfig } from './plans.ts';
import type { LineOut } from './shapes.ts';

const NOT_ACTIVITY = new Set([
  'clients.create', 'clients.pause', 'clients.resume', 'clients.delete', 'clients.restore', 'clients.bulk',
  'handovers.offer', 'handovers.request', 'handovers.accept', 'handovers.withdraw',
  'phone.months.charge',
]);
const NOT_ACTIVITY_PREFIX = ['billing.', 'snapshots.', 'operator-access.', 'operations.'];

export function countsAsActivity(action: string, principalKind: string): boolean {
  if (principalKind === 'operator') return false;
  return !NOT_ACTIVITY.has(action) && !NOT_ACTIVITY_PREFIX.some((prefix) => action.startsWith(prefix));
}

const CONSUMER = 'billing.activity';

interface EntryRow {
  account_id: string;
  id: string;
  action: string;
  principal_kind: string;
  sub_account_id: string | null;
  at: Date;
  ago_ms: string;
  line_subs: string[];
  has_lines: boolean;
  message: boolean;
}

export async function track(migrator: Pool, asOf: number): Promise<void> {
  const client = await migrator.connect();
  try {
    await client.query('BEGIN');
    const locked = await one<{ ok: boolean }>(client, "SELECT pg_try_advisory_xact_lock(hashtextextended('billing.track', 0)) AS ok");
    if (!locked?.ok) {
      await client.query('ROLLBACK');
      return;
    }
    const cursor = await one<{ at: Date }>(client, "SELECT coalesce((SELECT at FROM billing.cursor WHERE id = 1), clock_timestamp() - interval '10 minutes') AS at");
    const since = cursor?.at ?? null;
    const entries = await rows<EntryRow>(
      client,
      `SELECT e.account_id, e.id, e.action, e.principal_kind, e.sub_account_id, e.at,
              (extract(epoch FROM clock_timestamp() - e.at) * 1000)::bigint::text AS ago_ms,
              ARRAY(SELECT DISTINCT l.sub_account_id FROM activity_log_lines l
                     WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.sub_account_id IS NOT NULL) AS line_subs,
              EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id) AS has_lines,
              EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_kind = 'message' AND l.before IS NULL) AS message
         FROM activity_log e
        WHERE e.at >= $1::timestamptz - interval '1 minute'
          AND NOT EXISTS (SELECT 1 FROM outbox_receipts r WHERE r.consumer = $2 AND r.event_id = e.id)
        ORDER BY e.at, e.id
        LIMIT 5000`,
      [since, CONSUMER],
    );
    if (entries.length === 0) {
      await client.query('COMMIT');
      return;
    }
    const accounts = new Map<string, Row | null>();
    for (const e of entries) {
      await client.query('INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
        CONSUMER,
        e.id,
        e.account_id,
        e.sub_account_id,
      ]);
      if (!countsAsActivity(e.action, e.principal_kind)) continue;
      const subs = new Set((e.has_lines ? e.line_subs : [e.sub_account_id]).filter((s): s is string => s !== null));
      if (subs.size === 0) continue;
      if (!accounts.has(e.account_id)) {
        const row = await readRow(client, e.account_id);
        accounts.set(e.account_id, row.exists ? row : null);
      }
      const row = accounts.get(e.account_id);
      if (!row) continue;
      const when = asOf - Math.max(0, Number(e.ago_ms));
      const holding = periodHolding(row, when);
      const period = holding === 'after' ? periodComing(row, when) : holding;
      if (period === null || typeof period === 'string') continue;
      const what = e.principal_kind === 'provider' && e.message ? 'message.received' : e.action;
      for (const sub of subs) {
        await client.query(
          `INSERT INTO billing.activity (account_id, period_start, sub_account_id, first_at, first_activity)
           SELECT $1, $2, $3, $4, $5 WHERE EXISTS (
             SELECT 1 FROM public.sub_accounts s
              WHERE s.id = $3 AND s.account_id = $1
                AND (s.deleted_at IS NULL OR s.deleted_at > $6) AND (s.paused_at IS NULL OR s.paused_at > $6)
                AND NOT EXISTS (SELECT 1 FROM billing.sub_account_off o
                                 WHERE o.sub_account_id = $3 AND o.since <= $6 AND (o.until IS NULL OR o.until > $6)))
           ON CONFLICT DO NOTHING`,
          [e.account_id, new Date(period.start), sub, new Date(when), what, e.at],
        );
      }
    }
    const last = entries.at(-1)?.at;
    if (last) await client.query('INSERT INTO billing.cursor (id, at) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET at = greatest(billing.cursor.at, $1)', [last]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface Active {
  subAccountId: string;
  name: string;
  firstActiveAt: number;
  firstActivity: string;
  usageMicros: number;
}

async function usageIn(migrator: Pool, accountId: string, period: Period): Promise<Map<string, { micros: number; first: number }>> {
  const { rows: wallet } = await migrator.query<{ ok: boolean }>("SELECT to_regclass('wallet.usage_event') IS NOT NULL AS ok");
  if (!wallet[0]?.ok) return new Map();
  const { rows: found } = await migrator.query<{ sub_account_id: string; micros: string; first: Date }>(
    `WITH c AS (
       SELECT l.sub_account_id, l.op_id, sum(l.amount) AS charge
         FROM wallet.line l
        WHERE l.account_id = $1 AND l.ledger = 'USD' AND l.kind IN ('settle', 'charge')
        GROUP BY l.sub_account_id, l.op_id)
     SELECT u.sub_account_id, coalesce(sum(c.charge), 0)::text AS micros, min(u.happened_at) AS first
       FROM wallet.usage_event u LEFT JOIN c ON c.sub_account_id = u.sub_account_id AND c.op_id = u.op_id
      WHERE u.account_id = $1 AND u.happened_at >= $2 AND u.happened_at < $3 AND u.outcome NOT IN ('own_key', 'released', 'rejected')
      GROUP BY u.sub_account_id`,
    [accountId, new Date(period.start), new Date(period.end)],
  );
  return new Map(found.map((r) => [r.sub_account_id, { micros: Number(r.micros), first: r.first.getTime() }]));
}

export async function activeIn(deps: Deps, accountId: string, period: Period): Promise<Active[]> {
  const { rows: marked } = await deps.migrator.query<{ sub_account_id: string; name: string; first_at: Date; first_activity: string }>(
    `SELECT a.sub_account_id, s.name, a.first_at, a.first_activity
       FROM billing.activity a JOIN public.sub_accounts s ON s.id = a.sub_account_id
      WHERE a.account_id = $1 AND a.period_start = $2`,
    [accountId, new Date(period.start)],
  );
  const usage = await usageIn(deps.migrator, accountId, period);
  const active = new Map<string, Active>();
  for (const m of marked) {
    active.set(m.sub_account_id, { subAccountId: m.sub_account_id, name: m.name, firstActiveAt: m.first_at.getTime(), firstActivity: m.first_activity, usageMicros: usage.get(m.sub_account_id)?.micros ?? 0 });
  }
  const unmarked = [...usage.keys()].filter((id) => !active.has(id));
  if (unmarked.length > 0) {
    const { rows: names } = await deps.migrator.query<{ id: string; name: string }>('SELECT id, name FROM public.sub_accounts WHERE id = ANY($1::uuid[])', [unmarked]);
    for (const n of names) {
      const u = usage.get(n.id);
      if (u) active.set(n.id, { subAccountId: n.id, name: n.name, firstActiveAt: u.first, firstActivity: 'usage', usageMicros: u.micros });
    }
  }
  return [...active.values()].sort((a, b) => a.firstActiveAt - b.firstActiveAt || a.name.localeCompare(b.name));
}

export interface Workout {
  period: Period;
  plan: PlanConfig;
  planPrice: Money;
  active: Active[];
  included: number;
  extras: { subAccountId: string; name: string; usage: Money; owed: Money }[];
  extrasTotal: Money;
  credit: Money;
  subtotal: Money;
  tax: Money;
  total: Money;
  workings: string[];
}

export async function workOut(deps: Deps, row: Row, period: Period, opts: { ending: boolean }): Promise<Workout> {
  const plan = planOf(deps, row.planId);
  if (!plan) throw new Error(`billing: the Account's Plan "${row.planId ?? ''}" is not configured`);
  const currency = row.currency;
  const m = (micros: number) => money(micros, currency);
  const active = await activeIn(deps, row.accountId, period);
  const allowance = period.trial ? active.length : (row.periodStart === period.start ? row.allowance : (plan.includedSubAccounts ?? 0));
  const minimum = plan.extraMinimumMicros;
  const byUsage = [...active].sort((a, b) => a.usageMicros - b.usageMicros || a.firstActiveAt - b.firstActiveAt);
  const billsExtras = !period.trial && minimum !== null;
  const included = billsExtras ? allowance : active.length;
  const extraOnes = byUsage.slice(Math.min(active.length, included));
  const extras = extraOnes.map((a) => ({
    subAccountId: a.subAccountId,
    name: a.name,
    usage: m(a.usageMicros),
    owed: m(Math.max(0, roundMinor((minimum ?? 0) - a.usageMicros, currency))),
  }));
  const extrasTotal = m(extras.reduce((s, e) => s + e.owed.amountMicros, 0));
  const ending = opts.ending;
  const interval = intervalFrom(row, period.end);
  const planPrice = m(ending ? 0 : periodPriceOf(plan, row, interval));
  const founding = planPriceOf(plan, row) < plan.priceMicros;
  const before = planPrice.amountMicros + extrasTotal.amountMicros;
  const credit = m(Math.min(row.creditMicros, before));
  const subtotal = m(before - credit.amountMicros);
  const tax = await taxOn(deps, row, subtotal);
  const total = m(subtotal.amountMicros + tax.amountMicros);
  const f = (x: Money) => format(x.amountMicros, x.currency);
  const owing = extras.filter((e) => e.owed.amountMicros > 0).length;
  const workings = [
    ending
      ? `The ${plan.name} Plan ends with this period, so nothing is charged for a next one.`
      : `The ${plan.name} Plan: ${f(planPrice)} for the next period${interval === 'year' ? `, a year at ${plan.annualMonths ?? 12} months of ${f(m(planPriceOf(plan, row)))}` : ''}${founding ? `, its founding price on the ${plan.name} Plan, kept while the Account stays on a paid Plan (its price is ${f(m(plan.priceMicros))})` : ''}.`,
    `${active.length} active Sub-account${active.length === 1 ? '' : 's'} in the period from ${new Date(period.start).toISOString().slice(0, 10)} to ${new Date(period.end).toISOString().slice(0, 10)}.`,
    period.trial
      ? 'The trial bills no extra Sub-accounts.'
      : minimum === null
        ? `The ${plan.name} Plan has no extra Sub-accounts.`
        : `${allowance} included, those with the least usage; ${extras.length} extra, each owing ${f(m(minimum))} less its usage through us, never below zero: ${owing} owe ${f(extrasTotal)} in all.`,
    `Credit taken off: ${f(credit)}.`,
    `Before tax: ${f(subtotal)}. Tax from the billing address: ${f(tax)}. Total: ${f(total)}.`,
  ];
  return { period, plan, planPrice, active, included, extras, extrasTotal, credit, subtotal, tax, total, workings };
}

export function linesOf(w: Workout, next: { start: number; end: number } | null): LineOut[] {
  const lines: LineOut[] = [];
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  if (w.planPrice.amountMicros > 0 && next) {
    lines.push({ kind: 'plan', description: `${w.plan.name} Plan, ${day(next.start)} to ${day(next.end)}`, amount: w.planPrice, subAccountId: null, usage: null });
  }
  for (const e of w.extras) {
    lines.push({ kind: 'extra', description: `Extra active Sub-account ${e.name}`, amount: e.owed, subAccountId: e.subAccountId, usage: e.usage });
  }
  if (w.credit.amountMicros > 0) lines.push({ kind: 'credit', description: 'Credit from a change of Plan', amount: money(-w.credit.amountMicros, w.credit.currency), subAccountId: null, usage: null });
  return lines;
}

export { currentPeriod, planOut };
