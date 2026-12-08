// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, walletTopUpPage, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { uuidv7 } from '../ids.ts';
import { disputeKey, disputeWonKey } from '../wallet.ts';
import type { Deps } from './common.ts';
import { NOT_COPIED, say, serviceFor, subName } from './common.ts';
import type { Principal } from '../shared-shapes.ts';
import { TOPUP_COLUMNS, askKeyOf, chargeClientTopUp, chargeTopUp, type TopUpRow } from './topups.ts';
import { subWallet } from './views.ts';

export interface ProviderEvent {
  provider: string;
  paymentAccountId: string;
  accountId: string | null;
  id: string;
  type: string;
  data: Record<string, unknown>;
}

const big = (v: unknown): bigint => {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  return 0n;
};

async function alert(deps: Deps, kind: string, event: ProviderEvent, detail: Record<string, string>): Promise<void> {
  await deps.migrator.query(
    `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at) values ($1, $2, $3, null, $4, $5)`,
    [uuidv7(deps.now()), kind, event.accountId, JSON.stringify({ provider: event.provider, paymentAccount: event.paymentAccountId, event: event.id, type: event.type, ...detail }), new Date(deps.now())],
  );
}

export interface DisputeApplied {
  funded: 'platform' | 'client';
  accountId: string;
  subAccountId: string | null;
  won: boolean;
  refunded?: boolean;
  amount: bigint;
  currency: string;
}

interface Applied {
  applied: boolean;
  dispute: DisputeApplied | null;
}

export async function handleProviderEvent(deps: Deps, event: ProviderEvent): Promise<boolean> {
  return (await applyProviderEvent(deps, event)).applied;
}

async function applyProviderEvent(deps: Deps, event: ProviderEvent): Promise<Applied> {
  const key = `${event.provider}:${event.paymentAccountId}:${event.id}`;
  const seen = await deps.migrator.query('select 1 from wallet.provider_event where event_key = $1', [key]);
  if (seen.rows.length > 0) return { applied: false, dispute: null };
  let done: Applied;
  try {
    done = await apply(deps, event);
  } catch (error) {
    if (!(error instanceof NotYet)) throw error;
    await deps.migrator.query(
      `insert into wallet.waiting_provider_event (event_key, account_id, payment_ref, event, received_at) values ($1, $2, $3, $4, $5) on conflict (event_key) do nothing`,
      [key, event.accountId, error.paymentRef, JSON.stringify(event), new Date(deps.now())],
    );
    return { applied: false, dispute: null };
  }
  await deps.migrator.query(
    `insert into wallet.provider_event (event_key, type, applied, received_at) values ($1, $2, $3, $4) on conflict (event_key) do nothing`,
    [key, event.type, done.applied, new Date(deps.now())],
  );
  return done;
}

export function disputeAttentionKey(subAccountId: string): string {
  return `wallet-dispute:${subAccountId}`;
}

async function disputeAttention(deps: Deps, d: DisputeApplied): Promise<Record<string, unknown> | null> {
  if (d.funded !== 'client' || d.subAccountId === null) return null;
  const sub = d.subAccountId;
  const key = disputeAttentionKey(sub);
  if (d.won) return { attentionResolved: key };
  const wallet = await subWallet(deps.migrator, d.accountId, sub);
  if (!wallet || wallet.available >= 0n) return null;
  const name = await subName(deps.migrator, sub);
  const how = d.refunded ? 'refunded' : 'disputed';
  return {
    attention: {
      key,
      kind: 'wallet-dispute',
      title: `${name}'s Sub-account Wallet is below zero after a ${how} top-up`,
      detail:
        `A client top-up of ${say(d.amount, d.currency)} was ${d.refunded ? 'refunded at your payment provider' : 'disputed'} and taken back, so ${name}'s Sub-account Wallet holds ${say(wallet.available, wallet.currency)} ` +
        `and ${name}'s rebilled sending is paused; your other clients carry on. It resumes once ${name} tops up above zero${d.refunded ? '' : ', or when the dispute is won'}.`,
      about: { kind: 'wallet', id: sub },
      fix: { label: `Top up ${name}'s Sub-account Wallet`, tool: null, input: null, url: walletTopUpPage(sub) },
      right: { module: 'billing', action: 'manage-settings' },
      forAccount: true,
    },
  };
}

