// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { IDEMPOTENCY_WINDOW_MS } from '@mados/payment-providers';
import { one, rows } from '@mados/record-core';
import { ToolError } from '@mados/tools';
import { DAY, PLATFORM_ACCOUNT, chargeInvoice, issueInvoice, lockRow, monthFrom, nextIntervalOf, onPlan, pastDue, saveRow, settled, type ChargeOutcome, type Deps, type InvoiceRow, type Row } from './core.ts';
import { monthsFromAnchor, periodEndFrom } from './periods.ts';
import { intervalMonths } from './plans.ts';
import { linesOf, workOut } from './activity.ts';
import { isAwaitingAnswer, settleStaleMoves } from './start-charge.ts';

type Step = { kind: 'trial-end' | 'period-end' | 'suspend' | 'reopened'; at: number } | { kind: 'retry'; at: number; invoiceId: string };

async function nextStep(db: Parameters<typeof lockRow>[0], row: Row, now: number): Promise<Step | null> {
  const steps: Step[] = [];
  if (row.status === 'trialing' && row.trialEndsAt !== null) steps.push({ kind: 'trial-end', at: row.trialEndsAt });
  const paused = row.status === 'past_due' && row.suspendedFor === 'unpaid' && row.cancelAt === null;
  if ((row.status === 'active' || row.status === 'past_due') && row.periodEnd !== null && !paused) steps.push({ kind: 'period-end', at: row.periodEnd });
  const retry = await one<{ id: string; next_attempt_at: Date }>(
    db,
    "SELECT id, next_attempt_at FROM billing.invoices WHERE account_id = $1 AND status = 'open' AND next_attempt_at IS NOT NULL ORDER BY next_attempt_at, id LIMIT 1",
    [row.accountId],
  );
  if (retry) steps.push({ kind: 'retry', at: retry.next_attempt_at.getTime(), invoiceId: retry.id });
  if (row.status === 'past_due' && row.suspendedFor === null && row.suspendsAt !== null) steps.push({ kind: 'suspend', at: row.suspendsAt });
  if (row.status === 'ended' && !row.closed && row.suspendedFor === null) steps.push({ kind: 'reopened', at: now });
  const order = { 'trial-end': 0, 'period-end': 0, retry: 1, suspend: 2, reopened: 3 } as const;
  const due = steps.filter((s) => s.at <= now).sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind]);
  return due[0] ?? null;
}

function end(row: Row, at: number): void {
  row.status = 'ended';
  row.cancelAt = null;
  row.suspendedFor = row.closed ? null : 'ended';
  row.suspendedAt = row.closed ? null : at;
  row.pastDueSince = null;
  row.suspendsAt = null;
  row.version += 1;
}

export const UNANSWERED_RETRY_MS = 3_600_000;

async function chargeOrWait(deps: Deps, db: Parameters<typeof lockRow>[0], row: Row, invoice: InvoiceRow, at: number, now: number, scheduled: boolean): Promise<ChargeOutcome | null> {
  try {
    return await chargeInvoice(deps, db, row, invoice, at, `billing:${invoice.id}:${invoice.attempts.length}`, scheduled);
  } catch (error) {
    if (!isAwaitingAnswer(error) || !(error instanceof Error)) throw error;
    const { rows: asked } = await deps.migrator.query<{ asked_at: Date }>('SELECT asked_at FROM billing.open_charge_attempts WHERE account_id = $1 AND invoice_id = $2', [row.accountId, invoice.id]);
    const age = now - (asked[0]?.asked_at.getTime() ?? now);
    await db.query('UPDATE billing.invoices SET next_attempt_at = $3 WHERE account_id = $1 AND id = $2', [row.accountId, invoice.id, new Date(now + (age < IDEMPOTENCY_WINDOW_MS ? 1 : UNANSWERED_RETRY_MS))]);
    if (age >= IDEMPOTENCY_WINDOW_MS) {
      deps.onError('billing.job', new Error(`Invoice ${invoice.number} of Account ${row.accountId}: its charge, asked ${new Date(now - age).toISOString()}, still has no answer past the provider's idempotency window (${error.message}); it is asked again hourly. Check it at the provider.`));
    }
    return null;
  }
}

async function collect(deps: Deps, db: Parameters<typeof lockRow>[0], row: Row, invoice: InvoiceRow, at: number, now: number): Promise<void> {
  if (invoice.status !== 'open') return;
  const { rows: waiting } = await deps.migrator.query('SELECT 1 FROM billing.open_charge_attempts WHERE account_id = $1 AND invoice_id = $2', [row.accountId, invoice.id]);
  const older = waiting.length > 0 || row.suspendedFor !== null ? [] : await rows<InvoiceRow>(
    db,
    "SELECT * FROM billing.invoices WHERE account_id = $1 AND status = 'open' AND (issued_at, id) < ($2, $3) ORDER BY issued_at, id FOR UPDATE",
    [row.accountId, invoice.issued_at, invoice.id],
  );
  let declined: { invoice: InvoiceRow; reason: string } | null = null;
  for (const owed of [...older, invoice]) {
    const outcome = await chargeOrWait(deps, db, row, owed, at, now, owed === invoice);
    if (outcome !== null && !outcome.paid) declined ??= outcome;
  }
  if (declined === null) await settled(db, row, now);
  else await pastDue(deps, db, row, declined.invoice, declined.reason);
}

