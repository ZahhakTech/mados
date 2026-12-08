// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, accountScope, attention } from '../_support/money.ts';
import { fake } from '../_support/fakes.ts';
import { call, done, forbidden } from '../_support/steps.ts';
import { W, accountWallet, usageOf } from '../_support/wallet-tools.ts';
import { code, standIn, text, type StandIn } from '../_support/wallet.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PROVIDER = 'twilio';
const READS = ['wallet.get', 'wallet.usage.list', 'wallet.reconciliation.list'];

async function onClock(h: Harness): Promise<StandIn> {
  const s = await standIn(h);
  s.advance(Math.max(0, h.clock.now() - s.now().getTime()));
  await s.set(code.wallet(s.accountId), 10_000_000n);
  return s;
}

async function alertsAbout(h: Harness, day: string): Promise<{ kind: string; detail: unknown }[]> {
  const { rows } = await h.pools.migrator.query<{ kind: string; detail: unknown }>(
    `SELECT kind, detail FROM wallet.internal_alert WHERE kind LIKE 'reconcil%' AND detail::text LIKE $1 ORDER BY created_at`,
    [`%${day}%`],
  );
  return rows;
}

async function queueOf(h: Harness, expect: Expect, day: string) {
  const operator = h.operator('Harbor', { approved: false });
  return (await done(expect, operator.driver('internal'), W.ReconciliationList, { day, limit: 200 }, `the Operator's reconciliation queue for ${day}`)).items;
}

async function nextRuns(h: Harness, days = 2): Promise<void> {
  await h.clock.advance(days * DAY);
}

export const uses: BindingFile['uses'] = {
  'wallet.reconcile.ac1': READS,
  'wallet.reconcile.ac2': ['wallet.get', 'wallet.usage.list', 'wallet.receipts.list', 'needs-attention.list'],
  'wallet.reconcile.ac3': READS,
  'wallet.reconcile.ac4': READS,
  'wallet.reconcile.ac5': ['wallet.usage.list'],
};

