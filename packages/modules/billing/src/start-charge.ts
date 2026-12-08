// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { IDEMPOTENCY_WINDOW_MS, PROVIDER_BUSY, ProviderRefusal, askProvider, type ChargeAnswer, type ChargeRequest, type FoundCharge, type FoundRefund, type ProviderOutcome } from '@mados/payment-providers';
import { ToolError } from '@mados/tools';
import type { Deps, Row } from './core.ts';

const awaiting = new WeakSet<ToolError>();

export function awaitingAnswer(body: ConstructorParameters<typeof ToolError>[0]): ToolError {
  const error = new ToolError(body);
  awaiting.add(error);
  return error;
}

export const isAwaitingAnswer = (error: unknown): boolean => error instanceof ToolError && awaiting.has(error);

interface PendingCharge {
  number: string;
  provider: string;
  charge_key: string;
  card_ref: string;
  card: Row['card'];
  asked_at: Date;
  sent_at: Date;
}

const PENDING = "invoice ->> 'number' AS number, provider, charge_key, card_ref, card, asked_at, coalesce(sent_at, asked_at) AS sent_at";

export interface PendingStart extends PendingCharge {
  plan_id: string;
}

export interface InvoiceCharge {
  kind: 'start' | 'proration' | 'resale' | 'open';
  quote: string;
  pending: PendingCharge | undefined;
}

const ATTEMPTS = {
  start: { table: 'start_charge_attempts', conflict: 'account_id' },
  proration: { table: 'proration_charge_attempts', conflict: 'account_id' },
  resale: { table: 'resale_charge_attempts', conflict: 'account_id, charge_key' },
  open: { table: 'open_charge_attempts', conflict: 'account_id, invoice_id' },
} as const;

export async function pendingStart(deps: Deps, accountId: string, planId: string, providerAccountId: string): Promise<PendingStart | undefined> {
  const { rows } = await deps.migrator.query<PendingStart>(
    `SELECT invoice ->> 'plan_id' AS plan_id, ${PENDING} FROM billing.start_charge_attempts WHERE account_id = $1`,
    [accountId],
  );
  const pending = rows[0];
  if (!pending || (await releaseLapsed(deps, accountId, providerAccountId, { kind: 'start', quote: '', pending })).pending === undefined) return undefined;
  if (pending.plan_id !== planId || pending.provider !== deps.provider.id) {
    throw new ToolError({ code: 'operation_in_progress', message: 'A previous Plan start is awaiting a payment. Retry that start with the original Plan and payment provider.' });
  }
  return pending;
}

const MOVE_CURRENT = `(b.status IN ('active', 'past_due') AND a.invoice ->> 'from_plan_id' IS NOT DISTINCT FROM b.plan_id
  AND (a.invoice ->> 'period_start')::timestamptz IS NOT DISTINCT FROM b.period_start
  AND (a.invoice ->> 'period_end')::timestamptz IS NOT DISTINCT FROM b.period_end)`;

const MOVE = `a.account_id, a.invoice ->> 'plan_id' AS plan_id, a.invoice ->> 'number' AS number, a.provider, a.charge_key, a.card_ref, a.card, a.asked_at,
  coalesce(a.sent_at, a.asked_at) AS sent_at, (a.invoice ->> 'total_micros')::bigint::text AS total, a.refund_tries, a.refund_id, ${MOVE_CURRENT} AS current`;

export async function pendingProration(deps: Deps, accountId: string, planId: string, providerAccountId: string): Promise<PendingCharge | undefined> {
  await waitForOrphanedMoves(deps, accountId, providerAccountId);
  const { rows } = await deps.migrator.query<StaleMove & { plan_id: string; current: boolean }>(
    `SELECT ${MOVE} FROM billing.proration_charge_attempts a JOIN billing.accounts b ON b.account_id = a.account_id WHERE a.account_id = $1`,
    [accountId],
  );
  const pending = rows[0];
  if (!pending) return undefined;
  const name = deps.plans?.find((p) => p.id === pending.plan_id)?.name ?? pending.plan_id;
  if (!pending.current) {
    if (await settleStaleMove(deps, providerAccountId, pending)) return undefined;
    throw awaitingAnswer({ code: 'operation_in_progress', message: `A payment for the earlier change to the ${name} Plan (invoice ${pending.number}) is still being confirmed; try again shortly.`, retryAfterSeconds: 60 });
  }
  if ((await releaseLapsed(deps, accountId, providerAccountId, { kind: 'proration', quote: '', pending })).pending === undefined) return undefined;
  if (pending.plan_id === planId && pending.provider === deps.provider.id) return pending;
  throw new ToolError({
    code: 'operation_in_progress',
    message: `The change to the ${name} Plan awaits its payment provider's answer (invoice ${pending.number}). Change to that Plan again, which asks about the same payment, before another change.`,
    retryAfterSeconds: 60,
  });
}

