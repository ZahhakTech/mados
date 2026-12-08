// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, standardValues, type Place } from '@mados/record-core';
import { CostKnown, EventJobInput, NeedsPerson, notByAPerson, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Money, Payout } from '../schemas.ts';
import { MODULE, PAYOUT_KIND, listAffiliates, loadAffiliate, type AffiliateRow } from '../store.ts';
import { commissionSaved, loadCommissions, type CommissionRow } from './commissions.ts';
import { liveAffiliate } from './affiliates.ts';

export const PAY_TOOL = 'payments.payouts.create';
const PAYOUT_GET = 'payments.payouts.get';
const SETTLED = 'payments.payout.settled';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PayoutRow {
  id: string;
  affiliate_id: string;
  amount_micros: string;
  currency: string;
  method: 'provider' | 'outside';
  status: 'pending' | 'paid' | 'failed';
  reason: string | null;
  note: string | null;
  payment_account_id: string | null;
  operation_key: string | null;
  clawback_micros: string;
  created_at: Date;
}

const PAYOUT = `SELECT id, affiliate_id, amount_micros::text AS amount_micros, currency, method, status, reason, note, payment_account_id, operation_key, clawback_micros::text AS clawback_micros, created_at FROM affiliate_payouts`;

async function payoutRows(db: ClientBase, place: Place, where: string, params: unknown[]): Promise<PayoutRow[]> {
  return rows<PayoutRow>(db, `${PAYOUT} WHERE sub_account_id = $1 AND account_id = $2 AND ${where}`, [place.subAccountId, place.accountId, ...params]);
}

async function payoutsOut(db: ClientBase, place: Place, found: readonly PayoutRow[]): Promise<z.input<typeof Payout>[]> {
  if (found.length === 0) return [];
  const ids = found.map((p) => p.id);
  const attached = await rows<{ id: string; payout_id: string }>(
    db,
    `SELECT c.id, x.payout_id FROM (
        SELECT id AS commission_id, payout_id FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND payout_id = ANY ($3::uuid[])
        UNION SELECT commission_id, payout_id FROM affiliate_clawbacks WHERE sub_account_id = $1 AND account_id = $2 AND payout_id = ANY ($3::uuid[])
      ) x JOIN affiliate_commissions c ON c.sub_account_id = $1 AND c.account_id = $2 AND c.id = x.commission_id ORDER BY c.earned_at, c.id`,
    [place.subAccountId, place.accountId, ids],
  );
  return found.map((p) => ({
    id: p.id,
    affiliateId: p.affiliate_id,
    amount: { amountMicros: Number(p.amount_micros), currency: p.currency },
    method: p.method,
    status: p.status,
    reason: p.reason,
    commissionIds: attached.filter((c) => c.payout_id === p.id).map((c) => c.id),
    createdAt: p.created_at.toISOString(),
  }));
}

export async function listPayouts(db: ClientBase, place: Place, affiliateIds: readonly string[] | null): Promise<z.input<typeof Payout>[]> {
  const found = await payoutRows(db, place, '($3::uuid[] IS NULL OR affiliate_id = ANY ($3::uuid[])) ORDER BY created_at DESC, id DESC LIMIT 500', [affiliateIds ? [...affiliateIds] : null]);
  return payoutsOut(db, place, found);
}

interface Due {
  commission: CommissionRow;
  dueMicros: number;
}

