// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { OWNER, accountScope, usd } from '../_support/money.ts';
import { P, as } from '../_support/platform.ts';
import { R, approvalOf, call, done, many, poll } from '../_support/steps.ts';
import { W } from '../_support/wallet-tools.ts';
import { CAP_SEND_TOOLS, fundHarbor, textPrice } from '../_support/wallet-sends.ts';
import { REBILL_TOOLS, count, rebill } from '../_support/wallet-tools.ts';
import { Wallet, agencyLedger, code, report, standIn, type StandIn } from '../_support/wallet.ts';

async function settleBatch(s: StandIn, sub: string, batchOp: string, reservationId: string, size: number, rejected: number): Promise<void> {
  const subAccountId = s.sub(sub);
  await Promise.all(
    Array.from({ length: size }, async (_, i) => {
      const op = Wallet.memberOpId(batchOp, i + 1);
      await s.w.markAttempted(subAccountId, op);
      await report(s, sub, op, `SM-${batchOp}-${i + 1}`, 'sms.out', i < size - rejected ? 1 : 0, reservationId);
    }),
  );
}

export const uses: BindingFile['uses'] = {
  'wallet.reserve.batch.ac1': [...REBILL_TOOLS],
  'wallet.reserve.batch.ac2': [...REBILL_TOOLS],
  'wallet.reserve.batch.ac3': [...CAP_SEND_TOOLS, 'contacts.list', 'records.bulk.start', 'records.bulk.get', 'wallet.topups.create', 'needs-attention.list', 'channel-accounts.list'],
  'wallet.reserve.batch.ac4': ['contacts.create', 'records.bulk.start', 'approvals.list', 'wallet.get'],
};

function texters(h: Parameters<Bindings[string]>[0]['h'], expect: Parameters<Bindings[string]>[0]['expect'], n: number, from: number) {
  return many(h, expect, n, (i) => ({ phone: `+1202555${String(from + i).padStart(4, '0')}` }));
}

const sentTo = (h: Parameters<Bindings[string]>[0]['h'], phones: readonly string[]) => h.fakes.sms.sent.filter((m) => phones.includes(m.to));