async function raiseDisputeAttention(deps: Deps, context: ToolContext, d: DisputeApplied): Promise<void> {
  const data = await disputeAttention(deps, d);
  if (data === null || d.subAccountId === null) return;
  const stands = await deps.migrator.query('select 1 from sub_accounts where account_id = $1 and id = $2 and purged_at is null', [d.accountId, d.subAccountId]);
  if (stands.rows.length === 0) return;
  context.activity.event({ type: 'wallet.dispute.changed', schemaVersion: 1, subAccountId: d.subAccountId, data: { subAccountId: d.subAccountId, won: d.won, ...data } });
}

interface Fund {
  account_id: string;
  sub_account_id: string | null;
  payment_account: string;
  currency: string;
}

async function fundedBy(deps: Deps, paymentRef: string): Promise<Fund | undefined> {
  const funded = await deps.migrator.query<Fund>(
    `select account_id, sub_account_id, coalesce(payment_account, 'platform') as payment_account, currency from wallet.topup where payment_ref = $1 and state = 'posted' limit 1`,
    [paymentRef],
  );
  return funded.rows[0];
}

async function mayStillPost(deps: Deps, accountId: string | null, paymentAccountId: string): Promise<boolean> {
  if (accountId === null) return false;
  const { rows } = await deps.migrator.query(
    `select 1 from wallet.topup where account_id = $1 and state = 'charging'
        and (payment_account::text = $2 or (payment_account is null and (kind = 'topup') = ($2 = 'platform'))) limit 1`,
    [accountId, paymentAccountId],
  );
  return rows.length > 0;
}

class NotYet extends Error {
  readonly paymentRef: string;
  constructor(message: string, paymentRef: string) {
    super(message);
    this.paymentRef = paymentRef;
  }
}

export async function applyWaiting(deps: Deps, paymentRef: string | null): Promise<void> {
  if (paymentRef === null || paymentRef === '') return;
  const { rows } = await deps.migrator.query<{ event_key: string; event: ProviderEvent }>('select event_key, event from wallet.waiting_provider_event where payment_ref = $1 order by received_at', [paymentRef]);
  for (const waiting of rows) {
    await applyProviderEvent(deps, waiting.event);
    await deps.migrator.query('delete from wallet.waiting_provider_event where event_key = $1', [waiting.event_key]);
  }
}

async function take(deps: Deps, event: ProviderEvent, fund: Fund | undefined, paymentRef: string, opId: string, how: { won?: true; refund?: true; dispute?: string }): Promise<Applied> {
  const none: Applied = { applied: false, dispute: null };
  const before = await deps.migrator.query<{ n: number }>('select count(*)::int as n from wallet.transfer where payment_ref = $1', [paymentRef]);
  const matched = await serviceFor(deps).disputeByPayment({ paymentRef, amount: big(event.data['amountMicros']), fee: how.refund ? 0n : big(event.data['feeMicros']), opId, ...how });
  if (matched === 'unmatched' || !fund) return none;
  const after = await deps.migrator.query<{ n: number }>('select count(*)::int as n from wallet.transfer where payment_ref = $1', [paymentRef]);
  if ((after.rows[0]?.n ?? 0) <= (before.rows[0]?.n ?? 0)) return none;
  return {
    applied: true,
    dispute: { funded: matched, accountId: fund.account_id, subAccountId: fund.sub_account_id, won: how.won === true, ...(how.refund ? { refunded: true } : {}), amount: big(event.data['amountMicros']), currency: fund.currency },
  };
}