export default {
  'wallet.reconcile.ac1': async ({ h, expect }) => {
    const acme = h.world.subAccount('Acme').id;
    const s = await onClock(h);
    const refs: string[] = [];
    let day = '';
    try {
      for (let i = 0; i < 21; i++) refs.push((await text(s, 'Acme', { estimate: 1, billed: 1 })).providerRef);
      await s.hourClose();
      day = s.now().toISOString().slice(0, 10);
    } finally {
      await s.close();
    }
    const unknown = `SM${randomUUID().replace(/-/g, '')}`;
    const missing = refs[20] ?? '';
    fake(h, 'carrier').billing.set(PROVIDER, day, [...refs.slice(0, 20).map((ref) => ({ ref, cost: 9_400n })), { ref: unknown, cost: 8_000n }]);
    const charges = async () => JSON.stringify([(await usageOf(h, expect, acme)).map((u) => u), (await accountWallet(h, expect)).balance]);
    const before = await charges();
    await nextRuns(h);
    const items = await queueOf(h, expect, day);
    const fetched = fake(h, 'carrier').billing.fetches.filter((f) => f.day === day);
    expect.ok(items.length > 0, `the daily reconciliation runs for ${day} once the clock passes it: the queue is empty and the carrier's records were fetched ${fetched.length} times (nothing runs reconcileProvider each day)`);
    const adjust = items.filter((i) => i.kind === 'cost-adjust').reduce((t, i) => t + i.amount.amountMicros, 0);
    expect.equal(adjust, 20 * 1_400, 'the cost difference of the 20 texts posts to our own accounts');
    expect.ok(items.some((i) => i.kind === 'unattributed' && i.providerRef === unknown), 'the text we have no record of posts to our own accounts');
    expect.ok(items.some((i) => i.kind === 'missing' && i.providerRef === missing && i.openSince !== null), 'the text missing at the carrier stays open');
    expect.ok((await alertsAbout(h, day)).length > 0, 'with internal alerts');
    expect.equal(await charges(), before, "Acme's and Harbor's charges are unchanged");
  },

  'wallet.reconcile.ac3': async ({ h, expect }) => {
    const s = await onClock(h);
    let day = '';
    let ref = '';
    try {
      ref = (await text(s, 'Acme', { estimate: 1, billed: 1 })).providerRef;
      await s.hourClose();
      day = s.now().toISOString().slice(0, 10);
    } finally {
      await s.close();
    }
    const billing = fake(h, 'carrier').billing;
    billing.set(PROVIDER, day, [{ ref, cost: 9_400n }]);
    billing.failFetch();
    const rows = async () => {
      const wallet = await accountWallet(h, expect);
      return JSON.stringify({ ...wallet, topUpLimit: { ...wallet.topUpLimit, resetsAt: null, usedToday: null } });
    };
    try {
      const before = await rows();
      await nextRuns(h);
      expect.ok(billing.fetches.some((f) => f.day === day && !f.ok), `the daily reconciliation tries the carrier's records for ${day} (no daily run fetches them)`);
      expect.ok((await alertsAbout(h, day)).length > 0, 'the failed fetch raises an internal alert');
      expect.equal((await queueOf(h, expect, day)).length, 0, 'nothing is reconciled for the day');
      expect.equal(await rows(), before, 'no row changes');
    } finally {
      billing.restore();
    }
    await nextRuns(h, 1);
    expect.ok((await queueOf(h, expect, day)).some((i) => i.kind === 'cost-adjust'), 'the next run retries the day and reconciles it');
  },

  'wallet.reconcile.ac4': async ({ h, expect }) => {
    const acme = h.world.subAccount('Acme').id;
    const s = await onClock(h);
    const lines = async () =>
      (await h.pools.migrator.query<{ n: string; total: string }>('SELECT count(*)::text AS n, coalesce(sum(amount), 0)::text AS total FROM wallet.transfer WHERE sub_account_id = $1', [acme])).rows[0] ?? { n: '0', total: '0' };
    let gap: { from: bigint; to: bigint } | null = null;
    try {
      await s.hourClose();
      const from = BigInt((await h.pools.migrator.query<{ p: string }>(`SELECT posted_through::text AS p FROM wallet.balance_row WHERE kind = 'slice' AND sub_account_id = $1`, [acme])).rows[0]?.p ?? '0');
      await text(s, 'Acme', { estimate: 1, billed: 1 });
      const to = BigInt((await h.pools.migrator.query<{ m: string }>('SELECT max(seq)::text AS m FROM wallet.line WHERE sub_account_id = $1', [acme])).rows[0]?.m ?? '0');
      await h.pools.migrator.query(`UPDATE wallet.balance_row SET posted_through = $2 WHERE kind = 'slice' AND sub_account_id = $1`, [acme, String(to)]);
      gap = { from, to };
      const missing = (await h.pools.migrator.query<{ total: string }>('SELECT coalesce(sum(amount), 0)::text AS total FROM wallet.line WHERE sub_account_id = $1 AND seq > $2 AND seq <= $3', [acme, String(from), String(to)])).rows[0]?.total ?? '0';
      expect.ok((await s.balanced()).length > 0, "given: Acme's slice row is lower than its ledger");
      const before = await lines();
      await nextRuns(h);
      const problems = await s.balanced();
      expect.equal(problems, [], "reconciliation re-runs that hour close: Acme's row and ledger agree (no daily run checks rows against the ledger)");
      const after = await lines();
      expect.equal(BigInt(after.total) - BigInt(before.total), BigInt(missing), 'only the missing posting is written');
      await nextRuns(h, 1);
      expect.equal(await lines(), after, 'a second run changes nothing');
      gap = null;
    } finally {
      if (gap) await s.w.hourClose(acme, gap).catch(() => undefined);
      await s.close();
    }
  },

  'wallet.reconcile.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    let opId = '';
    let day = '';
    try {
      await s.set(code.wallet(s.accountId), 10_000_000n);
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      opId = sent.opId;
      await s.hourClose();
      day = s.now().toISOString().slice(0, 10);
      await s.w.reconcileProvider({ provider: 'twilio', day, records: [], opKey: `reconcile-${randomUUID()}` });
      s.advance(3 * 24 * 3_600_000);
    } finally {
      await s.close();
    }
    const usage = (await usageOf(h, expect, h.world.subAccount('Acme').id)).find((u) => u.opId === opId);
    if (!usage) throw new Error('no usage for the text to Ada');
    const operator = h.operator('Harbor', { approved: false });
    const queue = await done(expect, operator.driver('internal'), W.ReconciliationList, { day, open: true, limit: 200 }, 'the Operator opening the reconciliation queue');
    const item = queue.items.find((i) => i.kind === 'missing' && i.usageId === usage.id);
    expect.ok(item, 'the missing text is in the queue');
    expect.ok(item?.providerRef !== undefined && item.amount.amountMicros > 0 && 'providerStatus' in item, 'with its ids, amount and provider status');
    const seen = JSON.stringify(queue).toLowerCase();
    expect.ok(!/\bada\b/.test(seen), 'never Ada\'s name');
    for (const word of ['lovelace', '+1202', '@example.com', 'body']) expect.ok(!seen.includes(word), `never the message text or Ada's details: found "${word}"`);
  },
  'wallet.reconcile.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      await s.set(code.wallet(s.accountId), 10_000_000n);
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      await s.hourClose();
      const day = s.now().toISOString().slice(0, 10);
      const found = await s.w.reconcileProvider({
        provider: 'twilio',
        day,
        records: [
          { ref: sent.providerRef, cost: 9_400n },
          { ref: `SMX-${randomUUID()}`, cost: 8_000n },
        ],
        opKey: `reconcile-${randomUUID()}`,
      });
      expect.ok(found.adjust > 0n || found.absorbed > 0n, 'reconciliation found differences for Acme');
    } finally {
      await s.close();
    }
    const owner = accountScope(h, OWNER);
    forbidden(expect, await call(owner, W.ReconciliationList, {}), "Harbor's Owner lists reconciliation");
    const seen = JSON.stringify([
      await accountWallet(h, expect),
      await usageOf(h, expect, h.world.subAccount('Acme').id),
      await done(expect, owner, W.ReceiptList, {}, 'the receipts'),
      await attention(h, OWNER),
    ]).toLowerCase();
    for (const word of ['reconcil', 'unattributed', 'cost-adjust', 'smx-']) expect.ok(!seen.includes(word), `nothing about reconciliation shows: found "${word}"`);
  },
} satisfies Bindings;