async function step(deps: Deps, db: Parameters<typeof lockRow>[0], row: Row, s: Step, now: number): Promise<void> {
  const plan = row.planId === null ? undefined : deps.plans?.find((p) => p.id === row.planId);
  switch (s.kind) {
    case 'trial-end': {
      if (row.cancelAt !== null || row.closed || !plan) {
        end(row, s.at);
        return;
      }
      const w = await workOut(deps, row, { start: row.trialStartedAt ?? s.at, end: s.at, trial: true }, { ending: false });
      row.status = 'active';
      row.anchor = s.at;
      row.periodStart = s.at;
      row.periodEnd = monthFrom(s.at, intervalMonths(row.interval));
      row.allowance = plan.includedSubAccounts ?? 0;
      row.periodBilledMicros = w.planPrice.amountMicros;
      const lines = linesOf(w, { start: s.at, end: row.periodEnd });
      if (lines.length === 0) return;
      const { invoice } = await issueInvoice(deps, db, row, { kind: 'renewal', periodKey: `renewal:${new Date(s.at).toISOString()}`, periodStart: s.at, periodEnd: row.periodEnd, lines, at: s.at });
      row.creditMicros -= w.credit.amountMicros;
      await collect(deps, db, row, invoice, s.at, now);
      return;
    }
    case 'period-end': {
      const start = row.periodStart ?? s.at;
      if (row.closed || !plan) {
        end(row, s.at);
        return;
      }
      const ending = row.cancelAt !== null;
      const w = await workOut(deps, row, { start, end: s.at, trial: false }, { ending });
      const credited = w.credit.amountMicros;
      if (ending) {
        if (w.extrasTotal.amountMicros > 0) {
          const { invoice } = await issueInvoice(deps, db, row, { kind: 'last', periodKey: `last:${new Date(start).toISOString()}`, periodStart: start, periodEnd: s.at, lines: linesOf(w, null), at: s.at });
          row.creditMicros -= credited;
          end(row, s.at);
          const outcome = await chargeOrWait(deps, db, row, invoice, s.at, now, true);
          if (outcome !== null && !outcome.paid) row.pastDueSince = s.at;
          return;
        }
        end(row, s.at);
        return;
      }
      const anchor = row.anchor ?? start;
      const nextStart = Math.max(s.at, anchor);
      const interval = nextIntervalOf(row);
      const nextEnd = periodEndFrom(anchor, nextStart, intervalMonths(interval));
      const lines = linesOf(w, { start: nextStart, end: nextEnd });
      const roll = () => {
        row.creditMicros -= credited;
        row.periodStart = nextStart;
        row.periodEnd = nextEnd;
        if (interval !== row.interval) row.intervalSteps = [...row.intervalSteps, { month: monthsFromAnchor(anchor, nextStart), interval }];
        row.interval = interval;
        row.nextInterval = null;
        row.periodBilledMicros = w.planPrice.amountMicros;
        row.allowance = plan.includedSubAccounts ?? 0;
      };
      if (lines.length === 0) {
        roll();
        return;
      }
      const { invoice } = await issueInvoice(deps, db, row, { kind: 'renewal', periodKey: `renewal:${new Date(nextStart).toISOString()}`, periodStart: nextStart, periodEnd: nextEnd, lines, at: nextStart });
      roll();
      await collect(deps, db, row, invoice, nextStart, now);
      return;
    }
    case 'retry': {
      const invoice = await one<InvoiceRow>(db, 'SELECT * FROM billing.invoices WHERE account_id = $1 AND id = $2 FOR UPDATE', [row.accountId, s.invoiceId]);
      if (!invoice || invoice.status !== 'open') return;
      if (row.closed) {
        await db.query('UPDATE billing.invoices SET next_attempt_at = NULL WHERE account_id = $1 AND id = $2', [row.accountId, s.invoiceId]);
        return;
      }
      await collect(deps, db, row, invoice, s.at, now);
      return;
    }
    case 'reopened': {
      row.suspendedFor = 'ended';
      row.suspendedAt = s.at;
      return;
    }
    case 'suspend': {
      if (onPlan(row) && row.suspendedFor === null && !row.closed) {
        row.suspendedFor = 'unpaid';
        row.suspendedAt = s.at;
        await db.query('SELECT billing.return_unpaid_places($1, NULL)', [row.accountId]);
      }
      row.suspendsAt = row.suspendsAt ?? s.at;
      if (row.suspendedFor === 'unpaid') return;
      row.suspendsAt = null;
      return;
    }
  }
}

export async function runDue(deps: Deps, now: number): Promise<void> {
  if (deps.plans === null) return;
  const { rows: due } = await deps.migrator.query<{ account_id: string }>(
    `(SELECT account_id FROM billing.accounts WHERE due_at <= $1 ORDER BY due_at, account_id LIMIT 500)
     UNION
     (SELECT b.account_id FROM billing.accounts b JOIN public.accounts a ON a.id = b.account_id
       WHERE b.status = 'ended' AND a.closed_at IS NULL AND a.suspended_for IS NULL LIMIT 500)`,
    [new Date(now)],
  );
  for (const { account_id: accountId } of due) {
    try {
      for (let guard = 0; guard < 100; guard++) {
        const moved = await inTransaction(deps, async (db) => {
          const row = await lockRow(db, accountId, now);
          const next = await nextStep(db, row, now);
          if (!next) {
            await saveRow(db, row, 'job');
            return false;
          }
          await step(deps, db, row, next, now);
          await saveRow(db, row, 'job');
          return true;
        });
        if (!moved) break;
      }
    } catch (error) {
      if (!(error instanceof ToolError && error.body.code === 'operation_in_progress')) deps.onError('billing.job', error);
    }
  }
  await settleStaleMoves(deps, PLATFORM_ACCOUNT);
}

async function inTransaction<T>(deps: Deps, fn: (db: Parameters<typeof lockRow>[0]) => Promise<T>): Promise<T> {
  const client = await deps.migrator.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export { DAY };