async function apply(deps: Deps, event: ProviderEvent): Promise<Applied> {
  const none: Applied = { applied: false, dispute: null };
  const paymentRef = typeof event.data['paymentId'] === 'string' ? event.data['paymentId'] : null;
  const w = serviceFor(deps);
  if (event.type === 'dispute.created' || event.type === 'dispute.won') {
    if (paymentRef === null) {
      await alert(deps, 'dispute_without_payment', event, {});
      return none;
    }
    const fund = await fundedBy(deps, paymentRef);
    if (fund && (fund.account_id !== event.accountId || fund.payment_account !== event.paymentAccountId)) {
      await alert(deps, 'dispute_wrong_account', event, { paymentRef });
      return none;
    }
    if (!fund && (await mayStillPost(deps, event.accountId, event.paymentAccountId))) throw new NotYet(`dispute of ${paymentRef} may be of a top-up still charging`, paymentRef);
    if (!fund && event.paymentAccountId !== 'platform') return none;
    const won = event.type === 'dispute.won';
    const disputeId = typeof event.data['disputeId'] === 'string' && event.data['disputeId'] !== '' ? event.data['disputeId'] : null;
    if (disputeId !== null) {
      const dispute = `${event.provider}:${disputeId}`;
      return take(deps, event, fund, paymentRef, won ? disputeWonKey(dispute) : disputeKey(dispute), won ? { won: true, dispute } : { dispute });
    }
    return take(deps, event, fund, paymentRef, `dispute:${event.provider}:${event.id}`, won ? { won: true } : {});
  }
  if (event.type === 'dispute.lost') {
    return none;
  }
  if ((event.type === 'refund.succeeded' || event.type === 'refund.failed') && paymentRef !== null && event.accountId !== null) {
    const refundId = typeof event.data['refundId'] === 'string' ? event.data['refundId'] : null;
    const reference = typeof event.data['reference'] === 'string' ? event.data['reference'] : null;
    const found = await deps.migrator.query<{ op_key: string }>(
      `select op_key from wallet.refund_request where account_id = $1 and payment_ref = $2 and (provider_refund_id = $3 or ask_key = $4) limit 1`,
      [event.accountId, paymentRef, refundId, reference],
    );
    const refund = found.rows[0]?.op_key;
    if (!refund) {
      const fund = await fundedBy(deps, paymentRef);
      const own = fund !== undefined && fund.account_id === event.accountId && fund.payment_account === event.paymentAccountId;
      if (own && event.type === 'refund.succeeded' && reference === null) {
        return take(deps, event, fund, paymentRef, `provider-refund:${event.provider}:${refundId ?? event.id}`, { refund: true });
      }
      if (fund === undefined && event.type === 'refund.succeeded' && reference === null && (await mayStillPost(deps, event.accountId, event.paymentAccountId))) {
        throw new NotYet(`refund of ${paymentRef} may be of a top-up still charging`, paymentRef);
      }
      if (event.paymentAccountId === 'platform' || own) await alert(deps, 'refund_result_unmatched', event, { paymentRef, refundId: refundId ?? '' });
      return none;
    }
    if (event.paymentAccountId !== 'platform') return none;
    try {
      const done = await w.refundResult({
        accountId: event.accountId,
        amount: big(event.data['amountMicros']),
        opId: `refund-result:${event.provider}:${event.id}`,
        paymentRef,
        paid: event.type === 'refund.succeeded',
        refund,
        ...(refundId === null ? {} : { providerRefundId: refundId }),
      });
      return { applied: done === 'applied', dispute: null };
    } catch {
      return none;
    }
  }
  if (event.type === 'payment.succeeded' && paymentRef !== null) return topUpSucceeded(deps, event, paymentRef);
  return none;
}