interface StaleMove extends PendingCharge {
  account_id: string;
  total: string;
  refund_tries: number;
  refund_id: string | null;
}

const REFUND_TRIES = 3;

async function lookUp(deps: Deps, providerAccountId: string, pending: PendingCharge): Promise<FoundCharge | null | undefined> {
  if (pending.provider !== deps.provider.id || !deps.provider.findCharge) return undefined;
  try {
    return await deps.provider.findCharge({ providerAccountId, idempotencyKey: pending.charge_key });
  } catch {
    return undefined;
  }
}

async function refundOf(deps: Deps, providerAccountId: string, paymentId: string, key: string): Promise<FoundRefund | null | undefined> {
  if (!deps.provider.findRefund) return null;
  try {
    return await deps.provider.findRefund({ providerAccountId, paymentId, idempotencyKey: key });
  } catch {
    return undefined;
  }
}

async function settleStaleMove(deps: Deps, providerAccountId: string, pending: StaleMove): Promise<boolean> {
  const accountId = pending.account_id;
  const found = await lookUp(deps, providerAccountId, pending);
  if (found === undefined || found?.status === 'processing') return false;
  if (found === null && deps.now() - pending.sent_at.getTime() < IDEMPOTENCY_WINDOW_MS) return false;
  const keep = (refundId: string | null, tries: number) =>
    deps.migrator.query('UPDATE billing.proration_charge_attempts SET refund_id = $3, refund_tries = $4 WHERE account_id = $1 AND charge_key = $2', [accountId, pending.charge_key, refundId, tries]);
  if (found?.status === 'succeeded') {
    if (pending.refund_tries >= REFUND_TRIES) return false;
    const key = `refund:${pending.charge_key}:${pending.refund_tries}`;
    let refund = await refundOf(deps, providerAccountId, found.id, key);
    if (refund === undefined) return false;
    if (refund === null) {
      const asked = await askProvider(() => deps.provider.refund({ providerAccountId, paymentId: found.id, amountMicros: Number(pending.total), idempotencyKey: key }));
      if (asked.outcome === 'unknown') return false;
      refund = asked.outcome === 'declined' ? { id: '', status: 'failed' } : deps.provider.findRefund ? await refundOf(deps, providerAccountId, found.id, key) : { id: asked.value.id, status: 'succeeded' };
      if (refund === undefined || refund === null) {
        await keep(asked.outcome === 'done' ? asked.value.id : null, pending.refund_tries);
        return false;
      }
    }
    if (refund.status === 'pending') {
      await keep(refund.id, pending.refund_tries);
      return false;
    }
    if (refund.status === 'failed') {
      const tries = pending.refund_tries + 1;
      deps.onError(
        'billing: a change of Plan charge not refunded',
        new Error(`The refund of change invoice ${pending.number}'s charge for Account ${accountId} (key ${pending.charge_key}, payment ${found.id}), taken for a change that never applied, failed${tries < REFUND_TRIES ? ': it is asked again.' : ` ${tries} times: refund it by hand.`}`),
      );
      await keep(null, tries);
      return false;
    }
    deps.onError(
      'billing: a change of Plan charge refunded',
      new Error(`The charge of change invoice ${pending.number} for Account ${accountId} (key ${pending.charge_key}) was taken, but its answer was lost and the change never applied: it was refunded in full (refund ${refund.id}).`),
    );
  } else if (found === null) {
    deps.onError(
      'billing: an unanswered charge released',
      new Error(`The charge of change invoice ${pending.number} for Account ${accountId}, last sent ${pending.sent_at.toISOString()} under key ${pending.charge_key}, was never answered, and past the provider's idempotency window it holds no charge under that key: the change, which never applied, was released. Check the provider took nothing under that key.`),
    );
  }
  await deps.migrator.query('DELETE FROM billing.proration_charge_attempts WHERE account_id = $1 AND charge_key = $2', [accountId, pending.charge_key]);
  return true;
}