async function payable(db: ClientBase, place: Place, affiliateId: string, now: Date): Promise<{ owed: CommissionRow[]; back: Due[] }> {
  const owed = await rows<{ id: string }>(
    db,
    `SELECT id FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = $3 AND status = 'earned' AND payout_id IS NULL
        AND payable_at <= $4 AND commission_micros > reversed_micros ORDER BY earned_at, id FOR UPDATE`,
    [place.subAccountId, place.accountId, affiliateId, now],
  );
  await db.query(`SELECT 1 FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND affiliate_id = $3 AND status = 'paid' AND reversed_micros > deducted_micros FOR UPDATE`, [place.subAccountId, place.accountId, affiliateId]);
  const back = await rows<{ id: string; due: string }>(
    db,
    `SELECT c.id, (c.reversed_micros - c.deducted_micros - coalesce(sum(k.amount_micros) FILTER (WHERE p.status <> 'failed'), 0))::text AS due
       FROM affiliate_commissions c
       LEFT JOIN affiliate_clawbacks k ON k.sub_account_id = c.sub_account_id AND k.account_id = c.account_id AND k.commission_id = c.id
       LEFT JOIN affiliate_payouts p ON p.sub_account_id = k.sub_account_id AND p.account_id = k.account_id AND p.id = k.payout_id
      WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.affiliate_id = $3 AND c.status = 'paid' AND c.reversed_micros > c.deducted_micros
      GROUP BY c.id, c.reversed_micros, c.deducted_micros
     HAVING c.reversed_micros - c.deducted_micros - coalesce(sum(k.amount_micros) FILTER (WHERE p.status <> 'failed'), 0) > 0`,
    [place.subAccountId, place.accountId, affiliateId],
  );
  const dues = new Map(back.map((r) => [r.id, Number(r.due)]));
  const loaded = await loadCommissions(db, place, back.map((r) => r.id));
  return { owed: await loadCommissions(db, place, owed.map((r) => r.id)), back: loaded.map((commission) => ({ commission, dueMicros: dues.get(commission.id) ?? 0 })) };
}

const net = (c: CommissionRow) => Number(c.commission_micros) - Number(c.reversed_micros);

async function attach(db: ClientBase, place: Place, ids: readonly string[], payoutId: string): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE affiliate_commissions SET payout_id = $4, deducted_micros = reversed_micros WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, [...ids], payoutId]);
}

function byCurrency(list: readonly CommissionRow[]): Map<string, CommissionRow[]> {
  const out = new Map<string, CommissionRow[]>();
  for (const c of list) out.set(c.currency, [...(out.get(c.currency) ?? []), c]);
  return out;
}

async function recipientOf(db: ClientBase, place: Place, affiliate: AffiliateRow): Promise<{ name: string; email: string } | null> {
  const values = (await standardValues(db, place, 'contact', [affiliate.contact_id], ['firstName', 'lastName', 'email'])).get(affiliate.contact_id) ?? {};
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const email = affiliate.payout_email ?? (text(values['email']) || null);
  if (email === null) return null;
  const name = [text(values['firstName']), text(values['lastName'])].filter(Boolean).join(' ') || email;
  return { name, email };
}

interface Planned {
  payoutId: string;
  affiliate: AffiliateRow;
  amountMicros: number;
  currency: string;
  recipient: { name: string; email: string } | null;
}

function logPayout(context: ToolContext, row: { id: string; affiliateId: string; amountMicros: number; currency: string; method: string; status: string; reason: string | null; clawbackMicros: number }, before: unknown): void {
  const value = { affiliateId: row.affiliateId, amountMicros: row.amountMicros, currency: row.currency, method: row.method, status: row.status, reason: row.reason, clawbackMicros: row.clawbackMicros };
  changed(context, PAYOUT_KIND, row.id, before === null ? null : { value: before, version: 1 }, { value, version: 1 });
}

async function markPaid(context: ToolContext, db: ClientBase, place: Place, payoutId: string): Promise<void> {
  const ids = await rows<{ id: string }>(db, "SELECT id FROM affiliate_commissions WHERE sub_account_id = $1 AND account_id = $2 AND payout_id = $3 AND status <> 'paid'", [place.subAccountId, place.accountId, payoutId]);
  const before = await loadCommissions(db, place, ids.map((r) => r.id));
  if (before.length === 0) return;
  await db.query("UPDATE affiliate_commissions SET status = 'paid' WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])", [place.subAccountId, place.accountId, before.map((c) => c.id)]);
  const after = await loadCommissions(db, place, before.map((c) => c.id));
  for (const c of after) commissionSaved(context, c, before.find((b) => b.id === c.id) ?? null);
}

async function release(db: ClientBase, place: Place, payoutId: string): Promise<void> {
  await db.query(
    `UPDATE affiliate_commissions SET payout_id = NULL, deducted_micros = 0, status = CASE WHEN reversed_micros >= commission_micros THEN 'reversed' ELSE 'earned' END
      WHERE sub_account_id = $1 AND account_id = $2 AND payout_id = $3 AND status <> 'paid'`,
    [place.subAccountId, place.accountId, payoutId],
  );
}

type Answer = { status: 'paid' | 'failed' | 'unknown'; reason: string | null; paymentsPayoutId: string | null };