async function topUpSucceeded(deps: Deps, event: ProviderEvent, paymentRef: string): Promise<Applied> {
  const none: Applied = { applied: false, dispute: null };
  if (event.accountId === null) return none;
  const key = typeof event.data['idempotencyKey'] === 'string' ? event.data['idempotencyKey'] : null;
  const platform = event.paymentAccountId === 'platform';
  const waiting = await deps.migrator.query<TopUpRow & { principal_kind: Principal['kind']; principal_id: string }>(
    `select ${TOPUP_COLUMNS}, principal_kind, principal_id from wallet.topup
      where account_id = $1 and kind = $2 and state = 'charging' and payment_ref is null and ($3::boolean or target_payment_account = $4)
      order by created_at`,
    [event.accountId, platform ? 'topup' : 'client-topup', platform, event.paymentAccountId],
  );
  const row = waiting.rows.find((r) => r.charge_ref === paymentRef || (key !== null && askKeyOf(r) === key));
  if (row === undefined) return none;
  const amount = big(event.data['amountMicros']);
  const currency = typeof event.data['currency'] === 'string' ? event.data['currency'].toUpperCase() : row.currency;
  if (amount !== BigInt(row.amount) + BigInt(row.tax) || currency !== row.currency) {
    await alert(deps, 'topup_payment_mismatch', event, { op: row.op_key, paymentRef, amount: amount.toString(), currency });
    return none;
  }
  const paymentAccount = platform ? 'platform' : event.paymentAccountId;
  const kept = await deps.migrator.query(`update wallet.topup set payment_account = $2, payment_ref = $3 where id = $1 and state = 'charging' and payment_ref is null and attempt = $4`, [
    row.id,
    paymentAccount,
    paymentRef,
    row.attempt,
  ]);
  if ((kept.rowCount ?? 0) === 0) return none;
  const charged: TopUpRow = { ...row, payment_account: paymentAccount, payment_ref: paymentRef };
  const actor: Principal = { kind: row.principal_kind, id: row.principal_id };
  const automatic = row.op_key.startsWith('auto:');
  if (platform) await chargeTopUp(deps, charged, actor, automatic ? 'Automatic Wallet top-up' : 'Wallet top-up');
  else await chargeClientTopUp(deps, charged, actor, automatic ? 'Automatic Sub-account Wallet top-up' : 'Sub-account Wallet top-up');
  const left = await deps.migrator.query(`select 1 from wallet.internal_alert where kind = 'topup_outcome_unknown' and detail ->> 'op' = $1 limit 1`, [row.op_key]);
  if (left.rows.length > 0) await alert(deps, 'topup_posted_on_event', event, { op: row.op_key, paymentRef });
  return { applied: true, dispute: null };
}

const EventInput = z.object({
  provider: z.string().min(1),
  paymentAccountId: z.string().min(1),
  eventId: z.string().min(1),
  type: z.string().min(1),
  data: z.record(z.string(), z.unknown()),
});

export function eventTools(deps: Deps): AnyTool[] {
  const applyEvent = defineTool({
    name: 'wallet.provider-events.apply',
    title: 'Apply a payment provider event to the Wallet',
    description:
      'Applies a verified payment provider event to the Wallet: a dispute of a top-up, a refund of a top-up made at the provider, a refund result of our own payment account, or the payment of a top-up whose answer never came. Only payments.events.receive calls it, inside a signed event; each event applies once.',
    input: EventInput,
    output: z.object({ applied: z.boolean() }),
    scope: 'either',
    tables: ['wallet.provider_event', 'wallet.transfer', 'wallet.balance_row', 'wallet.internal_alert'],
    actionClass: 'compensatable',
    undo: { none: 'A provider event is corrected by a later event, such as a won dispute.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'edit' },
    principals: ['provider'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ provider: 'fake', paymentAccountId: 'platform', eventId: 'evt_example', type: 'dispute.created', data: { paymentId: 'ch_example', amountMicros: 1_000_000 } }],
    handler: async (input, context) => {
      const event: ProviderEvent = {
        provider: input.provider,
        paymentAccountId: input.paymentAccountId,
        accountId: context.tenant.accountId,
        id: input.eventId,
        type: input.type,
        data: input.data,
      };
      const { applied, dispute } = await applyProviderEvent(deps, event);
      if (dispute) await raiseDisputeAttention(deps, context, dispute);
      context.activity.event({
        type: 'wallet.provider-event',
        schemaVersion: 1,
        data: { provider: input.provider, paymentAccountId: input.paymentAccountId, eventId: input.eventId, eventType: input.type, applied },
      });
      return { applied };
    },
  });
  return [applyEvent];
}
