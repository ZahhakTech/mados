// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from './db.ts';
import { postedBalances, unpostedEffects } from './ledger.ts';

export type CheckResult = { ok: boolean; failures: string[] };

export async function rowCheck(pool: Pool): Promise<CheckResult> {
  const failures: string[] = [];
  for (const t of ['transfer', 'line']) {
    const r = await pool.query<{ n: number }>(
      `select count(*)::int as n from wallet.${t} x
         join wallet.ledger_account d on d.id = x.debit_account_id
         join wallet.ledger_account c on c.id = x.credit_account_id
        where d.ledger <> x.ledger or c.ledger <> x.ledger`,
    );
    if (r.rows[0]?.n) failures.push(`${r.rows[0].n} ${t} rows cross ledgers`);
  }
  const bal = await postedBalances(pool);
  const un = await unpostedEffects(pool);
  const sums = new Map<string, bigint>();
  for (const [c, b] of bal) sums.set(b.ledger, (sums.get(b.ledger) ?? 0n) + b.balance + (un.get(c) ?? 0n));
  for (const [l, v] of sums) if (v !== 0n) failures.push(`ledger ${l} adds up to ${v}, not zero`);

  const rows = await pool.query<{ kind: string; sub_account_id: string | null; available: string; reserved: string; paused: boolean; acode: string; rcode: string | null }>(
    `select b.kind, b.sub_account_id, b.available::text, b.reserved::text, b.paused, a.code as acode, r.code as rcode
       from wallet.balance_row b
       join wallet.ledger_account a on a.id = b.available_account_id
       left join wallet.ledger_account r on r.id = b.reserved_account_id`,
  );
  const open = await pool.query<{ sub_account_id: string; sa: string; wa: string }>(
    `select sub_account_id, sum(slice_amount)::text as sa, sum(sub_amount)::text as wa
       from wallet.reservation where state in ('held', 'unknown') group by 1`,
  );
  const openBy = new Map(open.rows.map((r) => [r.sub_account_id, { sa: BigInt(r.sa), wa: BigInt(r.wa) }]));
  const ledgerOf = (c: string) => (bal.get(c)?.balance ?? 0n) + (un.get(c) ?? 0n);
  for (const r of rows.rows) {
    const av = BigInt(r.available);
    const rs = BigInt(r.reserved);
    if (av !== ledgerOf(r.acode)) failures.push(`${r.acode}: row ${av} is not its ledger balance ${ledgerOf(r.acode)}`);
    if (r.rcode) {
      if (rs !== ledgerOf(r.rcode)) failures.push(`${r.rcode}: row ${rs} is not its ledger balance ${ledgerOf(r.rcode)}`);
      const o = r.sub_account_id ? openBy.get(r.sub_account_id) : undefined;
      const want = r.kind === 'slice' ? (o?.sa ?? 0n) : (o?.wa ?? 0n);
      if (rs !== want) failures.push(`${r.rcode}: reserved ${rs} is not the open reservations ${want}`);
    }
    if (r.kind === 'account' && av < 0n && !r.paused) failures.push(`${r.acode}: Account row below zero (${av}) without a dispute pause`);
  }
  return { ok: failures.length === 0, failures };
}

export type ReplayResult = {
  ok: boolean;
  changes: number;
  reservations: number;
  violations: string[];
};

export async function replayAudit(pool: Pool): Promise<ReplayResult> {
  const violations: string[] = [];
  let changes = 0;
  let reservations = 0;
  const last = new Map<string, { av: bigint; rs: bigint }>();
  let after = 0n;
  for (;;) {
    const r = await pool.query<{
      seq: string;
      row_id: string;
      kind: string;
      cause: string;
      available_before: string | null;
      available_after: string;
      reserved_before: string | null;
      reserved_after: string;
      floor: string;
      inbound_limit: string;
    }>(
      `select rc.seq::text as seq, rc.row_id, rc.kind, rc.cause, rc.available_before::text as available_before, rc.available_after::text as available_after,
              rc.reserved_before::text as reserved_before, rc.reserved_after::text as reserved_after, rc.floor::text as floor, rc.inbound_limit::text as inbound_limit
         from wallet.row_change rc where rc.seq > $1::bigint order by rc.seq limit 20000`,
      [after.toString()],
    );
    if (r.rows.length === 0) break;
    for (const c of r.rows) {
      after = BigInt(c.seq);
      changes++;
      const prev = last.get(c.row_id);
      const avAfter = BigInt(c.available_after);
      const rsAfter = BigInt(c.reserved_after);
      const avBefore = c.available_before === null ? null : BigInt(c.available_before);
      const rsBefore = c.reserved_before === null ? null : BigInt(c.reserved_before);
      const where = `change ${c.seq} on ${c.kind} row ${c.row_id} (${c.cause})`;
      if (prev) {
        if (avBefore !== prev.av || rsBefore !== prev.rs) {
          violations.push(`${where}: started from ${avBefore}/${rsBefore}, but the row was ${prev.av}/${prev.rs}`);
        }
      } else if (avBefore !== null) {
        violations.push(`${where}: the row's first change is not its opening`);
      }
      last.set(c.row_id, { av: avAfter, rs: rsAfter });
      if (c.cause === 'unnamed') violations.push(`${where}: a change that names no cause`);
      if (rsAfter < 0n) violations.push(`${where}: reserved went below zero (${rsAfter})`);
      const dAv = avBefore === null ? 0n : avAfter - avBefore;
      const dRs = rsBefore === null ? 0n : rsAfter - rsBefore;
      if (dRs > 0n) {
        reservations++;
        const limit = c.cause === 'reserve-floor' ? BigInt(c.floor) : 0n;
        if (avAfter < limit) violations.push(`${where}: a reservation took available to ${avAfter}, past its limit ${limit}`);
        if (c.cause !== 'reserve' && c.cause !== 'reserve-floor' && c.cause !== 'opening') {
          violations.push(`${where}: reserved rose through a change that is not a reservation`);
        }
      } else if (dAv < 0n && c.cause !== 'dispute' && c.cause !== 'provider-refund' && c.cause !== 'opening' && c.cause !== 'undo') {
        if (c.cause === 'charge' && c.kind === 'sub_wallet') continue;
        const limit = c.cause === 'charge' && c.kind === 'slice' ? BigInt(c.inbound_limit) : 0n;
        if (avAfter < limit) violations.push(`${where}: took available to ${avAfter}, past its limit ${limit}`);
      }
    }
  }
  return { ok: violations.length === 0, changes, reservations, violations };
}
