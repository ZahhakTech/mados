// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { ensureProviderConnection, type ConnectionGate } from '@mados/db';
import type { FoundCharge } from '@mados/payment-providers';
import { ToolError, actingUserOf, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import type { Pool } from '../db.ts';
import type { Millionths } from '../money.ts';
import type { Principal } from '../shared-shapes.ts';
import type { WalletConfig } from '../types.ts';
import { Wallet, defaultConfig } from '../wallet.ts';
import type { MoneyOut } from './shapes.ts';

const CONNECTIONS: ConnectionGate = { add: 'public.wallet_connection_add', change: 'public.wallet_connection_change' };

export interface PlatformPayments {
  readonly provider?: string;
  charge(charge: { amountMicros: number; currency: string; customer: string; description: string; subAccountId?: string; idempotencyKey: string; savedToken?: string }): Promise<{ id: string; status?: string }>;
  savedCard?(customer: string): Promise<string | null>;
  find?(o: { idempotencyKey: string; paymentId?: string }): Promise<FoundCharge | null>;
  refund?(chargeId: string, amountMicros: number, idempotencyKey: string): Promise<{ id: string; status?: 'succeeded' | 'pending' }>;
  findRefund?(chargeId: string, idempotencyKey: string): Promise<{ id: string; status: 'succeeded' | 'failed' | 'pending' } | null>;
  card?(customer: string): Promise<{ onFile: boolean; changedAt: number | null }>;
}

export interface BillingCardRef {
  provider: string;
  paymentAccountId: string | null;
  token: string;
}

export interface ClientCardTarget {
  provider: string;
  paymentAccountId: string;
  card: BillingCardRef;
}

export const PAYMENT_ACCOUNT_GONE = 'payment_account_gone';

export interface ClientCards {
  save(o: { accountId: string; subAccountId: string; token: string }): Promise<(BillingCardRef & { brand: string; last4: string; expMonth: number; expYear: number }) | { check: { url: string } }>;
  target(o: { accountId: string; subAccountId: string; card: BillingCardRef }): Promise<ClientCardTarget>;
  charge(o: {
    accountId: string;
    subAccountId: string;
    card: BillingCardRef;
    amount: { amountMicros: number; currency: string };
    description: string;
    opKey: string;
    target?: ClientCardTarget;
  }): Promise<{ paymentAccountId: string; providerPaymentId: string; status?: 'succeeded' | 'processing' }>;
  find(o: { accountId: string; target: ClientCardTarget; opKey: string; paymentId?: string }): Promise<FoundCharge | null | undefined>;
}

export interface WalletLimits {
  topUpDaily: Millionths;
  clientTopUpDaily: Millionths;
  topUpTaxBps: number;
}

export const DEFAULT_LIMITS: WalletLimits = { topUpDaily: 1_000_000_000n, clientTopUpDaily: 5_000_000_000n, topUpTaxBps: 0 };

export interface Deps {
  migrator: Pool;
  now: () => number;
  platformPayments: PlatformPayments;
  clientCards: ClientCards | null;
  platformEvents: PlatformEvents | null;
  limits: WalletLimits;
  boughtFromUs: (provider: string) => boolean;
  exchange?: WalletConfig['exchange'];
  margins?: WalletConfig['margins'];
}

export interface PlatformEvents {
  provider: string;
  secret: string;
}

export async function ensurePlatformConnection(deps: Deps, context: ToolContext): Promise<void> {
  const events = deps.platformEvents;
  if (!events || context.tenant.subAccountId !== null) return;
  await ensureProviderConnection(dbOf(context), { provider: events.provider, ref: `platform:${context.tenant.accountId}`, secrets: [events.secret] }, CONNECTIONS);
}

export function serviceFor(deps: Deps): Wallet {
  return new Wallet(deps.migrator, { ...defaultConfig(deps.now), boughtFromUs: deps.boughtFromUs, ...(deps.exchange === undefined ? {} : { exchange: deps.exchange }), ...(deps.margins === undefined ? {} : { margins: deps.margins }) });
}

export function dbOf(context: ToolContext): ClientBase {
  if (!context.db) throw new ToolError({ code: 'internal', message: 'The wallet tools need the call\'s database transaction.' });
  return context.db;
}

export const invalid = (path: string, message: string): ToolError => new ToolError({ code: 'invalid_input', message, fields: [{ path, message }] });
export const notFound = (): ToolError => new ToolError({ code: 'not_found', message: 'Not found.' });
export const forbidden = (message: string): ToolError => new ToolError({ code: 'forbidden', message });

export const ASK_AGAIN_MS = 60_000;

export const outcomeUnknown = (cause: unknown): ToolError =>
  new ToolError({
    code: 'operation_in_progress',
    message: `The payment provider has not answered yet${cause instanceof Error ? ` (${cause.message})` : ''}. Nothing was given back or charged twice: it completes once the provider answers, and a retry with the same operation_id answers it then.`,
    retryAfterSeconds: Math.ceil(ASK_AGAIN_MS / 1000),
  });

export const USD = 'USD';
const ZERO_DECIMALS = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'HUF', 'TWD', 'UGX', 'XAF', 'XOF']);