function answerOf(result: { ok: boolean; data?: unknown; error?: { code: string; message: string } }): Answer {
  if (!result.ok) {
    const code = result.error?.code ?? 'internal';
    if (code === 'not_found' || code === 'unknown_tool') return { status: 'failed', reason: 'No Payment account here can pay out: connect one whose provider supports payouts, or record the payment made elsewhere.', paymentsPayoutId: null };
    if (['invalid_input', 'forbidden', 'quota_exceeded'].includes(code)) return { status: 'failed', reason: result.error?.message ?? 'Payments refused the payout.', paymentsPayoutId: null };
    return { status: 'unknown', reason: null, paymentsPayoutId: null };
  }
  const data = (result.data ?? {}) as { id?: unknown; status?: unknown; reason?: unknown };
  const status = data.status === 'paid' || data.status === 'failed' ? data.status : 'unknown';
  return { status, reason: typeof data.reason === 'string' ? data.reason : null, paymentsPayoutId: typeof data.id === 'string' ? data.id : null };
}

async function settle(context: ToolContext, db: ClientBase, place: Place, row: PayoutRow, answer: Answer, logged: 'first' | 'pending'): Promise<void> {
  const base = { id: row.id, affiliateId: row.affiliate_id, amountMicros: Number(row.amount_micros), currency: row.currency, method: row.method, clawbackMicros: Number(row.clawback_micros) };
  if (answer.status === 'unknown') return;
  await db.query('UPDATE affiliate_payouts SET status = $4, reason = $5, payments_payout_id = coalesce($6, payments_payout_id), settled_at = $7 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
    place.subAccountId,
    place.accountId,
    row.id,
    answer.status,
    answer.reason,
    answer.paymentsPayoutId,
    new Date(context.now()),
  ]);
  const before = logged === 'first' ? null : { affiliateId: base.affiliateId, amountMicros: base.amountMicros, currency: base.currency, method: base.method, status: 'pending', reason: null, clawbackMicros: base.clawbackMicros };
  logPayout(context, { ...base, status: answer.status, reason: answer.reason }, before);
  const key = `affiliate-payout:${row.affiliate_id}`;
  if (answer.status === 'paid') {
    await markPaid(context, db, place, row.id);
    const affiliate = await loadAffiliate(db, place, row.affiliate_id);
    context.activity.event({
      type: 'affiliates.payout.paid',
      schemaVersion: 1,
      data: { payoutId: row.id, affiliateId: row.affiliate_id, programId: affiliate?.program_id ?? null, affiliateContactId: affiliate?.contact_id ?? null, amountMicros: base.amountMicros, currency: base.currency, paidAt: new Date(context.now()).toISOString(), attentionResolved: key },
    });
    return;
  }
  await release(db, place, row.id);
  context.activity.event({
    type: 'affiliates.payout.failed',
    schemaVersion: 1,
    data: {
      payoutId: row.id,
      affiliateId: row.affiliate_id,
      reason: answer.reason,
      attention: {
        key,
        kind: 'affiliate-payout',
        title: 'An affiliate payout failed',
        detail: `The payout of ${(base.amountMicros / 1_000_000).toFixed(2)} ${base.currency} was not paid: ${(answer.reason ?? 'the provider refused it').replace(/\.$/, '')}. Its commissions are payable again.`,
        about: { kind: 'affiliate-payout', id: row.id },
        fix: { label: 'Pay again', tool: 'affiliate-payouts.create', input: { affiliateIds: [row.affiliate_id] }, url: null },
        right: { module: MODULE, action: 'manage-settings' },
      },
    },
  });
}