export async function settleStaleMoves(deps: Deps, providerAccountId: string): Promise<void> {
  const { rows } = await deps.migrator.query<StaleMove>(
    `SELECT ${MOVE} FROM billing.proration_charge_attempts a JOIN billing.accounts b ON b.account_id = a.account_id WHERE NOT ${MOVE_CURRENT} ORDER BY a.asked_at LIMIT 100`,
  );
  for (const pending of rows) {
    try {
      await settleStaleMove(deps, providerAccountId, pending);
    } catch (error) {
      deps.onError('billing.job', error);
    }
  }
}

async function waitForOrphanedMoves(deps: Deps, accountId: string, providerAccountId: string): Promise<void> {
  const { rows } = await deps.migrator.query<PendingCharge>(
    `SELECT ${PENDING} FROM billing.open_charge_attempts a
      WHERE a.account_id = $1 AND a.charge_key NOT LIKE 'billing:' || a.invoice_id::text || ':%'
        AND NOT EXISTS (SELECT 1 FROM billing.invoices i WHERE i.account_id = a.account_id AND i.id = a.invoice_id)`,
    [accountId],
  );
  for (const orphan of rows) {
    const found = await lookUp(deps, providerAccountId, orphan);
    if ((found === null && deps.now() - orphan.sent_at.getTime() >= IDEMPOTENCY_WINDOW_MS) || found?.status === 'failed' || found?.status === 'action_required') {
      await deps.migrator.query('DELETE FROM billing.open_charge_attempts WHERE account_id = $1 AND charge_key = $2', [accountId, orphan.charge_key]);
      continue;
    }
    if (found?.status === 'succeeded') {
      deps.onError(
        'billing: an earlier change of Plan charge has no invoice',
        new Error(`Account ${accountId}: a change of Plan charged under key ${orphan.charge_key} (payment ${found.id}) before this release lost its answer and has no invoice. Refund it at the provider, then remove its billing.open_charge_attempts row; until then the Account's moves wait.`),
      );
    }
    throw awaitingAnswer({ code: 'operation_in_progress', message: 'An earlier change of Plan still awaits its payment provider\'s answer. Try again later.', retryAfterSeconds: 60 });
  }
}

export async function pendingResale(deps: Deps, accountId: string, key: string): Promise<PendingCharge | undefined> {
  const { rows } = await deps.migrator.query<PendingCharge>(`SELECT ${PENDING} FROM billing.resale_charge_attempts WHERE account_id = $1 AND charge_key = $2`, [accountId, key]);
  const pending = rows[0];
  if (pending && pending.provider !== deps.provider.id) {
    throw new ToolError({ code: 'operation_in_progress', message: 'The original payment provider must confirm this resale charge.' });
  }
  return pending;
}

export async function pendingOpen(deps: Deps, accountId: string, invoiceId: string): Promise<PendingCharge | undefined> {
  const { rows } = await deps.migrator.query<PendingCharge>(`SELECT ${PENDING} FROM billing.open_charge_attempts WHERE account_id = $1 AND invoice_id = $2`, [accountId, invoiceId]);
  const pending = rows[0];
  if (pending && pending.provider !== deps.provider.id) {
    throw awaitingAnswer({ code: 'operation_in_progress', message: `A charge of invoice ${pending.number} awaits its first payment provider's answer, which must confirm it before the invoice is charged again.` });
  }
  return pending;
}

export async function answeredOpen(deps: Deps, accountId: string, chargeKey: string): Promise<void> {
  await deps.migrator.query('DELETE FROM billing.open_charge_attempts WHERE account_id = $1 AND charge_key = $2', [accountId, chargeKey]);
}

