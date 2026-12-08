// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export type WalletRefusalReason = 'wallet_empty' | 'client_wallet_empty' | 'account_paused' | 'daily_cap' | 'monthly_cap';

const REFUSAL_REASONS: ReadonlySet<string> = new Set<WalletRefusalReason>(['wallet_empty', 'client_wallet_empty', 'account_paused', 'daily_cap', 'monthly_cap']);

export function isWalletRefusal(code: unknown): code is WalletRefusalReason {
  return typeof code === 'string' && REFUSAL_REASONS.has(code);
}

export type WalletStop = 'wallet-empty' | 'spending-cap' | 'sending-paused';

export const WALLET_STOPS: readonly WalletStop[] = ['wallet-empty', 'spending-cap', 'sending-paused'];

export function isWalletStop(reason: unknown): reason is WalletStop {
  return typeof reason === 'string' && (WALLET_STOPS as readonly string[]).includes(reason);
}

export function walletStop(reason: string): WalletStop {
  if (reason === 'daily_cap' || reason === 'monthly_cap') return 'spending-cap';
  if (reason === 'account_paused') return 'sending-paused';
  return 'wallet-empty';
}

export const UNPRICED = 'unpriced';

export function walletCause(reason: string): string {
  if (reason === UNPRICED) return 'it has no price here yet (texts to that country are not priced)';
  if (reason === 'client_wallet_empty') return "the client's Wallet cannot cover it";
  if (reason === 'account_paused') return 'paid sending is paused after a disputed top-up';
  if (reason === 'daily_cap') return "the Sub-account's daily spending cap is reached";
  if (reason === 'monthly_cap') return "the Sub-account's monthly spending cap is reached";
  return 'the Wallet is empty';
}

export function walletRemedy(reason: string, then: string | null = null): string {
  const after = then === null ? '' : `, then ${then}`;
  if (reason === UNPRICED) return 'It goes nowhere until a price for it is in force.';
  if (reason === 'client_wallet_empty') return `Top it up${after}.`;
  if (reason === 'account_paused') return `Top up the Wallet to resume${after}.`;
  if (reason === 'daily_cap') return 'It resets at midnight, or the Account can raise it.';
  if (reason === 'monthly_cap') return 'It resets on the 1st, or the Account can raise it.';
  return `Top up the Wallet${after}.`;
}

export function walletReasonIn(message: string): 'wallet_empty' | 'client_wallet_empty' | 'account_paused' | null {
  const said = message.toLowerCase();
  for (const reason of ['client_wallet_empty', 'account_paused', 'wallet_empty'] as const) if (said.includes(walletCause(reason).toLowerCase())) return reason;
  return null;
}

export function toppingUpFixes(message: string): boolean {
  return /\bTop (it up|up the Wallet)\b/.test(message);
}

export const WALLET_PAID_CHANNELS: readonly string[] = ['sms', 'mms', 'email'];

export interface SendingWallet {
  accountPays?: boolean | undefined;
  paysHere?: boolean | undefined;
  subAccountWallet: { available: { amountMicros: number | string }; paused?: boolean | undefined } | null;
}

export function walletCannotPay(view: SendingWallet | null | undefined): 'wallet_empty' | 'client_wallet_empty' | null {
  if (!view) return null;
  const own = view.subAccountWallet;
  if (own && (own.paused === true || BigInt(own.available.amountMicros) <= 0n)) return 'client_wallet_empty';
  return (view.paysHere ?? view.accountPays) === false ? 'wallet_empty' : null;
}

export function walletStopped(what: string, reason: string, then: string | null = null): string {
  return `${what}: ${walletCause(reason)}. ${walletRemedy(reason, then)}`;
}

export function walletNotSent(reason: string, then: string | null = 'send it again'): string {
  return walletStopped('Not sent', reason, then);
}

export function walletRefused(reason: string, then: string | null = 'try again'): string {
  const cause = walletCause(reason);
  return `${cause.charAt(0).toUpperCase()}${cause.slice(1)}. ${walletRemedy(reason, then)}`;
}
