// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { IDEMPOTENCY_WINDOW_MS, ProviderRefusal, askProvider, type FoundCharge } from '@mados/payment-providers';
import { inputKey, readCursor, writeCursor } from '@mados/record-core';
import { defineTool, kept, ToolError, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { type Tx, withTx } from '../db.ts';
import { uuidv7 } from '../ids.ts';
import { applyWaiting } from './events.ts';
import type { Millionths } from '../money.ts';
import type { Principal } from '../shared-shapes.ts';
import { type RefundRequest, type Wallet, WalletRefusal } from '../wallet.ts';
import {
  ASK_AGAIN_MS,
  type BillingCardRef,
  type ClientCardTarget,
  type Deps,
  NOT_COPIED,
  PAYMENT_ACCOUNT_GONE,
  PRINCIPALS,
  USD,
  WITH_OPERATORS,
  dbOf,
  decimalsOf,
  derivedId,
  forbidden,
  invalid,
  money,
  nextMidnight,
  notFound,
  principalOf,
  reach,
  ensurePlatformConnection,
  outcomeUnknown,
  requireOperator,
  say,
  serviceFor,
  liveSubInReach,
  subInReach,
  subName,
  utcDay,
  utcMonth,
  wholeMinor,
} from './common.ts';
import { AccountWalletView, BillingCard, Id, Money, MonthInput, PageInput, Receipt, SubAccountWalletView, TopUp, page } from './shapes.ts';
import { WAITING_BY_HAND, accountWallet, rebillingCurrency, subWallet, subWalletOut } from './views.ts';

const EXAMPLE_ID = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const TOPUP_KIND = 'wallet-topup';
const REFUND_KIND = 'wallet-refund';

const Another = z
  .boolean()
  .optional()
  .describe("true for a second top-up on purpose while another of this Wallet still waits for the card's answer; without it, a new top-up is refused until that one is answered.");

export type TopUpRow = {
  id: string;
  account_id: string;
  sub_account_id: string | null;
  op_key: string;
  kind: 'topup' | 'client-topup';
  amount: string;
  tax: string;
  currency: string;
  state: 'charging' | 'posted' | 'declined';
  payment_account: string | null;
  payment_ref: string | null;
  liability: 'ours' | 'account';
  receipt_id: string | null;
  posted_at: Date | null;
  created_at: Date;
  claimed_at: Date | null;
  target_provider: string | null;
  target_payment_account: string | null;
  target_card_token: string | null;
  charge_ref: string | null;
  attempt: number;
};

export const TOPUP_COLUMNS = `id, account_id, sub_account_id, op_key, kind, amount::text, tax::text, currency, state, payment_account, payment_ref, liability, receipt_id, posted_at, created_at, claimed_at, target_provider, target_payment_account, target_card_token, charge_ref, attempt`;

export function askKeyOf(row: Pick<TopUpRow, 'op_key' | 'attempt'>): string {
  return row.attempt === 0 ? row.op_key : `${RETRY_KEY}${createHash('sha256').update(`${row.op_key}\n${row.attempt}`).digest('hex')}`;
}

const RETRY_KEY = 'wallet-retry:';

const PLATFORM = 'platform';

function topUpOut(row: TopUpRow) {
  const amount = BigInt(row.amount);
  const tax = BigInt(row.tax);
  return {
    id: row.id,
    amount: money(amount, row.currency),
    tax: money(tax, row.currency),
    total: money(amount + tax, row.currency),
    paymentId: row.payment_ref ?? '',
    paymentAccountId: row.payment_account ?? 'platform',
    liability: row.liability,
    receiptId: row.receipt_id ?? '',
    postedAt: (row.posted_at ?? new Date(0)).toISOString(),
  };
}

function checkAmount(amount: { amountMicros: number; currency: string }, currency: string): void {
  if (amount.currency !== currency) throw invalid('amount', `Top-ups here are in ${currency}, not ${amount.currency}.`);
  if (amount.amountMicros <= 0) throw invalid('amount', 'A top-up must be more than zero.');
  if (!wholeMinor(amount.amountMicros, currency)) {
    throw invalid('amount', `A top-up is a whole number of ${decimalsOf(currency) === 0 ? currency : 'cents'}; ${amount.amountMicros} millionths is not.`);
  }
}

const BILLING_CARD_KIND = 'wallet-billing-card';

interface BillingCardRow {
  payment_account_id: string | null;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
  version: string;
}

async function billingCardRow(db: Pick<ClientBase, 'query'>, accountId: string, subAccountId: string): Promise<BillingCardRow | null> {
  const r = await db.query<BillingCardRow>(
    'select payment_account_id, brand, last4, exp_month, exp_year, version::text as version from wallet.billing_card where sub_account_id = $1 and account_id = $2',
    [subAccountId, accountId],
  );
  return r.rows[0] ?? null;
}

function billingCardOut(subAccountId: string, row: BillingCardRow) {
  return { subAccountId, paymentAccountId: row.payment_account_id, card: { brand: row.brand, last4: row.last4, expMonth: row.exp_month, expYear: row.exp_year } };
}

async function billingCardRef(deps: Deps, accountId: string, subAccountId: string): Promise<BillingCardRef | null> {
  const r = await deps.migrator.query<{ provider: string; payment_account_id: string | null; provider_token: string }>(
    'select provider, payment_account_id, provider_token from wallet.billing_card where sub_account_id = $1 and account_id = $2',
    [subAccountId, accountId],
  );
  const row = r.rows[0];
  return row ? { provider: row.provider, paymentAccountId: row.payment_account_id, token: row.provider_token } : null;
}

async function keepSavedCard(deps: Deps, accountId: string, subAccountId: string, saved: BillingCardRef & { brand: string; last4: string; expMonth: number; expYear: number }): Promise<void> {
  await deps.migrator.query(
    `insert into wallet.saved_card (sub_account_id, account_id, payment_account_id, provider, provider_token, brand, last4, exp_month, exp_year, saved_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (sub_account_id, account_id) do update
       set payment_account_id = excluded.payment_account_id, provider = excluded.provider, provider_token = excluded.provider_token, brand = excluded.brand,
           last4 = excluded.last4, exp_month = excluded.exp_month, exp_year = excluded.exp_year, saved_at = excluded.saved_at`,
    [subAccountId, accountId, saved.paymentAccountId, saved.provider, saved.token, saved.brand, saved.last4, saved.expMonth, saved.expYear, new Date(deps.now())],
  );
}

export const NO_CARD = 'no_card';

function declineReason(refusal: ProviderRefusal): string | null {
  return refusal.code === NO_PAYMENT_ACCOUNT ? null : refusal.message;
}

export const topUpEntryId = (topUpId: string): string => derivedId('wallet-topup-entry', topUpId);

export function topUpLine(row: TopUpRow): Parameters<ToolContext['activity']['change']>[0] {
  const out = topUpOut(row);
  return {
    recordKind: TOPUP_KIND,
    recordId: row.id,
    ...(row.sub_account_id === null ? {} : { subAccountId: row.sub_account_id }),
    before: null,
    after: { kind: row.kind, amount: out.amount, tax: out.tax, total: out.total, paymentId: out.paymentId, paymentAccountId: out.paymentAccountId, liability: row.liability, receiptId: out.receiptId },
    versionBefore: null,
    versionAfter: 1,
  };
}

export async function entryLogged(deps: Deps, accountId: string, entryId: string): Promise<boolean> {
  const r = await deps.migrator.query<{ there: boolean }>('select exists (select 1 from activity_log where account_id = $1 and id = $2) as there', [accountId, entryId]);
  return r.rows[0]?.there === true;
}

async function logTopUp(deps: Deps, context: ToolContext, row: TopUpRow): Promise<void> {
  const entryId = topUpEntryId(row.id);
  if (await entryLogged(deps, row.account_id, entryId)) return;
  context.activity.standing(topUpLine(row), entryId);
}

export const refundEntryId = (opKey: string): string => derivedId('wallet-refund-entry', opKey);

export function refundLine(o: { opKey: string; amount: bigint; paymentRef: string; legalReason: string; status: RefundRequest['state'] }): Parameters<ToolContext['activity']['change']>[0] {
  return {
    recordKind: REFUND_KIND,
    recordId: derivedId('wallet-refund', o.opKey),
    before: null,
    after: { amount: money(o.amount, USD), paymentId: o.paymentRef, legalReason: o.legalReason, status: o.status },
    versionBefore: null,
    versionAfter: 1,
  };
}

export interface EntryTenant {
  subAccountId: string | null;
  principal: Principal;
}

export interface ClaimInput {
  opKey: string;
  legacyKey?: string;
  accountId: string;
  subAccountId: string | null;
  kind: 'topup' | 'client-topup';
  amount: Millionths;
  tax: Millionths;
  currency: string;
  liability: 'ours' | 'account';
  actor: Principal;
  entryTenant?: EntryTenant;
  byHand?: true;
  another?: true;
}

export async function claim(deps: Deps, o: ClaimInput, limit: { most: Millionths; what: string; currency: string }): Promise<TopUpRow> {
  return withTx(deps.migrator, (tx) => claimIn(tx, deps, o, limit));
}

export async function claimIn(tx: Tx, deps: Deps, o: ClaimInput, limit: { most: Millionths; what: string; currency: string }): Promise<TopUpRow> {
  const at = deps.now();
  await tx.q(`select pg_advisory_xact_lock(hashtextextended('wallet.topup:' || $1, 0))`, [o.subAccountId ?? o.accountId]);
  let was = (await tx.q<TopUpRow>(`select ${TOPUP_COLUMNS} from wallet.topup where op_key = $1`, [o.opKey]))[0];
  if (was === undefined && o.legacyKey !== undefined) {
    was = (
      await tx.q<TopUpRow>(`select ${TOPUP_COLUMNS} from wallet.topup where op_key = $1 and account_id = $2 and sub_account_id is not distinct from $3`, [o.legacyKey, o.accountId, o.subAccountId])
    )[0];
  }
  if (was !== undefined) sameTopUp(was, o);
  if (was && was.state !== 'declined') return was;
  if (was === undefined && o.byHand === true && o.another !== true) await refuseWhileWaiting(tx, o);
  const used = await tx.one<{ t: string }>(
    `select coalesce(sum(amount), 0)::text as t from wallet.topup
      where account_id = $1 and sub_account_id is not distinct from $2 and kind = $3 and state in ('charging', 'posted') and day = $4::date`,
    [o.accountId, o.subAccountId, o.kind, utcDay(at)],
  );
  if (BigInt(used.t) + o.amount > limit.most) {
    const resets = nextMidnight(at);
    throw new ToolError({
      code: 'quota_exceeded',
      message: `${limit.what} is ${say(limit.most, limit.currency)} a day, and ${say(BigInt(used.t), limit.currency)} is used today, so this top-up would pass the limit. It resets at ${resets.toISOString()} (midnight UTC). To raise it, contact support.`,
      retryAfterSeconds: Math.max(1, Math.ceil((resets.getTime() - at) / 1000)),
    });
  }
  const p = o.actor;
  if (was) {
    const rows = await tx.q<TopUpRow>(
      `update wallet.topup set state = 'charging', day = $2::date, claimed_at = $3, target_provider = null, target_payment_account = null, target_card_token = null, charge_ref = null, attempt = attempt + 1
        where id = $1 and state = 'declined' and attempt = $4 returning ${TOPUP_COLUMNS}`,
      [was.id, utcDay(at), new Date(at), was.attempt],
    );
    return rows[0] ?? (await tx.q<TopUpRow>(`select ${TOPUP_COLUMNS} from wallet.topup where id = $1`, [was.id]))[0] ?? was;
  }
  const rows = await tx.q<TopUpRow>(
    `insert into wallet.topup (id, account_id, sub_account_id, op_key, kind, amount, tax, currency, state, liability, principal_kind, principal_id, day, created_at, claimed_at, entry_tenant)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'charging', $9, $10, $11, $12::date, $13, $13, $14::jsonb) returning ${TOPUP_COLUMNS}`,
    [uuidv7(at), o.accountId, o.subAccountId, o.opKey, o.kind, o.amount.toString(), o.tax.toString(), o.currency, o.liability, p.kind, p.id, utcDay(at), new Date(at), o.entryTenant === undefined ? null : JSON.stringify(o.entryTenant)],
  );
  const row = rows[0];
  if (!row) throw new Error('wallet: the top-up claim wrote no row');
  return row;
}

async function refuseWhileWaiting(tx: Tx, o: ClaimInput): Promise<void> {
  const waiting = (
    await tx.q<{ amount: string; currency: string }>(
      `select amount::text, currency from wallet.topup
        where account_id = $1 and sub_account_id is not distinct from $2 and kind = $3 and ${WAITING_BY_HAND}
        order by created_at limit 1`,
      [o.accountId, o.subAccountId, o.kind],
    )
  )[0];
  if (waiting === undefined) return;
  const check =
    o.kind === 'topup'
      ? "Check on it from the Wallet (wallet.topups.check, with the id wallet.get's topUpsWaiting names): that reads its charge back and never charges the card."
      : "Check on it from the Sub-account Wallet (wallet.client-topups.check, with the id wallet.get's subAccountWallet.topUpsWaiting names): that reads its charge back and never charges the card.";
  throw new ToolError({
    code: 'operation_in_progress',
    message: `A top-up of ${say(BigInt(waiting.amount), waiting.currency)} to this Wallet is still waiting for the card's answer, so this one was not charged. ${check}`,
    next: `To top up ${say(o.amount, o.currency)} as well while it waits, ask again with another: true.`,
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });
}

function sameTopUp(was: TopUpRow, o: ClaimInput): void {
  const same =
    was.account_id === o.accountId.toLowerCase() &&
    was.sub_account_id === (o.subAccountId === null ? null : o.subAccountId.toLowerCase()) &&
    was.kind === o.kind &&
    BigInt(was.amount) === o.amount &&
    was.currency === o.currency;
  if (!same) {
    throw new ToolError({ code: 'operation_conflict', message: 'This operation_id was already used for another top-up: use a new operation_id for this one. Nothing was charged for it.' });
  }
}

export const ASKED_FROM = 'coalesce(claimed_at, created_at)';

export function pastWindow(row: Pick<TopUpRow, 'claimed_at' | 'created_at'>, now: number): boolean {
  return now - (row.claimed_at ?? row.created_at).getTime() > IDEMPOTENCY_WINDOW_MS;
}

type Try = Pick<TopUpRow, 'id' | 'attempt'>;

async function takeTry(deps: Deps, claimed: Try, target: { provider: string | null; paymentAccount: string; card: string | null } | null): Promise<TopUpRow> {
  const r = await deps.migrator.query<TopUpRow>(
    `update wallet.topup
        set target_provider = case when target_payment_account is null then $3 else target_provider end,
            target_card_token = case when target_payment_account is null then $5 else target_card_token end,
            target_payment_account = coalesce(target_payment_account, $4)
      where id = $1 and attempt = $2 and state = 'charging' and ($4::text is not null or target_payment_account is not null)
      returning ${TOPUP_COLUMNS}`,
    [claimed.id, claimed.attempt, target?.provider ?? null, target?.paymentAccount ?? null, target?.card ?? null],
  );
  const row = r.rows[0];
  if (row === undefined) throw superseded();
  return row;
}

const superseded = (): ToolError =>
  new ToolError({
    code: 'operation_in_progress',
    message: 'This top-up was tried again, or answered, since this was read, so nothing is asked of the card for it here: its current try completes it.',
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });

function clientTarget(row: TopUpRow): ClientCardTarget | null {
  const { target_provider: provider, target_payment_account: paymentAccountId, target_card_token: token } = row;
  if (provider === null || paymentAccountId === null || token === null) return null;
  return { provider, paymentAccountId, card: { provider, paymentAccountId, token } };
}

const unanswered = (row: TopUpRow): boolean => row.state === 'charging' && row.payment_ref === null;

async function alertUnknown(deps: Deps, row: TopUpRow, why: string, found: string): Promise<void> {
  await deps.migrator.query(
    `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at)
     select $1::uuid, 'topup_outcome_unknown', $2::uuid, $3::uuid, $4::jsonb, $5::timestamptz
      where not exists (select 1 from wallet.internal_alert a where a.kind = 'topup_outcome_unknown' and a.detail ->> 'op' = $6::text)`,
    [uuidv7(deps.now()), row.account_id, row.sub_account_id, JSON.stringify({ op: row.op_key, amount: row.amount, currency: row.currency, why, found }), new Date(deps.now()), row.op_key],
  );
}

type LookedUp = { taken: string } | { failed: string };

async function lookUp(deps: Deps, row: TopUpRow, find: (() => Promise<FoundCharge | null | undefined>) | null, why: string): Promise<LookedUp> {
  let found: FoundCharge | null | undefined;
  try {
    found = find === null ? undefined : await find();
  } catch (error) {
    throw outcomeUnknown(error);
  }
  if (found?.status === 'succeeded') return { taken: found.id };
  if (found?.status === 'failed') return { failed: found.reason };
  if (found) await keepChargeRef(deps, row, found.id);
  const seen = found === undefined ? 'its provider cannot look it up' : found === null ? 'its provider holds no charge under its key' : 'its provider has it on its way';
  if (pastWindow(row, deps.now())) {
    await alertUnknown(deps, row, why, seen);
    throw new ToolError({
      code: 'operation_in_progress',
      message: `${why}, and ${seen}. Nothing more is charged for it: our team settles it with the payment provider.`,
      retryAfterSeconds: 3_600,
    });
  }
  throw new ToolError({
    code: 'operation_in_progress',
    message: `${why}, and ${seen}. Nothing more is charged for it, and never anywhere else: it completes once its charge is found.`,
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });
}

const PAST_WINDOW = "This top-up's charge is past the payment provider's window for asking again under its key, so it is not asked again";

async function keepChargeRef(deps: Deps, row: Try, chargeRef: string): Promise<void> {
  await deps.migrator.query(`update wallet.topup set charge_ref = $2 where id = $1 and state = 'charging' and payment_ref is null and attempt = $3`, [row.id, chargeRef, row.attempt]);
}

async function notYetTaken(deps: Deps, row: Try, chargeRef: string): Promise<ToolError> {
  await keepChargeRef(deps, row, chargeRef);
  return new ToolError({
    code: 'operation_in_progress',
    message: "The payment provider has this top-up's charge still on its way, so nothing is added yet. Nothing more is charged for it: it is added once the provider says the payment went through.",
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });
}

async function heldUnderKey(find: (() => Promise<FoundCharge | null | undefined>) | null): Promise<FoundCharge | null> {
  if (find === null) return null;
  try {
    return (await find()) ?? null;
  } catch (error) {
    throw outcomeUnknown(error);
  }
}

async function markCharged(deps: Deps, row: Try, paymentAccount: string, paymentRef: string): Promise<void> {
  const kept = await deps.migrator.query(
    `update wallet.topup set payment_account = $3, payment_ref = $4 where id = $1 and attempt = $2 and state = 'charging' and (payment_ref is null or payment_ref = $4)`,
    [row.id, row.attempt, paymentAccount, paymentRef],
  );
  if ((kept.rowCount ?? 0) > 0) return;
  const now = (await deps.migrator.query<{ payment_ref: string | null; op_key: string; account_id: string; sub_account_id: string | null }>('select payment_ref, op_key, account_id, sub_account_id from wallet.topup where id = $1', [row.id])).rows[0];
  if (now?.payment_ref === paymentRef) return;
  await deps.migrator.query(
    `insert into wallet.internal_alert (id, kind, account_id, sub_account_id, detail, created_at) values ($1, 'topup_try_superseded', $2, $3, $4, $5)`,
    [uuidv7(deps.now()), now?.account_id ?? null, now?.sub_account_id ?? null, JSON.stringify({ op: now?.op_key ?? row.id, attempt: row.attempt, paymentRef, paymentAccount }), new Date(deps.now())],
  );
  throw new ToolError({
    code: 'operation_in_progress',
    message: 'This top-up was tried again since this charge was asked, so nothing is added for this answer here: its current try completes it, and our team settles this charge with the provider.',
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });
}

async function markDeclined(deps: Deps, row: Try): Promise<void> {
  await deps.migrator.query(`update wallet.topup set state = 'declined' where id = $1 and state = 'charging' and attempt = $2`, [row.id, row.attempt]);
}

export function refusalText(r: { code: string; reason: string }): string {
  return r.code === NO_CARD ? `${r.reason} Nothing was charged or posted.` : `The card was declined: ${r.reason} Nothing was charged or posted.`;
}

export type Charged = { posted: TopUpRow } | { refused: { code: string; reason: string } };

export async function chargeTopUp(deps: Deps, claimed: TopUpRow, actor: Principal, description: string): Promise<Charged> {
  let row = claimed;
  if (unanswered(row)) {
    const charged = await chargePlatform(deps, row, description);
    if ('refused' in charged) return charged;
    row = charged.row;
  }
  if (row.state === 'charging') {
    const w = serviceFor(deps);
    await w.openAccount({ accountId: row.account_id });
    await w.topUp({ accountId: row.account_id, amount: BigInt(row.amount), opId: row.op_key, paymentRef: row.payment_ref ?? '', actor, paymentAccount: PLATFORM });
    row = await issueReceipt(deps, row.id, null);
  }
  return { posted: row };
}

async function chargePlatform(deps: Deps, claimed: TopUpRow, description: string): Promise<{ row: TopUpRow } | { refused: { code: string; reason: string } }> {
  const pay = deps.platformPayments;
  const { account_id: accountId } = claimed;
  const opKey = askKeyOf(claimed);
  const refuse = async (code: string, reason: string) => {
    await markDeclined(deps, claimed);
    return { refused: { code, reason } };
  };
  const here = claimed.target_provider === null || pay.provider === undefined || claimed.target_provider === pay.provider;
  const findCharge = pay.find?.bind(pay);
  const paymentId = claimed.charge_ref;
  const find = here && findCharge ? () => findCharge({ idempotencyKey: opKey, ...(paymentId === null ? {} : { paymentId }) }) : null;
  const stop = pastWindow(claimed, deps.now())
    ? PAST_WINDOW
    : here
      ? null
      : 'Our own payment account is at another payment provider now than the one this top-up was first charged through, so it is not asked there again';
  let paymentRef: string;
  if (stop !== null) {
    const looked = await lookUp(deps, claimed, find, stop);
    if ('failed' in looked) return refuse('declined', looked.failed);
    paymentRef = looked.taken;
  } else {
    let row = claimed;
    const held = row.target_payment_account === null ? null : await heldUnderKey(find);
    if (held?.status === 'failed') return refuse('declined', held.reason);
    if (held !== null && held.status !== 'succeeded') throw await notYetTaken(deps, claimed, held.id);
    if (held !== null) {
      await markCharged(deps, claimed, PLATFORM, held.id);
      return { row: { ...claimed, payment_account: PLATFORM, payment_ref: held.id } };
    }
    let target: { provider: string | null; paymentAccount: string; card: string | null } | null = null;
    if (row.target_payment_account === null) {
      const card = pay.savedCard ? await pay.savedCard(accountId) : undefined;
      if (card === null) return refuse(NO_CARD, 'There is no card on file: add one in billing, then try again.');
      target = { provider: pay.provider ?? null, paymentAccount: PLATFORM, card: card ?? null };
    }
    row = await takeTry(deps, claimed, target);
    if (!unanswered(row)) return { row };
    if (row.target_provider !== null && pay.provider !== undefined && row.target_provider !== pay.provider) throw superseded();
    const asked = row;
    const savedToken = asked.target_card_token;
    const total = Number(BigInt(asked.amount) + BigInt(asked.tax));
    const currency = asked.currency;
    const answer = await askProvider(() => pay.charge({ amountMicros: total, currency, customer: accountId, description, idempotencyKey: askKeyOf(asked), ...(savedToken === null ? {} : { savedToken }) }));
    if (answer.outcome === 'unknown') throw outcomeUnknown(answer.error);
    if (answer.outcome === 'declined') {
      const { code, message } = answer.refusal;
      return refuse(code, code === NO_CARD ? message : (declineReason(answer.refusal) ?? message));
    }
    if (answer.value.status === 'processing') throw await notYetTaken(deps, claimed, answer.value.id);
    paymentRef = answer.value.id;
  }
  await markCharged(deps, claimed, PLATFORM, paymentRef);
  return { row: { ...claimed, payment_account: PLATFORM, payment_ref: paymentRef } };
}

export const NO_PAYMENT_ACCOUNT = 'no_payment_account';

export async function clientTopUpLimit(deps: Deps, accountId: string, subAccountId: string, currency: string): Promise<{ most: Millionths; what: string; currency: string }> {
  const cap = await deps.migrator.query<{ per_day: string | null }>(`select client_topups_per_day::text as per_day from wallet.cap where sub_account_id = $1 and account_id = $2`, [subAccountId, accountId]);
  const perDay = cap.rows[0]?.per_day;
  return { most: perDay === null || perDay === undefined ? deps.limits.clientTopUpDaily : BigInt(perDay), what: 'The daily limit for client top-ups', currency };
}

const NO_ACCOUNT_WORDS = "This Sub-account's Brand has no Payment account to take the top-up through yet.";

export async function chargeClientTopUp(deps: Deps, claimed: TopUpRow, actor: Principal, description: string): Promise<Charged> {
  let row = claimed;
  const subAccountId = row.sub_account_id;
  if (subAccountId === null) throw new Error('wallet: a client top-up names its Sub-account');
  if (unanswered(row)) {
    const charged = await chargeClient(deps, row, subAccountId, description);
    if ('refused' in charged) return charged;
    row = charged.row;
  }
  if (row.state === 'charging') {
    await serviceFor(deps).clientTopUp({ subAccountId, accountId: row.account_id, amount: BigInt(row.amount), opId: row.op_key, paymentRef: row.payment_ref ?? '', actor });
    const brand = await deps.migrator.query<{ brand_id: string }>('select brand_id from sub_accounts where id = $1', [subAccountId]);
    row = await issueReceipt(deps, row.id, brand.rows[0]?.brand_id ?? null);
  }
  return { posted: row };
}

async function chargeClient(deps: Deps, claimed: TopUpRow, subAccountId: string, description: string): Promise<{ row: TopUpRow } | { refused: { code: string; reason: string } }> {
  const cards = deps.clientCards;
  const { account_id: accountId } = claimed;
  const opKey = askKeyOf(claimed);
  const refuse = async (code: string, reason: string) => {
    await markDeclined(deps, claimed);
    return { refused: { code, reason } };
  };
  const paid = async (paymentAccount: string, paymentRef: string) => {
    await markCharged(deps, claimed, paymentAccount, paymentRef);
    return { row: { ...claimed, payment_account: paymentAccount, payment_ref: paymentRef } };
  };
  const paymentId = claimed.charge_ref;
  const findAt = (target: ClientCardTarget | null): (() => Promise<FoundCharge | null | undefined>) | null => {
    if (cards === null || target === null) return null;
    const at = { cards, target };
    return () => at.cards.find({ accountId, target: at.target, opKey, ...(paymentId === null ? {} : { paymentId }) });
  };
  const taken = async (looked: LookedUp, target: ClientCardTarget | null) => {
    if ('failed' in looked) return refuse('declined', looked.failed);
    if (target === null) throw new Error('wallet: a client top-up found charged has no target');
    return paid(target.paymentAccountId, looked.taken);
  };
  let row = claimed;
  const before = clientTarget(row);
  const askedBefore = before !== null;
  if (pastWindow(row, deps.now())) return taken(await lookUp(deps, row, findAt(before), PAST_WINDOW), before);
  let chosen: ClientCardTarget | null = null;
  if (before === null) {
    if (!cards) return refuse(NO_PAYMENT_ACCOUNT, NO_ACCOUNT_WORDS);
    const card = await billingCardRef(deps, accountId, subAccountId);
    if (card === null) return refuse(NO_CARD, `${await subName(deps.migrator, subAccountId)} has no card on file to top up with: add a card (wallet.billing-card.set), then try again.`);
    try {
      chosen = await cards.target({ accountId, subAccountId, card });
    } catch (error) {
      if (!(error instanceof ProviderRefusal)) throw error;
      return refuse(error.code, error.code === NO_PAYMENT_ACCOUNT ? error.message || NO_ACCOUNT_WORDS : error.message);
    }
  }
  if (cards === null) return taken(await lookUp(deps, row, null, "This top-up's Payment account cannot be reached here now, so it is not asked again"), before);
  const ask = cards;
  const held = askedBefore ? await heldUnderKey(findAt(before)) : null;
  if (held?.status === 'failed') return refuse('declined', held.reason);
  if (held !== null && held.status !== 'succeeded') throw await notYetTaken(deps, claimed, held.id);
  if (held !== null && before !== null) return paid(before.paymentAccountId, held.id);
  row = await takeTry(deps, claimed, chosen === null ? null : { provider: chosen.provider, paymentAccount: chosen.paymentAccountId, card: chosen.card.token });
  if (!unanswered(row)) return { row };
  const fixed = clientTarget(row);
  if (fixed === null) throw new Error('wallet: a client top-up kept no target');
  const asked = row;
  const amount = { amountMicros: Number(BigInt(asked.amount) + BigInt(asked.tax)), currency: asked.currency };
  const answer = await askProvider(() => ask.charge({ accountId, subAccountId, card: fixed.card, amount, description, opKey: askKeyOf(asked), target: fixed }));
  if (answer.outcome === 'unknown') throw outcomeUnknown(answer.error);
  if (answer.outcome === 'declined') {
    const { code, message } = answer.refusal;
    if (code === PAYMENT_ACCOUNT_GONE) return taken(await lookUp(deps, row, findAt(fixed), message.replace(/\.$/, '')), fixed);
    if (code === NO_PAYMENT_ACCOUNT) return refuse(code, message || NO_ACCOUNT_WORDS);
    return refuse(code, code === NO_CARD ? message : (declineReason(answer.refusal) ?? message));
  }
  if (answer.value.status === 'processing') throw await notYetTaken(deps, claimed, answer.value.providerPaymentId);
  return paid(answer.value.paymentAccountId, answer.value.providerPaymentId);
}

async function issueReceipt(deps: Deps, id: string, brandId: string | null): Promise<TopUpRow> {
  const at = new Date(deps.now());
  return withTx(deps.migrator, async (tx) => {
    const row = await tx.one<TopUpRow>(`select ${TOPUP_COLUMNS} from wallet.topup where id = $1 for update`, [id]);
    if (row.state === 'posted') return row;
    const receiptId = derivedId('wallet-receipt', id);
    await tx.q(
      `insert into wallet.receipt (id, account_id, sub_account_id, kind, amount, tax, currency, topup_id, brand_id, issued_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (id) do nothing`,
      [receiptId, row.account_id, row.sub_account_id, row.kind, row.amount, row.tax, row.currency, id, brandId, at],
    );
    return tx.one<TopUpRow>(`update wallet.topup set state = 'posted', receipt_id = $2, posted_at = $3, entry_owed = entry_tenant is not null where id = $1 returning ${TOPUP_COLUMNS}`, [id, receiptId, at]);
  }).then(async (posted) => {
    await applyWaiting(deps, posted.payment_ref);
    return posted;
  });
}

function receiptOut(r: { id: string; kind: 'topup' | 'client-topup'; amount: string; tax: string; currency: string; topup_id: string; brand_id: string | null; file_id: string | null; issued_at: Date }) {
  return {
    id: r.id,
    kind: r.kind,
    amount: money(r.amount, r.currency),
    tax: money(r.tax, r.currency),
    issuedAt: r.issued_at.toISOString(),
    topUpId: r.topup_id,
    month: null,
    brandId: r.brand_id,
    fileId: r.file_id,
  };
}

const WALLET_WAITS = 'workflows.wallet-waits.retry';

async function fundedWaits(context: ToolContext): Promise<void> {
  await context.tools.call(WALLET_WAITS, {});
}

export async function askRefund(deps: Deps, w: Wallet, r: RefundRequest): Promise<RefundRequest['state']> {
  const refund = deps.platformPayments.refund?.bind(deps.platformPayments);
  const key = r.askKey;
  if (!refund || key === null) return 'requested';
  const find = deps.platformPayments.findRefund?.bind(deps.platformPayments);
  if (find) {
    let found: Awaited<ReturnType<typeof find>>;
    try {
      found = await find(r.paymentRef, key);
    } catch {
      await w.refundAsked(r.opKey);
      return 'requested';
    }
    if (found !== null) {
      await w.refundAsked(r.opKey);
      if (found.status === 'pending') {
        await w.refundPending(r.opKey, found.id);
        return 'requested';
      }
      return applyRefundAnswer(w, r, found.status === 'succeeded', found.id);
    }
  }
  if (r.providerRefundId !== null) return 'requested';
  await w.refundAsked(r.opKey);
  const answer = await askProvider(() => refund(r.paymentRef, Number(r.amount), key));
  if (answer.outcome === 'unknown') return 'requested';
  if (answer.outcome === 'done' && answer.value.status === 'pending') {
    await w.refundPending(r.opKey, answer.value.id);
    return 'requested';
  }
  return applyRefundAnswer(w, r, answer.outcome === 'done', answer.outcome === 'done' ? answer.value.id : null);
}

async function applyRefundAnswer(w: Wallet, r: RefundRequest, paid: boolean, providerRefundId: string | null): Promise<RefundRequest['state']> {
  try {
    await w.refundResult({
      accountId: r.accountId,
      amount: r.amount,
      opId: `${r.opKey}:${paid ? 'paid' : 'failed'}`,
      paymentRef: r.paymentRef,
      paid,
      refund: r.opKey,
      ...(providerRefundId === null ? {} : { providerRefundId }),
    });
  } catch (error) {
    if (!(error instanceof WalletRefusal)) throw error;
  }
  return (await w.refundRequest(r.opKey))?.state ?? 'requested';
}

type Checked = { state: 'posted'; row: TopUpRow } | { state: 'declined' | 'waiting'; row: TopUpRow; why: string };

function lookupOf(deps: Deps, row: TopUpRow): { find: () => Promise<FoundCharge | null | undefined>; paymentAccount: string } | string {
  const notAsked = "Its charge has not been asked of the card yet: the Wallet asks it within a minute, and nothing is charged by checking on it.";
  const cannot = "Its charge cannot be looked up here now: our team settles it with the payment provider, and nothing more is charged for it.";
  const byId = row.charge_ref === null ? {} : { paymentId: row.charge_ref };
  if (row.kind === 'topup') {
    if (row.target_payment_account === null) return notAsked;
    const pay = deps.platformPayments;
    const find = pay.find?.bind(pay);
    const here = row.target_provider === null || pay.provider === undefined || row.target_provider === pay.provider;
    if (!here || find === undefined) return cannot;
    return { find: () => find({ idempotencyKey: askKeyOf(row), ...byId }), paymentAccount: PLATFORM };
  }
  const target = clientTarget(row);
  if (target === null) return notAsked;
  const cards = deps.clientCards;
  if (cards === null) return cannot;
  return { find: () => cards.find({ accountId: row.account_id, target, opKey: askKeyOf(row), ...byId }), paymentAccount: target.paymentAccountId };
}

export async function checkTopUp(deps: Deps, claimed: TopUpRow, actor: Principal): Promise<Checked> {
  let row = claimed;
  if (row.state === 'declined') return { state: 'declined', row, why: 'The card was declined, so nothing was charged or added.' };
  if (row.state === 'charging' && row.payment_ref === null) {
    const lookup = lookupOf(deps, row);
    if (typeof lookup === 'string') return { state: 'waiting', row, why: lookup };
    let found: FoundCharge | null | undefined;
    try {
      found = await lookup.find();
    } catch {
      return { state: 'waiting', row, why: 'The payment provider gave no answer to the lookup: check again in a minute. Nothing more is charged for it.' };
    }
    if (found?.status === 'failed') {
      await markDeclined(deps, row);
      return { state: 'declined', row, why: `The card was declined: ${found.reason} Nothing was charged or added.` };
    }
    if (found?.status !== 'succeeded') {
      if (found) await keepChargeRef(deps, row, found.id);
      const seen = found === undefined || found === null ? 'the payment provider holds no charge under its key yet' : 'the payment provider has its charge still on its way';
      return { state: 'waiting', row, why: `It is still waiting: ${seen}. Nothing more is charged for it; it is added once the charge is found taken.` };
    }
    await markCharged(deps, row, lookup.paymentAccount, found.id);
    row = { ...row, payment_account: lookup.paymentAccount, payment_ref: found.id };
  }
  if (row.state === 'charging') {
    const posted = row.kind === 'topup' ? await chargeTopUp(deps, row, actor, 'Wallet top-up') : await chargeClientTopUp(deps, row, actor, 'Sub-account Wallet top-up');
    if ('refused' in posted) return { state: 'declined', row, why: refusalText(posted.refused) };
    row = posted.posted;
  }
  return { state: 'posted', row };
}

async function byHandTopUp(deps: Deps, accountId: string, id: string, kind: TopUpRow['kind']): Promise<TopUpRow | undefined> {
  const r = await deps.migrator.query<TopUpRow>(`select ${TOPUP_COLUMNS} from wallet.topup where id = $1 and account_id = $2 and kind = $3 and op_key not like 'auto:%'`, [id, accountId, kind]);
  return r.rows[0];
}

const CheckedTopUp = z.object({
  id: Id,
  state: z.enum(['waiting', 'posted', 'declined']),
  amount: Money,
  why: z.string().nullable().describe('Why it still waits, or was declined; null once posted.'),
});

export function topUpTools(deps: Deps): AnyTool[] {
  const answerCheck = async (context: ToolContext, row: TopUpRow): Promise<z.input<typeof CheckedTopUp>> => {
    const checked = await checkTopUp(deps, row, principalOf(context));
    if (checked.state === 'posted') {
      await logTopUp(deps, context, checked.row);
      if (context.activity.recorded) await fundedWaits(context);
    }
    if (!context.activity.recorded) context.activity.keep();
    return { id: row.id, state: checked.state, amount: money(row.amount, row.currency), why: checked.state === 'posted' ? null : checked.why };
  };

  const topUp = defineTool({
    name: 'wallet.topups.create',
    title: 'Top up the Wallet',
    description:
      "Tops up the Account Wallet from the Account's card on file, through our own payment account, in US dollars and whole cents. Top-ups are final. Pass an operation_id and reuse it on retry, so a lost reply never charges twice. While a top-up by hand still waits for the card's answer (wallet.get's topUpsWaiting), a new top-up is refused: check on the waiting one with wallet.topups.check, which never charges, or pass another: true for a second top-up on purpose.",
    input: z.object({ amount: Money, another: Another }),
    output: z.object({ topUp: TopUp, wallet: AccountWalletView }),
    scope: 'account',
    fromSubAccount: "Only the Account's Owners and Admins top up the Account Wallet, from Account scope; a client tops up its Sub-account Wallet with wallet.client-topups.create.",
    tables: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'],
    stands: { kind: TOPUP_KIND, keeps: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'] },
    actionClass: 'irreversible',
    undo: { none: 'Top-ups are final: Wallet money is never refunded.' },
    caps: {},
    spends: { estimate: (input) => ({ amountMicros: Math.max(0, input.amount.amountMicros), currency: input.amount.currency, description: 'A Wallet top-up charged to the card on file' }) },
    permission: { module: 'billing', action: 'create' },
    principals: PRINCIPALS,
    includes: [WALLET_WAITS],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ amount: { amountMicros: 50_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      await ensurePlatformConnection(deps, context);
      const { accountId } = context.tenant;
      checkAmount(input.amount, USD);
      const amount = BigInt(input.amount.amountMicros);
      const tax = (amount * BigInt(deps.limits.topUpTaxBps)) / 10_000n / 10_000n * 10_000n;
      const opKey = `topup:${accountId}:${context.operationId ?? uuidv7()}`;
      await context.costs({ amountMicros: Number(amount + tax), currency: USD, description: 'A Wallet top-up charged to the card on file' });
      const w = serviceFor(deps);
      await w.openAccount({ accountId });
      const claimed = await claim(
        deps,
        { opKey, accountId, subAccountId: null, kind: 'topup', amount, tax, currency: USD, liability: 'ours', actor: principalOf(context), entryTenant: { subAccountId: context.tenant.subAccountId, principal: context.tenant.principal }, byHand: true, ...(input.another === true ? { another: true as const } : {}) },
        { most: deps.limits.topUpDaily, what: "This Account's top-up limit", currency: USD },
      );
      const charged = await chargeTopUp(deps, claimed, principalOf(context), 'Wallet top-up');
      if ('refused' in charged) throw invalid('amount', refusalText(charged.refused));
      const row = charged.posted;
      await logTopUp(deps, context, row);
      await fundedWaits(context);
      if (!context.activity.recorded) context.activity.keep();
      return { topUp: topUpOut(row), wallet: await accountWallet(deps, dbOf(context), accountId, await reach(context)) };
    },
  });

  const clientTopUp = defineTool({
    name: 'wallet.client-topups.create',
    title: 'Top up a Sub-account Wallet',
    description:
      "A client funds its Sub-account Wallet through the Payment account its Brand sells through, in the Account's rebilling currency and whole minor units. The money is the Account's liability, not ours, and the receipt comes from the Brand. While a top-up by hand of that Wallet still waits for the card's answer (wallet.get's subAccountWallet.topUpsWaiting), a new top-up is refused: check on the waiting one with wallet.client-topups.check, which never charges, or pass another: true for a second top-up on purpose.",
    input: z.object({ subAccountId: Id, amount: Money, another: Another }),
    output: z.object({ topUp: TopUp, subAccountWallet: SubAccountWalletView, receipt: Receipt }),
    scope: 'either',
    tables: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'],
    stands: { kind: TOPUP_KIND, keeps: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'] },
    actionClass: 'irreversible',
    undo: { none: 'Top-ups are final.' },
    caps: {},
    spends: { estimate: (input) => ({ amountMicros: Math.max(0, input.amount.amountMicros), currency: input.amount.currency, description: 'A Sub-account Wallet top-up' }), named: () => true },
    permission: { module: 'billing', action: 'create' },
    principals: PRINCIPALS,
    includes: [WALLET_WAITS],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ subAccountId: EXAMPLE_ID, amount: { amountMicros: 50_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      await liveSubInReach(context, input.subAccountId);
      const { accountId } = context.tenant;
      await serviceFor(deps).ensureRebilledWallet(accountId, input.subAccountId);
      const wallet = await subWallet(deps.migrator, accountId, input.subAccountId);
      const currency = (await rebillingCurrency(deps.migrator, accountId)) ?? wallet?.currency ?? null;
      if (!wallet || currency === null) {
        const name = await subName(deps.migrator, input.subAccountId);
        throw invalid('subAccountId', `${name} has no Sub-account Wallet to top up: the Account does not rebill ${name}.`);
      }
      checkAmount(input.amount, wallet.currency);
      const amount = BigInt(input.amount.amountMicros);
      const operation = context.operationId ?? uuidv7();
      const opKey = `client-topup:${accountId}:${input.subAccountId}:${operation}`;
      const legacyKey = `client-topup:${input.subAccountId}:${operation}`;
      await context.costs({ amountMicros: input.amount.amountMicros, currency: wallet.currency, description: 'A Sub-account Wallet top-up' });
      let row = await claim(
        deps,
        { opKey, legacyKey, accountId, subAccountId: input.subAccountId, kind: 'client-topup', amount, tax: 0n, currency: wallet.currency, liability: 'account', actor: principalOf(context), entryTenant: { subAccountId: context.tenant.subAccountId, principal: context.tenant.principal }, byHand: true, ...(input.another === true ? { another: true as const } : {}) },
        await clientTopUpLimit(deps, accountId, input.subAccountId, wallet.currency),
      );
      let charged: Charged;
      try {
        charged = await chargeClientTopUp(deps, row, principalOf(context), 'Sub-account Wallet top-up');
      } catch (error) {
        if (error instanceof WalletRefusal) throw invalid('subAccountId', error.message);
        throw error;
      }
      if ('refused' in charged) {
        const r = charged.refused;
        throw r.code === NO_PAYMENT_ACCOUNT ? invalid('subAccountId', r.reason) : invalid('amount', refusalText(r));
      }
      row = charged.posted;
      await logTopUp(deps, context, row);
      await fundedWaits(context);
      if (!context.activity.recorded) context.activity.keep();
      const receipt = await deps.migrator.query<Parameters<typeof receiptOut>[0]>(
        `select id, kind, amount::text, tax::text, currency, topup_id, brand_id, file_id, issued_at from wallet.receipt
          where topup_id = $1 and account_id = $2 and sub_account_id = $3`,
        [row.id, accountId, row.sub_account_id],
      );
      const r = receipt.rows[0];
      if (!r) throw new Error('wallet: a posted client top-up has no receipt');
      const after = await subWallet(deps.migrator, accountId, input.subAccountId);
      if (!after) throw notFound();
      return { topUp: topUpOut(row), subAccountWallet: subWalletOut(after), receipt: receiptOut(r) };
    },
  });

  const checkTopUpTool = defineTool({
    name: 'wallet.topups.check',
    title: 'Check on a waiting top-up',
    description:
      "Checks on an Account Wallet top-up still waiting for the card's answer (wallet.get's topUpsWaiting names each by id): reads its charge back from the payment provider by its key, adds it to the Wallet once found taken, or marks it declined once found failed. It never charges the card, whatever it finds; one still on its way stays waiting, saying why. Answers the top-up's state: waiting, posted or declined.",
    input: z.object({ id: Id }),
    output: CheckedTopUp,
    scope: 'account',
    fromSubAccount: "Only the Account's Owners and Admins check on the Account Wallet's top-ups, from Account scope; a client checks on its own with wallet.client-topups.check.",
    tables: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'],
    stands: { kind: TOPUP_KIND, keeps: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'] },
    actionClass: 'irreversible',
    undo: { none: 'It only adds money the card already paid; top-ups are final.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'create' },
    principals: PRINCIPALS,
    includes: [WALLET_WAITS],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await byHandTopUp(deps, context.tenant.accountId, input.id, 'topup');
      if (!row) throw notFound();
      return answerCheck(context, row);
    },
  });

  const checkClientTopUpTool = defineTool({
    name: 'wallet.client-topups.check',
    title: 'Check on a waiting Sub-account Wallet top-up',
    description:
      "Checks on a Sub-account Wallet top-up still waiting for the card's answer (wallet.get's subAccountWallet.topUpsWaiting names each by id): reads its charge back from the Payment account it was charged through by its key, adds it to the Sub-account Wallet once found taken, or marks it declined once found failed. It never charges the card, whatever it finds; one still on its way stays waiting, saying why. Answers the top-up's state: waiting, posted or declined.",
    input: z.object({ id: Id }),
    output: CheckedTopUp,
    scope: 'either',
    tables: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'],
    stands: { kind: TOPUP_KIND, keeps: ['wallet.topup', 'wallet.receipt', 'wallet.transfer', 'wallet.balance_row'] },
    actionClass: 'irreversible',
    undo: { none: 'It only adds money the card already paid; top-ups are final.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'create' },
    principals: PRINCIPALS,
    includes: [WALLET_WAITS],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await byHandTopUp(deps, context.tenant.accountId, input.id, 'client-topup');
      if (!row || row.sub_account_id === null) throw notFound();
      await subInReach(context, row.sub_account_id);
      const live = await dbOf(context).query<{ live: boolean }>('SELECT tenancy.sub_account_live($1, $2) AS live', [context.tenant.accountId, row.sub_account_id]);
      if (live.rows[0]?.live !== true) throw invalid('id', "That top-up's Sub-account is in the trash: nothing of its Wallet is changed until it is restored.");
      return answerCheck(context, row);
    },
  });

  const billingCard = defineTool({
    name: 'wallet.billing-card.set',
    title: "Set a Sub-account's billing card",
    description:
      "Saves the card a client's Sub-account Wallet top-ups charge, at the Payment account the Sub-account's Brand sells through, from a token of that provider's hosted card fields (the card number never reaches us). We keep only the provider's reference, the brand, last four digits and expiry. The Sub-account's Owners and Admins set it, and Account staff whose Role manages billing settings. A card the provider refuses changes nothing. When the card's bank asks for its own check (3D Secure), nothing changes yet: `check` is its page, to show in a frame (it answers the CARD_FIELDS_CHECKED message), with the card on file as it is (none: null), and setting the same token again once it passed saves the card.",
    input: z.object({ subAccountId: Id, token: z.string().min(1) }),
    output: BillingCard.extend({ card: BillingCard.shape.card.nullable(), check: z.object({ url: z.string() }).optional() }),
    scope: 'either',
    tables: ['wallet.billing_card'],
    actionClass: 'compensatable',
    undo: { none: 'A card on file is replaced by setting another.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: { kind: 'keys-permissions-payments' },
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ subAccountId: EXAMPLE_ID, token: 'fake_pm_visa_4242' }],
    handler: async (input, context) => {
      await liveSubInReach(context, input.subAccountId);
      const { accountId } = context.tenant;
      const noAccount = "This Sub-account's Brand has no Payment account to save a card with yet.";
      if (!deps.clientCards) throw invalid('subAccountId', noAccount);
      let saved: Awaited<ReturnType<NonNullable<Deps['clientCards']>['save']>>;
      try {
        saved = await deps.clientCards.save({ accountId, subAccountId: input.subAccountId, token: input.token });
      } catch (error) {
        if (!(error instanceof ProviderRefusal)) throw error;
        if (error.code === 'no_payment_account') throw invalid('subAccountId', error.message);
        throw invalid('token', `The provider refused the card: ${error.message}`);
      }
      if ('check' in saved) {
        const now = await billingCardRow(dbOf(context), accountId, input.subAccountId);
        return kept(context, { ...(now ? billingCardOut(input.subAccountId, now) : { subAccountId: input.subAccountId, paymentAccountId: null, card: null }), check: saved.check });
      }
      if (saved.paymentAccountId === null) throw invalid('subAccountId', noAccount);
      await keepSavedCard(deps, accountId, input.subAccountId, saved);
      const db = dbOf(context);
      const before = await billingCardRow(db, accountId, input.subAccountId);
      let version: number;
      try {
        const r = await db.query<{ v: string }>('select wallet.billing_card_set($1)::text as v', [input.subAccountId]);
        version = Number(r.rows[0]?.v ?? 0);
      } catch (error) {
        await deps.migrator.query('delete from wallet.saved_card where sub_account_id = $1 and account_id = $2', [input.subAccountId, accountId]);
        const code = (error as { code?: unknown }).code;
        if (code === '42501') throw forbidden("Only the Sub-account's Owners and Admins, or Account staff who manage billing settings, set its card.");
        if (code === 'P0002') throw invalid('token', "The card was saved at another Payment account than the one this Sub-account's Brand sells through now: add the card again.");
        throw error;
      }
      const after = await billingCardRow(db, accountId, input.subAccountId);
      if (!after) throw notFound();
      const out = billingCardOut(input.subAccountId, after);
      if (before && Number(before.version) === version) return kept(context, out);
      context.activity.change({
        recordKind: BILLING_CARD_KIND,
        recordId: derivedId('wallet-billing-card', input.subAccountId),
        subAccountId: input.subAccountId,
        before: before ? billingCardOut(input.subAccountId, before) : null,
        after: out,
        versionBefore: before ? Number(before.version) : null,
        versionAfter: version,
      });
      return out;
    },
  });

  const billingCardGet = defineTool({
    name: 'wallet.billing-card.get',
    title: "Read a Sub-account's billing card",
    description:
      "Use this to see the card a client's Sub-account Wallet top-ups charge. It answers the card as wallet.billing-card.set saved it: its brand, last four digits and expiry, and the Payment account it was saved at; card is null when none is on file. Never the provider's reference. Change it with wallet.billing-card.set, from a token of the card fields payments.card-fields.get opens for the Sub-account.",
    input: z.object({ subAccountId: Id }),
    output: BillingCard.extend({ card: BillingCard.shape.card.nullable() }),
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
      const row = await billingCardRow(dbOf(context), context.tenant.accountId, input.subAccountId);
      return row ? billingCardOut(input.subAccountId, row) : { subAccountId: input.subAccountId, paymentAccountId: null, card: null };
    },
  });

  const receipts = defineTool({
    name: 'wallet.receipts.list',
    title: 'List Wallet receipts',
    description:
      "Receipts for top-ups, and a statement of Wallet charges for each month with charges or a top-up, the current month's included and kept up to date as charges post; a month where nothing happened has none. Account staff see the Account's; Sub-account staff see their own Sub-account Wallet's.",
    input: PageInput.extend({ kind: z.enum(['topup', 'client-topup', 'statement']).optional(), month: MonthInput.optional() }),
    output: page('receipts', Receipt),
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
    examples: [{}],
    handler: async (input, context) => {
      const { accountId, subAccountId: scope } = context.tenant;
      const subs = scope === null ? await reach(context) : [scope];
      const items: z.input<typeof Receipt>[] = [];
      if (input.kind !== 'statement') {
        const r = await deps.migrator.query<Parameters<typeof receiptOut>[0]>(
          `select id, kind, amount::text, tax::text, currency, topup_id, brand_id, file_id, issued_at from wallet.receipt
            where account_id = $1 and (($2::boolean and sub_account_id is null) or sub_account_id = any($3::uuid[]))
              and ($4::text is null or kind = $4) and ($5::text is null or to_char(issued_at at time zone 'UTC', 'YYYY-MM') = $5)`,
          [accountId, scope === null, subs, input.kind ?? null, input.month ?? null],
        );
        for (const item of r.rows.map(receiptOut)) items.push(item);
      }
      if (input.kind === undefined || input.kind === 'statement') {
        const ledgerFilter = scope === null ? `l.ledger = 'USD'` : `l.ledger <> 'USD' and l.sub_account_id = $3`;
        const r = await deps.migrator.query<{ month: string; ledger: string; total: string }>(
          `select to_char(l.applied_at at time zone 'UTC', 'YYYY-MM') as month, l.ledger, sum(case when l.kind = 'credit' then -l.amount else l.amount end)::text as total
             from wallet.line l
            where l.account_id = $1 and l.kind in ('settle', 'charge', 'credit') and l.sub_account_id = any($2::uuid[]) and ${ledgerFilter}
            group by 1, 2`,
          scope === null ? [accountId, subs] : [accountId, subs, scope],
        );
        const now = deps.now();
        const current = utcMonth(now);
        const byMonth = new Map<string, { total: bigint; currency: string }>();
        for (const x of r.rows) {
          const currency = x.ledger === USD ? USD : x.ledger.slice(x.ledger.lastIndexOf('-') + 1);
          const prev = byMonth.get(x.month);
          byMonth.set(x.month, { total: (prev?.total ?? 0n) + BigInt(x.total), currency });
        }
        if (!byMonth.has(current) && scope !== null) await serviceFor(deps).ensureRebilledWallet(accountId, scope);
        const toppedUp = await deps.migrator.query<{ month: string }>(
          `select distinct to_char(issued_at at time zone 'UTC', 'YYYY-MM') as month from wallet.receipt
            where account_id = $1 and (($2::boolean and sub_account_id is null) or sub_account_id = $3::uuid)`,
          [accountId, scope === null, scope],
        );
        const quiet = toppedUp.rows.map((r) => r.month).filter((month) => !byMonth.has(month));
        if (quiet.length > 0) {
          const own = scope === null ? null : await subWallet(deps.migrator, accountId, scope);
          if (scope === null || own) for (const month of quiet) byMonth.set(month, { total: 0n, currency: scope === null ? USD : own?.currency ?? USD });
        }
        for (const [month, s] of byMonth) {
          if (input.month !== undefined && input.month !== month) continue;
          const [y, m] = month.split('-').map(Number);
          const end = new Date(Date.UTC(y ?? 1970, m ?? 1, 1));
          items.push({
            id: derivedId('wallet-statement', accountId, scope ?? 'account', month),
            kind: 'statement',
            amount: money(s.total, s.currency),
            tax: money(0n, s.currency),
            issuedAt: (month === current ? new Date(now) : end).toISOString(),
            topUpId: null,
            month,
            brandId: null,
            fileId: null,
          });
        }
      }
      items.sort((a, b) => (a.issuedAt < b.issuedAt ? 1 : a.issuedAt > b.issuedAt ? -1 : a.id < b.id ? 1 : -1));
      const key = inputKey('wallet.receipts.list', input);
      const from = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const limit = input.limit ?? 50;
      const slice = items.slice(from, from + limit);
      return { receipts: slice, cursor: from + limit < items.length ? writeCursor(from + limit, key) : null };
    },
  });

  const refundRequest = defineTool({
    name: 'wallet.refunds.request',
    title: 'Ask for a Wallet refund',
    description: 'Always refused: top-ups are final, and no User, App or agent can ask for Wallet money back.',
    input: z.object({ amount: Money.optional(), reason: z.string().optional() }),
    output: z.object({ refunded: z.literal(false) }),
    scope: 'either',
    tables: ['wallet.transfer'],
    actionClass: 'irreversible',
    undo: { none: 'Nothing is ever done.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'refund' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    refusesByContract: { code: 'forbidden' },
    handler: () =>
      Promise.reject(
        new ToolError({ code: 'forbidden', message: 'Top-ups are final: Wallet money is not refunded, and nothing was changed.', next: 'Keep the balance for later usage; a refund the law requires is made by our staff.' }),
      ),
  });

  const transfer = defineTool({
    name: 'wallet.transfers.create',
    title: 'Move Wallet money to another Account',
    description: 'Always refused: Wallet money never moves between Accounts, in any ledger.',
    input: z.object({ toAccountId: Id, amount: Money }),
    output: z.object({ moved: z.literal(false) }),
    scope: 'either',
    tables: ['wallet.transfer'],
    actionClass: 'irreversible',
    undo: { none: 'Nothing is ever done.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'edit' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ toAccountId: EXAMPLE_ID, amount: { amountMicros: 1_000_000, currency: 'USD' } }],
    refusesByContract: { code: 'forbidden' },
    handler: () =>
      Promise.reject(new ToolError({ code: 'forbidden', message: 'Wallet money never moves between Accounts, in any ledger; nothing was moved.', next: "The other Account tops up its own Wallet (wallet.topups.create)." })),
  });

  const refundLegal = defineTool({
    name: 'wallet.refunds.legal',
    title: 'Make a legally required refund',
    description:
      "An Operator, with the Account's approval, refunds what the law requires back to the original payment: at most the balance minus reserved money minus unspent promotional credit, and at most the payment's unrefunded amount, in whole cents. The legal reason is recorded.",
    input: z.object({ accountId: Id, paymentId: z.string(), amount: Money, legalReason: z.string().trim().min(1) }),
    output: z.object({ id: Id, amount: Money, paymentId: z.string(), legalReason: z.string(), remainder: Money, status: z.enum(['requested', 'paid', 'failed']) }),
    scope: 'account',
    tables: ['wallet.transfer', 'wallet.balance_row', 'wallet.refund_request'],
    stands: { kind: REFUND_KIND, keeps: ['wallet.transfer', 'wallet.balance_row', 'wallet.refund_request'] },
    actionClass: 'compensatable',
    undo: { none: 'A refund is final; a failed refund returns the money to the Wallet.' },
    caps: {},
    spends: false,
    permission: { module: 'operations', action: 'refund' },
    principals: WITH_OPERATORS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ accountId: EXAMPLE_ID, paymentId: 'ch_example', amount: { amountMicros: 1_000_000, currency: 'USD' }, legalReason: 'A regulator ordered it' }],
    handler: async (input, context) => {
      requireOperator(context, 'make a refund, and only where the law requires it,');
      if (input.accountId !== context.tenant.accountId) throw notFound();
      checkAmount(input.amount, USD);
      const opId = `refund-legal:${context.operationId ?? uuidv7()}`;
      const w = serviceFor(deps);
      try {
        const entryTenant: EntryTenant = { subAccountId: context.tenant.subAccountId, principal: context.tenant.principal };
        await w.refundLegal({ accountId: input.accountId, amount: BigInt(input.amount.amountMicros), opId, paymentRef: input.paymentId, actor: principalOf(context), legalReason: input.legalReason, askKey: opId, entryTenant });
      } catch (error) {
        if (error instanceof WalletRefusal) {
          if (error.code === 'refund_too_large') throw invalid('amount', `More than may be refunded: at most ${say(BigInt(error.detail['max'] ?? '0'), USD)}.`);
          if (error.code === 'legal_reason_required') throw invalid('legalReason', error.message);
          throw invalid('paymentId', error.message);
        }
        throw error;
      }
      const set = await w.refundSetAside(opId);
      const amount = set?.amount ?? BigInt(input.amount.amountMicros);
      const paymentRef = set?.paymentRef ?? input.paymentId;
      const legalReason = set?.legalReason ?? input.legalReason;
      const request = await w.refundRequest(opId);
      const status = request === null || request.state !== 'requested' ? (request?.state ?? 'requested') : await askRefund(deps, w, request);
      const entryId = refundEntryId(opId);
      if (await entryLogged(deps, input.accountId, entryId)) context.activity.keep();
      else context.activity.standing(refundLine({ opKey: opId, amount, paymentRef, legalReason, status }), entryId);
      const remainder = await w.refundableLeft({ accountId: input.accountId, paymentRef });
      return { id: derivedId('wallet-refund', opId), amount: money(amount, USD), paymentId: paymentRef, legalReason, remainder: money(remainder, USD), status };
    },
  });

  const PROMO_GRANT_MAX = 5_000_000_000n;
  const promoGrant = defineTool({
    name: 'wallet.promotional.grant',
    title: 'Give promotional credit',
    description:
      "Our Operators only, on our staff realm: gives an Account promotional credit in its Wallet, in US dollars and whole cents, at most $5,000 at a time, with the reason recorded in the Activity log. The Account spends it as it spends money it paid in, its Sub-accounts' Budget slices drawing on it too; it is never refunded or paid out, and what is left when the Account's close is final is written off. The same operation again gives it once.",
    input: z.object({
      accountId: Id.describe('The Account given the credit (accounts.list names each).'),
      amount: Money,
      reason: z.string().trim().min(1).max(500).describe('Why, as the Activity log keeps it, such as "Covers our own A2P registration".'),
    }),
    output: z.object({ accountId: Id, granted: Money, promotional: z.object({ unspent: Money }) }),
    scope: 'account',
    tables: ['wallet.transfer', 'wallet.balance_row'],
    actionClass: 'irreversible',
    undo: { none: 'Promotional credit given is not taken back; what is left when the Account closes for good is written off.' },
    caps: {},
    spends: false,
    permission: { module: 'operations', action: 'edit' },
    principals: ['operator'],
    operatorOwn: true,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ accountId: EXAMPLE_ID, amount: { amountMicros: 100_000_000, currency: 'USD' }, reason: 'Covers our own A2P registration' }],
    handler: async (input, context) => {
      checkAmount(input.amount, USD);
      const amount = BigInt(input.amount.amountMicros);
      if (amount > PROMO_GRANT_MAX) throw invalid('amount', `One grant gives at most ${say(PROMO_GRANT_MAX, USD)}.`);
      if (!context.operationId) throw new ToolError({ code: 'invalid_input', message: 'Giving promotional credit needs an operation_id, so a retry gives it once: send the same operation_id again when you try again.' });
      const opId = `promo-grant:${context.operationId}`;
      const w = serviceFor(deps);
      let made: boolean;
      try {
        made = await w.promoGrant({ accountId: input.accountId, amount, opId, actor: principalOf(context), reason: input.reason });
      } catch (error) {
        if (error instanceof WalletRefusal && error.code === 'not_found') throw invalid('accountId', 'No Account with a Wallet has this id; accounts.list names each.');
        throw error;
      }
      const promo = await w.promotional(input.accountId);
      const out = { accountId: input.accountId, granted: money(amount, USD), promotional: { unspent: money(promo.unspent < 0n ? 0n : promo.unspent, USD) } };
      if (!made) return kept(context, out);
      context.activity.change({ recordKind: 'wallet-promo-grant', recordId: derivedId('wallet-promo-grant', opId), before: null, after: { accountId: input.accountId, amount: money(amount, USD), reason: input.reason }, versionBefore: null, versionAfter: 1 });
      return out;
    },
  });

  const promoWriteOff = defineTool({
    name: 'wallet.promotional.write-off',
    title: 'Write off promotional credit',
    description: "For the platform's timers only: writes off a closed Account's unspent promotional credit once its close is final (accounts.close.final); it is never refunded.",
    input: z.object({}),
    output: z.object({ writtenOff: Money }),
    scope: 'account',
    tables: ['wallet.transfer'],
    actionClass: 'irreversible',
    undo: { none: "Promotional credit written off with an Account whose close is final does not come back." },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: ['system'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}],
    handler: async (_input, context) => {
      const amount = await serviceFor(deps).promoWriteOff(context.tenant.accountId, context.operationId ?? uuidv7());
      if (amount === 0n) return kept(context, { writtenOff: money(0n, USD) });
      context.activity.change({ recordKind: 'wallet-promo-writeoff', recordId: derivedId('wallet-promo-writeoff', context.tenant.accountId), before: null, after: { writtenOff: money(amount, USD) }, versionBefore: null, versionAfter: 1 });
      return { writtenOff: money(amount, USD) };
    },
  });

  const sliceClose = defineTool({
    name: 'wallet.slices.close',
    title: "Close purged Sub-accounts' Budget slices",
    description:
      "For the platform's timers only: as Sub-accounts are purged from the Account's trash (clients.trash.purge, which says how many days there), the money of each one's Budget slice goes back to the Account's own Wallet row, to the millionth: its holds are released first, what the slice owes is paid from the row, and what the row cannot pay stays owed until the Account's next top-up. A Sub-account Wallet (a client's own money) is never moved: its Sub-account's name is kept beside it, and wallet.get lists it.",
    input: z.object({ inTrashDays: z.number().int().min(1) }),
    output: z.object({ closed: z.array(z.object({ subAccountId: Id, returned: Money, left: Money })) }),
    scope: 'account',
    tables: ['wallet.transfer', 'wallet.balance_row'],
    actionClass: 'irreversible',
    undo: { none: 'A purged Sub-account does not come back, and its slice was the Account\'s own money.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: ['system'],
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ inTrashDays: 30 }],
    handler: async (input, context) => {
      const { accountId } = context.tenant;
      const gone = await deps.migrator.query<{ id: string }>(
        `SELECT s.id::text AS id FROM sub_accounts s
          WHERE s.account_id = $1 AND s.deleted_at IS NOT NULL AND s.deleted_at <= now() - make_interval(days => $2) AND s.purged_at IS NULL
            AND EXISTS (SELECT 1 FROM wallet.balance_row b WHERE b.account_id = s.account_id AND b.sub_account_id = s.id)
          ORDER BY s.deleted_at, s.id`,
        [accountId, input.inTrashDays],
      );
      if (gone.rows.length === 0) return kept(context, { closed: [] });
      await deps.migrator.query(
        `update wallet.balance_row b set purged_name = s.name from sub_accounts s
          where b.account_id = $1 and b.kind = 'sub_wallet' and b.sub_account_id = any($2::uuid[]) and s.account_id = b.account_id and s.id = b.sub_account_id and b.purged_name is distinct from s.name`,
        [accountId, gone.rows.map((g) => g.id)],
      );
      const closed: { subAccountId: string; returned: z.output<typeof Money>; left: z.output<typeof Money> }[] = [];
      for (const { id } of gone.rows) {
        const done = await serviceFor(deps).closeSlice(accountId, id);
        if (done.returned === 0n && done.left === 0n) continue;
        closed.push({ subAccountId: id, returned: money(done.returned, USD), left: money(done.left, USD) });
      }
      if (closed.length === 0) return kept(context, { closed });
      for (const c of closed) {
        context.activity.change({ recordKind: 'wallet-slice-close', recordId: derivedId('wallet-slice-close', c.subAccountId), before: null, after: { returned: c.returned, left: c.left }, versionBefore: null, versionAfter: 1 });
      }
      return { closed };
    },
  });

  return [topUp, clientTopUp, checkTopUpTool, checkClientTopUpTool, billingCard, billingCardGet, receipts, refundRequest, transfer, refundLegal, promoGrant, promoWriteOff, sliceClose];
}