async function findInvoiceCharge(deps: Deps, request: ChargeRequest): Promise<ProviderOutcome<ChargeAnswer> | null> {
  try {
    const found = await deps.provider.findCharge?.({ providerAccountId: request.providerAccountId, idempotencyKey: request.idempotencyKey });
    if (!found) return null;
    if (found.status === 'failed') return { outcome: 'declined', refusal: new ProviderRefusal('card_declined', found.reason) };
    return { outcome: 'done', value: found };
  } catch (error) {
    return { outcome: 'unknown', error };
  }
}

export async function releaseLapsed(deps: Deps, accountId: string, providerAccountId: string, attempt: InvoiceCharge): Promise<InvoiceCharge> {
  const pending = attempt.pending;
  if (!pending || deps.now() - pending.sent_at.getTime() < IDEMPOTENCY_WINDOW_MS || (await lookUp(deps, providerAccountId, pending)) !== null) return attempt;
  const released = await deps.migrator.query(`DELETE FROM billing.${ATTEMPTS[attempt.kind].table} WHERE account_id = $1 AND charge_key = $2`, [accountId, pending.charge_key]);
  if ((released.rowCount ?? 0) > 0) {
    deps.onError(
      'billing: an unanswered charge released',
      new Error(
        `The charge of invoice ${pending.number} for Account ${accountId}, last sent ${pending.sent_at.toISOString()} under key ${pending.charge_key}, was never answered, and past the provider's idempotency window it holds no charge under that key: it was released as not charged, and the invoice is charged again. Check the provider took nothing under that key.`,
      ),
    );
  }
  return { ...attempt, pending: undefined };
}

export async function askInvoiceCharge(deps: Deps, row: Row, attempt: InvoiceCharge, request: ChargeRequest): Promise<ProviderOutcome<ChargeAnswer>> {
  const { table, conflict } = ATTEMPTS[attempt.kind];
  const open = attempt.kind === 'open';
  let saved = attempt.pending !== undefined;
  let answer = attempt.pending ? await findInvoiceCharge(deps, request) : null;
  if (!answer) {
    if (attempt.pending && deps.now() - attempt.pending.asked_at.getTime() >= IDEMPOTENCY_WINDOW_MS) {
      return { outcome: 'unknown', error: new Error('the original charge could not yet be found at the provider') };
    }
    answer = await askProvider(async () => {
      const sentAt = new Date(deps.now());
      if (!saved) {
        const result = await deps.migrator.query(
          `INSERT INTO billing.${table} (account_id, invoice, provider, charge_key, card_ref, card, asked_at, sent_at${open ? ', invoice_id' : ''})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7${open ? ", ($2::jsonb ->> 'id')::uuid" : ''})
           ON CONFLICT (${conflict}) DO UPDATE SET charge_key = EXCLUDED.charge_key, sent_at = EXCLUDED.sent_at
           WHERE ${table}.invoice = EXCLUDED.invoice AND ${table}.provider = EXCLUDED.provider
             AND ${table}.charge_key = EXCLUDED.charge_key AND ${table}.card_ref = EXCLUDED.card_ref`,
          [row.accountId, attempt.quote, deps.provider.id, request.idempotencyKey, request.savedToken, row.card, sentAt],
        );
        if (result.rowCount !== 1) throw new Error('another invoice charge is already pending');
        saved = true;
      } else {
        await deps.migrator.query(`UPDATE billing.${table} SET sent_at = $3 WHERE account_id = $1 AND charge_key = $2`, [row.accountId, request.idempotencyKey, sentAt]);
      }
      return deps.provider.charge(request);
    });
  }
  if (answer.outcome === 'done' && answer.value.status === 'processing') {
    return { outcome: 'unknown', error: new Error('the original charge is still processing') };
  }
  if (answer.outcome === 'declined' && answer.refusal.code === PROVIDER_BUSY) return { outcome: 'unknown', error: answer.refusal };
  if (answer.outcome === 'declined' || (answer.outcome === 'done' && answer.value.status === 'action_required')) {
    await deps.migrator.query(`DELETE FROM billing.${table} WHERE account_id = $1 AND charge_key = $2`, [row.accountId, request.idempotencyKey]);
  }
  return answer;
}