export function decimalsOf(currency: string): number {
  return ZERO_DECIMALS.has(currency) ? 0 : 2;
}

export function wholeMinor(amountMicros: number | bigint, currency: string): boolean {
  const step = 10n ** BigInt(6 - decimalsOf(currency));
  return BigInt(amountMicros) % step === 0n;
}

export function money(amount: Millionths | number | string, currency: string): MoneyOut {
  return { amountMicros: Number(amount), currency };
}

export function say(amount: Millionths, currency: string): string {
  const d = decimalsOf(currency);
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const units = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0').slice(0, d);
  const body = `${units}${d > 0 ? `.${frac}` : ''}`;
  return `${negative ? '-' : ''}${currency === USD ? `$${body}` : `${currency} ${body}`}`;
}

export function principalOf(context: ToolContext): Principal {
  return context.tenant.principal;
}

export function actingUser(context: ToolContext): string | null {
  return actingUserOf(context.tenant.principal);
}

export async function reach(context: ToolContext): Promise<string[]> {
  const r = await dbOf(context).query<{ ids: string[] }>('SELECT tenancy.sub_account_ids()::text[] AS ids');
  return r.rows[0]?.ids ?? [];
}

export async function subInReach(context: ToolContext, subAccountId: string): Promise<void> {
  if (context.tenant.subAccountId !== null) {
    if (subAccountId !== context.tenant.subAccountId) throw notFound();
    return;
  }
  if (!(await reach(context)).includes(subAccountId)) throw notFound();
}

export async function spendReach(context: ToolContext, migrator: Pool): Promise<string[]> {
  if (context.tenant.subAccountId !== null) return [context.tenant.subAccountId];
  const r = await dbOf(context).query<{ ids: string[]; whole: boolean }>('SELECT tenancy.sub_account_ids()::text[] AS ids, tenancy.whole_account() AS whole');
  const ids = r.rows[0]?.ids ?? [];
  if (r.rows[0]?.whole !== true) return ids;
  const charged = await migrator.query<{ sub_account_id: string }>(
    `select distinct sub_account_id::text from wallet.balance_row where account_id = $1 and kind in ('slice', 'sub_wallet') and sub_account_id is not null`,
    [context.tenant.accountId],
  );
  return [...new Set([...ids, ...charged.rows.map((c) => c.sub_account_id)])];
}

export async function liveSubInReach(context: ToolContext, subAccountId: string): Promise<void> {
  await subInReach(context, subAccountId);
  const r = await dbOf(context).query<{ live: boolean }>('SELECT tenancy.sub_account_live($1, $2) AS live', [context.tenant.accountId, subAccountId]);
  if (r.rows[0]?.live !== true) throw invalid('subAccountId', 'That Sub-account is in the trash: nothing of its Wallet is charged or changed until it is restored.');
}

export async function subName(migrator: Pool, subAccountId: string): Promise<string> {
  const r = await migrator.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [subAccountId]);
  return r.rows[0]?.name ?? 'This Sub-account';
}

export function derivedId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x80;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function utcMonth(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}

export function nextMidnight(at: number): Date {
  const d = new Date(at);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

export function requireOperator(context: ToolContext, what: string): void {
  if (context.tenant.principal.kind !== 'operator') {
    throw forbidden(`Only an Operator can ${what}, and only with the Account's approval for the case. Ask support to open one.`);
  }
}

export const PRINCIPALS = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'workflow', 'app'] as const;
export const WITH_OPERATORS = [...PRINCIPALS, 'operator'] as const;

export const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Wallet money and settings belong to one Account.' } as const;