export default {
  'wallet.reserve.batch.ac3': async ({ h, expect }) => {
    const ids = await texters(h, expect, 6, 4000);
    const phones = Array.from({ length: 6 }, (_, i) => `+1202555${String(4000 + i).padStart(4, '0')}`);
    await fundHarbor(h);
    const [priced] = await texters(h, expect, 1, 4006);
    const each = BigInt(await textPrice(h, expect, priced ?? ''));
    const s = await standIn(h);
    try {
      for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
      await s.set(code.wallet(s.accountId), 3n * each + each / 2n);
    } finally {
      await s.close();
    }
    const job = await done(expect, as(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'sms', body: 'Your order is ready' } }, 'Acme texts the 6 Contacts');
    const paused = await poll(async () => {
      await h.engine?.settle();
      const now = await done(expect, as(h, 'Sam'), R.BulkGet, { id: job.id }, 'reading the send');
      return now.status === 'waiting' ? now : null;
    }, 'the send pausing for lack of funds');
    const first = sentTo(h, phones).length;
    expect.ok(first > 0 && first < 6, `the send paused part-way: ${first} of 6 sent, ${JSON.stringify(paused)}`);
    await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(25) }, 'the Owner tops up');
    const items = (await done(expect, as(h, OWNER, null), P.NeedsAttentionList, { wholeAccount: true }, "reading Harbor's Needs attention")).items;
    const item = items.find((i) => `${i.title} ${i.detail}`.toLowerCase().includes('paused') && i.fix.tool !== null);
    expect.ok(item !== undefined, `Needs attention offers to resume the send: ${JSON.stringify(items.map((i) => [i.title, i.fix]))}`);
    if (item?.fix.tool) expect.done(await as(h, OWNER, 'Acme').call(item.fix.tool, item.fix.input), 'pressing resume on the item');
    await poll(async () => {
      await h.engine?.settle();
      return (await done(expect, as(h, 'Sam'), R.BulkGet, { id: job.id }, 'reading the send')).status === 'finished' ? true : null;
    }, 'the send finishing');
    const all = sentTo(h, phones).map((m) => m.to);
    expect.equal([...new Set(all)].sort(), [...phones].sort(), 'the send continues from the first unsent Contact');
    expect.equal(all.length, 6, 'nobody gets the text twice');
  },
  'wallet.reserve.batch.ac4': async ({ h, expect }) => {
    const ids = await texters(h, expect, 200, 5000);
    const reservedBefore = (await done(expect, accountScope(h, OWNER), W.WalletGet, {}, 'the Wallet')).account?.reserved.amountMicros;
    const before = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { ids }, action: { type: 'send', channel: 'sms', body: 'Your order is ready' } }), 'the assistant texts all 200');
    const listed = (await done(expect, as(h, 'Acme Admin'), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list')).approvals.find((a) => a.id === approvalId);
    expect.ok(listed !== undefined, 'the send waits in the Approvals list');
    expect.ok(listed !== undefined && listed.summary.includes('200') && listed.amount !== null, `showing the recipients and the estimated cost: ${JSON.stringify(listed && [listed.summary, listed.amount])}`);
    expect.equal(h.fakes.sms.sent.length, before, 'nothing is sent');
    expect.equal((await done(expect, accountScope(h, OWNER), W.WalletGet, {}, 'the Wallet')).account?.reserved.amountMicros, reservedBefore, 'nothing is reserved until someone approves');
  },
  'wallet.reserve.batch.ac1': async ({ h, expect }) => {
    const s = await standIn(h, { refillChunk: 10_000_000n, batchMax: 200 });
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      const cw = agencyLedger(a, 'USD');
      await rebill(h, expect, s, 'Acme');
      await s.set(code.wallet(a), 150_000_000n);
      await s.set(code.slice(a, acme), 3_000_000n);
      await s.set(code.cw(a, acme), 250_000_000n, cw);
      const reserveBatches = await count(h, `select count(*) as n from wallet.transfer where kind = 'reserve' and sub_account_id = $1`, [acme]);
      let previous: { op: string; id: string } | null = null;
      for (let k = 1; k <= 10; k++) {
        const op = `cmp-4-${a}:batch-${k}`;
        const batch = await s.w.reserveBatch({ subAccountId: acme, opId: op, item: 'sms.out', units: 1_000n });
        if (batch.status === 'refused') throw new Error(`batch ${k} was refused`);
        expect.equal([batch.units, batch.amount, batch.subAmount], [1_000n, 10_000_000n, 20_000_000n], `batch ${k} reserves 1,000 texts: 10_000_000 and 20_000_000`);
        expect.equal((await s.row(code.wallet(a))).available, 150_000_000n - BigInt(k) * 10_000_000n, `the Account row after batch ${k}'s refill`);
        if (previous) await settleBatch(s, 'Acme', previous.op, previous.id, 1_000, 5);
        previous = { op, id: batch.reservationId };
      }
      if (previous) await settleBatch(s, 'Acme', previous.op, previous.id, 1_000, 5);
      expect.equal(
        [await s.row(code.slice(a, acme)), await s.row(code.cw(a, acme))],
        [{ available: 3_500_000n, reserved: 0n }, { available: 51_000_000n, reserved: 0n }],
        'delivered texts are charged and the unreachable ones released: slice 3_500_000 / 0, Sub-account Wallet 51_000_000 / 0',
      );
      expect.equal(
        (await count(h, `select count(*) as n from wallet.transfer where kind = 'reserve' and sub_account_id = $1`, [acme])) - reserveBatches,
        20,
        '10 batch reservations are posted at once on each side',
      );
      await s.hourClose();
      expect.equal(await s.balanced(), [], 'every ledger adds up to zero');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.batch.ac2': async ({ h, expect }) => {
    const s = await standIn(h, { refillChunk: 10_000_000n });
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 250_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 1_000_000_000n, agencyLedger(a, 'USD'));
      const reserved: bigint[] = [];
      let refused = false;
      for (let k = 1; k <= 30 && !refused; k++) {
        const batch = await s.w.reserveBatch({ subAccountId: acme, opId: `cmp-9-${a}:batch-${k}`, item: 'sms.out', units: 1_000n });
        if (batch.status === 'refused') refused = true;
        else reserved.push(batch.units);
      }
      const total = reserved.reduce((x, y) => x + y, 0n);
      expect.equal([reserved.length, reserved.at(-1), total], [26, 100n, 25_100n], 'the last batch shrinks to the 100 texts that fit');
      expect.ok(refused, 'then not one more fits and the send pauses');
      expect.equal(30_000n - total, 4_900n, '4,900 texts are neither sent nor reserved');
      expect.equal((await s.row(code.wallet(a))).available, 0n, "Harbor's row is drained");
      expect.equal(await s.balanced(), [], 'no row goes below zero and every reservation was within its limit');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.batch.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      const op = `cmp-empty-${a}`;
      const batch = await s.w.reserveBatch({ subAccountId: acme, opId: op, item: 'sms.out', units: 200n });
      expect.equal(batch.status === 'refused' ? batch.reason : batch.status, 'wallet_empty', 'no batch is reserved: the Wallet is empty');
      expect.equal(await count(h, 'select count(*) as n from wallet.permit where op_id like $1', [`${op}:%`]), 0, 'nothing can be sent');
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;
