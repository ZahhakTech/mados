// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool, Row, Tx } from './db.ts';
import { uuidv7 } from './ids.ts';
import type { Millionths } from './money.ts';

export const USD = 'USD';
export const PROMO = 'PROMO';
export const agencyLedger = (accountId: string, currency: string): string => `${accountId}-${currency}`;

export const code = {
  wallet: (a: string) => `${a}:wallet`,
  slice: (a: string, s: string) => `${a}/${s}:slice`,
  held: (a: string, s: string) => `${a}/${s}:held`,
  cw: (a: string, s: string) => `${a}/${s}:cw`,
  cwHeld: (a: string, s: string) => `${a}/${s}:cw-held`,
  usage: (item: string) => `ours:usage:${item}`,
  cost: (provider: string) => `ours:cost:${provider}`,
  owed: (provider: string) => `owed:${provider}`,
  promoExpense: 'ours:promo-expense',
  refundsDue: 'ours:refunds-due',
  disputeFees: 'ours:dispute-fees',
  unattributed: 'ours:unattributed',
  stripeOurs: 'stripe:ours',
  agencyPayments: (a: string) => `stripe:${a}`,
  refundedOutside: (a: string) => `${a}:refunded-outside`,
  rebill: (a: string, item: string) => `${a}:rebill:${item}`,
  promoIssued: 'promo:issued',
  promo: (a: string) => `${a}:promo`,
  promoUsed: 'promo:used',
  fixture: (ledger: string) => (ledger === USD ? 'fixture:opening' : `fixture:opening:${ledger}`),
} as const;

export type AccountSpec = {
  code: string;
  ledger: string;
  type: string;
  accountId?: string | null;
  subAccountId?: string | null;
  liabilityHolder: string;
};

type Queryable = Pick<Pool, 'query'> | Tx;
async function rows<T extends Row>(q: Queryable, text: string, values: unknown[]): Promise<T[]> {
  if ('q' in q) return q.q<T>(text, values);
  return (await q.query<T>(text, values)).rows;
}

export class Accounts {
  private readonly byCode = new Map<string, { id: string; ledger: string }>();

  async ensure(q: Queryable, a: AccountSpec): Promise<string> {
    const hit = this.byCode.get(a.code);
    if (hit) return hit.id;
    await rows(
      q,
      `insert into wallet.ledger_account (id, code, ledger, type, account_id, sub_account_id, liability_holder)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (code) do nothing`,
      [uuidv7(), a.code, a.ledger, a.type, a.accountId ?? null, a.subAccountId ?? null, a.liabilityHolder],
    );
    return this.id(q, a.code);
  }

  async id(q: Queryable, c: string): Promise<string> {
    return (await this.get(q, c)).id;
  }

  async get(q: Queryable, c: string): Promise<{ id: string; ledger: string }> {
    const hit = this.byCode.get(c);
    if (hit) return hit;
    const r = await rows<{ id: string; ledger: string }>(q, `select id, ledger from wallet.ledger_account where code = $1`, [c]);
    const first = r[0];
    if (!first) throw new Error(`no ledger account ${c}`);
    this.byCode.set(c, first);
    return first;
  }
}

export type Posting = {
  opKey: string;
  ledger: string;
  kind: string;
  item?: string | null;
  accountId?: string | null;
  subAccountId?: string | null;
  debit: string;
  credit: string;
  amount: Millionths;
  hour?: string | null;
  paymentAccount?: string | null;
  paymentRef?: string | null;
  liabilityHolder?: string | null;
  principalKind?: string | null;
  principalId?: string | null;
  reason?: string | null;
};

export async function post(tx: Tx, accounts: Accounts, p: Posting, now: string): Promise<{ fresh: boolean }> {
  if (p.amount <= 0n) throw new Error(`a posting must be positive: ${p.opKey} ${p.amount}`);
  const d = await accounts.get(tx, p.debit);
  const c = await accounts.get(tx, p.credit);
  if (d.ledger !== p.ledger || c.ledger !== p.ledger) {
    throw new Error(`posting ${p.opKey} crosses ledgers: ${p.debit} (${d.ledger}) -> ${p.credit} (${c.ledger}) in ${p.ledger}`);
  }
  const r = await tx.q(
    `insert into wallet.transfer (id, op_key, ledger, kind, item, account_id, sub_account_id, debit_account_id, credit_account_id, amount,
       hour, payment_account, payment_ref, liability_holder, principal_kind, principal_id, reason, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     on conflict (op_key) do nothing returning id`,
    [
      uuidv7(), p.opKey, p.ledger, p.kind, p.item ?? null, p.accountId ?? null, p.subAccountId ?? null, d.id, c.id, p.amount.toString(),
      p.hour ?? null, p.paymentAccount ?? null, p.paymentRef ?? null, p.liabilityHolder ?? null, p.principalKind ?? null,
      p.principalId ?? null, p.reason ?? null, now,
    ],
  );
  return { fresh: r.length > 0 };
}

export type Balance = { ledger: string; type: string; balance: Millionths };

export async function postedBalances(q: Queryable): Promise<Map<string, Balance>> {
  const r = await rows<{ code: string; ledger: string; type: string; balance: string }>(
    q,
    `select a.code, a.ledger, a.type,
            (coalesce((select sum(t.amount) from wallet.transfer t where t.credit_account_id = a.id), 0)
           - coalesce((select sum(t.amount) from wallet.transfer t where t.debit_account_id = a.id), 0))::text as balance
       from wallet.ledger_account a`,
    [],
  );
  return new Map(r.map((x) => [x.code, { ledger: x.ledger, type: x.type, balance: BigInt(x.balance) }]));
}

export async function unpostedEffects(q: Queryable): Promise<Map<string, Millionths>> {
  const r = await rows<{ code: string; eff: string }>(
    q,
    `with u as (
       select l.* from wallet.line l
         join wallet.balance_row b on b.kind = 'slice' and b.sub_account_id = l.sub_account_id
        where l.seq > b.posted_through)
     select a.code, sum(case when u.credit_account_id = a.id then u.amount else -u.amount end)::text as eff
       from u join wallet.ledger_account a on a.id in (u.debit_account_id, u.credit_account_id)
      group by a.code`,
    [],
  );
  return new Map(r.map((x) => [x.code, BigInt(x.eff)]));
}