async function lockPayee(db: ClientBase, place: Place, affiliateId: string): Promise<boolean> {
  const row = await one<{ deleted_at: Date | null }>(db, 'SELECT deleted_at FROM affiliates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, affiliateId]);
  return row !== undefined && row.deleted_at === null;
}

export function payoutTools(): AnyTool[] {
  const create = recordTool({
    name: 'affiliate-payouts.create',
    title: 'Pay affiliates',
    description:
      "Pays affiliates their payable commissions (earned at least the program's waiting days ago, less refunds, and less refunds of commissions already paid) in one batch through a Payment account that supports payouts: every affiliate with something payable, or those named. One payout per affiliate and currency. Retried with the same operation id, it pays once, even after a timeout. A refused payout returns its commissions to payable and shows in Needs attention with the provider's reason.",
    input: z.object({ affiliateIds: z.array(Id).min(1).max(500).optional(), paymentAccountId: Id.optional() }),
    output: z.object({ payouts: z.array(Payout) }),
    tables: ['affiliate_payouts', 'affiliate_commissions', 'affiliate_clawbacks'],
    actionClass: 'irreversible',
    undo: { none: 'Money paid out is not taken back by undo.' },
    permission: { module: MODULE, action: 'manage-settings' },
    sensitive: { kind: 'keys-permissions-payments', agentsAtRunTime: true },
    includes: [PAY_TOOL],
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: 'The payable commissions paid out' }) },
    examples: [{}, { affiliateIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = new Date(context.now());
      const operation = context.operationId ?? uuidv7();
      const affiliates: AffiliateRow[] = [];
      if (input.affiliateIds) for (const id of new Set(input.affiliateIds)) affiliates.push(await liveAffiliate(context, id));
      else for (const affiliate of await listAffiliates(db, place, {})) affiliates.push(affiliate);
      const locked = [...affiliates].sort((a, b) => (a.id < b.id ? -1 : 1));
      const planned: Planned[] = [];
      for (const affiliate of locked) {
        if (!(await lockPayee(db, place, affiliate.id))) continue;
        const mine = await payoutRows(db, place, "affiliate_id = $3 AND operation_key LIKE $4 AND status = 'pending'", [affiliate.id, `${operation}:${affiliate.id}:%`]);
        for (const p of mine) planned.push({ payoutId: p.id, affiliate, amountMicros: Number(p.amount_micros), currency: p.currency, recipient: await recipientOf(db, place, affiliate) });
        if (mine.length > 0) continue;
        const { owed, back } = await payable(db, place, affiliate.id, now);
        const owedBy = byCurrency(owed);
        for (const [currency, list] of owedBy) {
          const gross = list.reduce((sum, c) => sum + net(c), 0);
          const dues = back.filter((d) => d.commission.currency === currency);
          const takenBack = dues.reduce((sum, d) => sum + d.dueMicros, 0);
          const amount = gross - takenBack;
          if (amount <= 0) continue;
          const id = uuidv7();
          await db.query(
            `INSERT INTO affiliate_payouts (sub_account_id, account_id, id, affiliate_id, amount_micros, currency, method, status, payment_account_id, operation_key, clawback_micros, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'provider', 'pending', $7, $8, $9, $10)`,
            [place.subAccountId, place.accountId, id, affiliate.id, amount, currency, input.paymentAccountId ?? null, `${operation}:${affiliate.id}:${currency}`, takenBack, now],
          );
          await attach(db, place, list.map((c) => c.id), id);
          for (const d of dues) {
            await db.query('INSERT INTO affiliate_clawbacks (sub_account_id, account_id, payout_id, commission_id, amount_micros, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [place.subAccountId, place.accountId, id, d.commission.id, d.dueMicros, now]);
          }
          planned.push({ payoutId: id, affiliate, amountMicros: amount, currency, recipient: await recipientOf(db, place, affiliate) });
        }
      }
      if (planned.length === 0) return kept(context, { payouts: [] });
      const total = planned.reduce((sum, p) => sum + p.amountMicros, 0);
      const cost = { amountMicros: total, currency: planned[0]?.currency ?? 'USD', description: `Pays ${planned.length} affiliate payout${planned.length === 1 ? '' : 's'}` };
      if (notByAPerson(context) && context.approved !== true) {
        const totals = [...new Set(planned.map((p) => p.currency))].map((c) => `${(planned.filter((p) => p.currency === c).reduce((sum, p) => sum + p.amountMicros, 0) / 1_000_000).toFixed(2)} ${c}`).join(' and ');
        throw new NeedsPerson('keys-permissions-payments', `Paying ${planned.length} affiliate payout${planned.length === 1 ? '' : 's'} of ${totals} in all needs a person to approve it.`, planned.length, cost);
      }
      if (total > 0 && (context.costEstimate?.amountMicros ?? 0) < total) {
        throw new CostKnown(cost);
      }
      const answers = await context.outside(async (tools) => {
        const out = new Map<string, Answer>();
        for (const p of planned) {
          if (p.recipient === null) {
            out.set(p.payoutId, { status: 'failed', reason: 'The affiliate has no email address to be paid at: add a payout email.', paymentsPayoutId: null });
            continue;
          }
          const result = await tools.call(PAY_TOOL, {
            ...(input.paymentAccountId ? { paymentAccountId: input.paymentAccountId } : {}),
            recipient: p.recipient,
            amount: { amountMicros: p.amountMicros, currency: p.currency },
            description: 'Affiliate commissions',
            reference: { module: 'affiliates', id: p.payoutId },
          });
          out.set(p.payoutId, answerOf(result));
        }
        return out;
      }, { again: 'kept-answers' });
      db = dbOf(context);
      for (const p of planned) {
        const answer = answers.get(p.payoutId) ?? { status: 'unknown', reason: null, paymentsPayoutId: null };
        const [row] = await payoutRows(db, place, 'id = $3 FOR UPDATE', [p.payoutId]);
        if (!row || row.status !== 'pending') continue;
        const base = { id: row.id, affiliateId: row.affiliate_id, amountMicros: Number(row.amount_micros), currency: row.currency, method: row.method, clawbackMicros: Number(row.clawback_micros) };
        if (answer.status === 'unknown') {
          logPayout(context, { ...base, status: 'pending', reason: null }, null);
          continue;
        }
        await settle(context, db, place, row, answer, 'first');
      }
      const settled = await payoutRows(db, place, 'id = ANY ($3::uuid[]) ORDER BY created_at, id', [planned.map((p) => p.payoutId)]);
      if (!context.activity.recorded) context.activity.keep();
      return { payouts: await payoutsOut(db, place, settled) };
    },
  });

  const record = recordTool({
    name: 'affiliate-payouts.record',
    title: 'Record a payout made elsewhere',
    description:
      "Records that an affiliate was paid outside the app (a bank transfer): their oldest payable commissions are marked paid up to the amount (all of them when no amount is given), and no money moves. More than is payable, or an amount that is not a sum of their oldest payable commissions, is refused saying what it could be.",
    input: z.object({ affiliateId: Id, amount: Money.optional(), note: z.string().trim().max(1000).optional() }),
    output: Payout,
    tables: ['affiliate_payouts', 'affiliate_commissions'],
    actionClass: 'irreversible',
    undo: { none: 'A payment made elsewhere happened; record a correction instead.' },
    permission: { module: MODULE, action: 'manage-settings' },
    sensitive: { kind: 'keys-permissions-payments' },
    examples: [{ affiliateId: EXAMPLE_ID }, { affiliateId: EXAMPLE_ID, amount: { amountMicros: 75_000_000, currency: 'USD' }, note: 'Bank transfer' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = new Date(context.now());
      const affiliate = await liveAffiliate(context, input.affiliateId);
      if (!(await lockPayee(db, place, affiliate.id))) throw notFound();
      if (input.amount !== undefined && input.amount.amountMicros <= 0) throw invalid('amount', 'A payment is an amount more than zero.');
      const { owed } = await payable(db, place, affiliate.id, now);
      const currency = input.amount?.currency ?? owed[0]?.currency ?? 'USD';
      const list = owed.filter((c) => c.currency === currency);
      const all = list.reduce((sum, c) => sum + net(c), 0);
      if (all <= 0) {
        const [last] = await payoutRows(db, place, "affiliate_id = $3 AND method = 'outside' AND currency = $4 AND ($5::bigint IS NULL OR amount_micros = $5) ORDER BY created_at DESC, id DESC LIMIT 1", [affiliate.id, currency, input.amount?.amountMicros ?? null]);
        if (last) {
          const [was] = await payoutsOut(db, place, [last]);
          if (was) return kept(context, was);
        }
        throw invalid(input.amount === undefined ? 'affiliateId' : 'amount', `Nothing is payable to this affiliate in ${currency}.`);
      }
      let taken = list;
      if (input.amount !== undefined) {
        const want = input.amount.amountMicros;
        if (want > all) throw invalid('amount', `That is more than is payable: ${(all / 1_000_000).toFixed(2)} ${currency}.`);
        taken = [];
        let sum = 0;
        for (const c of list) {
          if (sum >= want) break;
          sum += net(c);
          taken.push(c);
        }
        if (sum !== want) {
          const sums: string[] = [];
          let running = 0;
          for (const c of list.slice(0, 6)) sums.push(((running += net(c)) / 1_000_000).toFixed(2));
          throw invalid('amount', `A payment covers whole commissions, oldest first: ${sums.join(', ')} ${currency}${list.length > 6 ? ', ...' : ''}.`);
        }
      }
      const amount = taken.reduce((sum, c) => sum + net(c), 0);
      const id = uuidv7();
      await db.query(
        `INSERT INTO affiliate_payouts (sub_account_id, account_id, id, affiliate_id, amount_micros, currency, method, status, note, created_at, settled_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'outside', 'paid', $7, $8, $8)`,
        [place.subAccountId, place.accountId, id, affiliate.id, amount, currency, input.note ?? null, now],
      );
      await attach(db, place, taken.map((c) => c.id), id);
      logPayout(context, { id, affiliateId: affiliate.id, amountMicros: amount, currency, method: 'outside', status: 'paid', reason: null, clawbackMicros: 0 }, null);
      await markPaid(context, db, place, id);
      context.activity.event({
        type: 'affiliates.payout.paid',
        schemaVersion: 1,
        data: { payoutId: id, affiliateId: affiliate.id, programId: affiliate.program_id, affiliateContactId: affiliate.contact_id, amountMicros: amount, currency, paidAt: new Date(context.now()).toISOString() },
      });
      const [out] = await payoutsOut(db, place, await payoutRows(db, place, 'id = $3', [id]));
      if (!out) throw new Error(`payout ${id} vanished as it was made`);
      return out;
    },
  });

  const list = recordTool({
    name: 'affiliate-payouts.list',
    title: 'List affiliate payouts',
    description: "Payouts to affiliates, newest first, or one affiliate's: paid through a Payment account or recorded as paid elsewhere, pending, paid or failed with the reason, and the commissions each paid.",
    input: z.object({ affiliateId: Id.optional() }),
    output: z.object({ payouts: z.array(Payout) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { affiliateId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.affiliateId !== undefined) await liveAffiliate(context, input.affiliateId);
      return { payouts: await listPayouts(db, place, input.affiliateId === undefined ? null : [input.affiliateId]) };
    },
  });

  const PaymentsPayout = z.object({
    id: z.string(),
    status: z.enum(['pending', 'unknown', 'paid', 'failed']),
    reason: z.string().nullable(),
    reference: z.object({ module: z.string(), id: z.string() }),
  });

  const settled = recordTool({
    name: 'affiliate-payouts.settle',
    title: 'Settle an affiliate payout',
    description:
      "The platform's own job on Payments' payments.payout.settled: a payout that was waiting on the provider is marked paid with its commissions, or failed, its commissions payable again and Needs attention naming it. It trusts only the event's id and reads the payout back from Payments.",
    input: EventJobInput,
    output: z.object({ settled: z.boolean() }),
    tables: ['affiliate_payouts', 'affiliate_commissions'],
    actionClass: 'irreversible',
    undo: { none: 'The provider paid or refused the payout; undo cannot change that.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'edit' },
    onEvents: [SETTLED],
    platformCalls: [PAYOUT_GET],
    examples: [{ eventId: '00000000-0000-7000-8000-000000000000', type: SETTLED, recordKind: 'payout', recordId: '00000000-0000-7000-8000-000000000000' }],
    handler: async (input, context) => {
      if (input.recordId === null) return kept(context, { settled: false });
      const read = await context.tools.call(PAYOUT_GET, { id: input.recordId });
      if (!read.ok) {
        if (read.error.code === 'not_found') return kept(context, { settled: false });
        throw new ToolError(read.error);
      }
      const payout = PaymentsPayout.parse(read.data);
      if (payout.reference.module !== 'affiliates' || !UUID.test(payout.reference.id) || (payout.status !== 'paid' && payout.status !== 'failed')) return kept(context, { settled: false });
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const [row] = await payoutRows(db, place, 'id = $3 FOR UPDATE', [payout.reference.id]);
      if (!row || row.status !== 'pending') return kept(context, { settled: false });
      await settle(context, db, place, row, { status: payout.status, reason: payout.reason, paymentsPayoutId: payout.id }, 'pending');
      return { settled: true };
    },
  });

  return [settled, create, record, list];
}
