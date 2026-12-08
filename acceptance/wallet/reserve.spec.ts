// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { boot, type Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { handOver } from '../_support/account.ts';
import { RetryableAbort } from '../../packages/modules/wallet/src/db.ts';
import { ACME_ADMIN } from '../_support/money.ts';
import { R, ada, approvalOf, call, done } from '../_support/steps.ts';
import { V, channelAccount } from '../_support/messaging.ts';
import { CAP_SEND_TOOLS, fundHarbor } from '../_support/wallet-sends.ts';
import { REBILL_TOOLS, W, accountWallet, count, rebill, reservation, usageOf } from '../_support/wallet-tools.ts';
import { agencyLedger, code, report, standIn, text, type StandIn } from '../_support/wallet.ts';

async function example1Rows(s: StandIn): Promise<void> {
  const a = s.accountId;
  await s.set(code.wallet(a), 50_000_000n);
  await s.set(code.slice(a, s.sub('Acme')), 1_000_000n);
  await s.set(code.cw(a, s.sub('Acme')), 5_000_000n, agencyLedger(a, 'USD'));
}

const READS = ['wallet.get', 'wallet.reservations.get', 'wallet.usage.list'];

export const uses: BindingFile['uses'] = {
  'wallet.reserve.ac1': [...REBILL_TOOLS, ...READS],
  'wallet.reserve.ac2': [...REBILL_TOOLS, ...READS],
  'wallet.reserve.ac3': [...REBILL_TOOLS, ...READS],
  'wallet.reserve.ac4': [...READS],
  'wallet.reserve.ac5': [...READS],
  'wallet.reserve.ac7': [...READS],
  'wallet.reserve.ac8': [...REBILL_TOOLS, ...READS],
  'wallet.reserve.ac6': [...READS, ...CAP_SEND_TOOLS, 'approvals.get'],
  'wallet.reserve.ac9': ['handovers.start', 'handovers.accept', 'handovers.get'],
  'wallet.reserve.ac10': [...CAP_SEND_TOOLS],
  'wallet.reserve.ac11': ['handovers.start', 'handovers.accept', 'handovers.get'],
};

async function birchHandedOver<T>(fn: (h: Harness, harbor: StandIn, juniper: StandIn) => Promise<T>): Promise<T> {
  const h = await boot({ engine: true });
  const harbor = await standIn(h);
  const juniper = await standIn(h, { account: 'Juniper' });
  try {
    await harbor.set(code.wallet(harbor.accountId), 50_000_000n);
    await harbor.set(code.slice(harbor.accountId, harbor.sub('Birch')), 1_000_000n);
    return await fn(h, harbor, juniper);
  } finally {
    await juniper.close();
    await harbor.close();
    await h.close();
  }
}


export default {
  'wallet.reserve.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await example1Rows(s);
      const before = await accountWallet(h, expect);
      const sent = await text(s, 'Acme', { estimate: 2, billed: 1 });
      if (sent.reserved.status === 'refused') throw new Error('the text was refused');
      expect.equal([sent.reserved.amount, sent.reserved.subAmount], [20_000n, 40_000n], "Acme's slice and Sub-account Wallet each reserve 2 segments");
      expect.equal(sent.settled, 'settled', 'the delivery report settles it');
      const r = await reservation(h, expect, sent.reserved.reservationId);
      expect.equal(
        { state: r.state, slice: r.slice, sub: r.subAccountWallet },
        {
          state: 'settled',
          slice: { reserved: { amountMicros: 20_000, currency: 'USD' }, settled: { amountMicros: 10_000, currency: 'USD' }, released: { amountMicros: 10_000, currency: 'USD' } },
          sub: { reserved: { amountMicros: 40_000, currency: 'USD' }, settled: { amountMicros: 20_000, currency: 'USD' }, released: { amountMicros: 20_000, currency: 'USD' } },
        },
        'then settle 1 and release 1 on each',
      );
      expect.equal([(await s.row(code.slice(a, acme))), (await s.row(code.cw(a, acme)))], [{ available: 990_000n, reserved: 0n }, { available: 4_980_000n, reserved: 0n }], 'rows: slice 990_000 / 0; Sub-account Wallet 4_980_000 / 0');
      const after = await accountWallet(h, expect);
      expect.equal(before.balance.amountMicros - after.balance.amountMicros, 10_000, "Harbor's balance falls by exactly one segment at our price");
      await s.hourClose();
      expect.equal(await s.balanced(), [], 'every ledger adds up to zero');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await example1Rows(s);
      const sent = await text(s, 'Acme', { estimate: 2, billed: 1 });
      if (sent.reserved.status === 'refused') throw new Error('the text was refused');
      const rows = [await s.row(code.slice(a, acme)), await s.row(code.cw(a, acme))];
      const lines = await count(h, 'select count(*) as n from wallet.line');
      const wallet = await accountWallet(h, expect);
      expect.equal(await report(s, 'Acme', sent.opId, sent.providerRef, 'sms.out', 1, sent.reserved.reservationId), 'replay', 'the same delivery report again is a replay');
      expect.equal(await count(h, 'select count(*) as n from wallet.line'), lines, 'no new line');
      expect.equal([await s.row(code.slice(a, acme)), await s.row(code.cw(a, acme))], rows, 'no change to any row');
      expect.equal((await accountWallet(h, expect)).balance, wallet.balance, 'no change to the balance');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    const other = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await other.w.reloadPrices();
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 15_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const reservedBefore = (await s.row(code.slice(a, acme))).reserved;
      const [one, two] = await Promise.all([text(s, 'Acme', { settle: false }), text(other, 'Acme', { settle: false })]);
      expect.equal([one.reserved.status, two.reserved.status].sort(), ['refused', 'reserved'], 'one reserves and sends; the other rolls back and its text is not sent');
      const refused = one.reserved.status === 'refused' ? one.reserved : two.reserved;
      expect.equal(refused.status === 'refused' ? refused.reason : null, 'wallet_empty', 'it found nothing to refill');
      expect.equal(await s.row(code.slice(a, acme)), { available: 5_000n, reserved: reservedBefore + 10_000n }, 'the same money is never spent twice');
      expect.equal(await s.balanced(), [], 'every row equals its ledger, and the replay audit finds no reservation past its limit');
    } finally {
      await other.close();
      await s.close();
    }
  },
  'wallet.reserve.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      const before = await s.row(code.slice(a, acme));
      const sent = await text(s, 'Acme');
      expect.equal(sent.reserved.status === 'refused' ? sent.reserved.reason : sent.reserved.status, 'wallet_empty', 'nothing is reserved: the Wallet is empty');
      expect.equal(await count(h, 'select count(*) as n from wallet.reservation where op_id = $1', [sent.opId]), 0, 'and nothing is sent');
      expect.equal(await s.row(code.slice(a, acme)), before, "Acme's slice is unchanged");
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 10_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      const op501 = await text(s, 'Acme', { estimate: 2, settle: false });
      const op502 = await text(s, 'Acme', { estimate: 1, settle: false });
      if (op501.reserved.status === 'refused' || op502.reserved.status === 'refused') throw new Error('a text was refused');
      expect.ok(await s.w.markAttempted(acme, op501.opId), 'the worker records its attempt for op-501, then crashes');
      s.advance(15 * 60_000 + 1_000);
      await s.w.expireDue();
      const r502 = await reservation(h, expect, op502.reserved.reservationId);
      const r501 = await reservation(h, expect, op501.reserved.reservationId);
      expect.equal([r502.state, r502.slice?.released.amountMicros], ['expired', 10_000], 'the unattempted text is cancelled and its 10_000 released');
      expect.equal(await s.w.markAttempted(acme, op502.opId), false, 'and it never sends');
      expect.equal([r501.state, r501.slice?.reserved.amountMicros, r501.slice?.released.amountMicros], ['unknown', 20_000, 0], 'the attempted one keeps its 20_000 reserved');
      expect.equal(await report(s, 'Acme', op501.opId, `SM501-${randomUUID()}`, 'sms.out', 1, op501.reserved.reservationId), 'settled', 'reconciliation finds it delivered, 1 segment');
      const settled = await reservation(h, expect, op501.reserved.reservationId);
      expect.equal([settled.state, settled.slice?.settled.amountMicros, settled.slice?.released.amountMicros], ['settled', 10_000, 10_000], 'and settles it: 10_000 posted, 10_000 released');
      await s.hourClose();
      expect.equal(await s.balanced(), [], 'every ledger adds up to zero');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac6': async ({ h, expect }) => {
    await fundHarbor(h);
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    const acme = h.world.subAccount('Acme').id;
    const reservedBefore = (await accountWallet(h, expect)).slices.find((x) => x.subAccountId === acme)?.reserved.amountMicros ?? 0;
    const usageBefore = (await usageOf(h, expect, acme)).length;
    const smsBefore = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1 }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, V.Send, { contactId: a.id, channel: 'sms', channelAccountId: main.id, body: 'Your order is ready' }), 'the assistant sends a text past its cap');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', "the send waits in the Approvals list");
    await h.engine?.settle();
    expect.equal(h.fakes.sms.sent.length, smsBefore, 'nothing is sent until someone approves');
    expect.equal((await accountWallet(h, expect)).slices.find((x) => x.subAccountId === acme)?.reserved.amountMicros ?? 0, reservedBefore, 'and nothing is reserved');
    expect.equal((await usageOf(h, expect, acme)).length, usageBefore, 'and nothing is used');
  },
  'wallet.reserve.ac7': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 10_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      let aborted = 0;
      s.w.faults.afterSliceMoves = (sub) => {
        if (sub === acme && aborted++ === 0) throw new RetryableAbort('the database aborts after the slice update');
        return Promise.resolve();
      };
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      s.w.faults = {};
      expect.ok(aborted >= 1, 'the abort happened');
      expect.equal(sent.reserved.status, 'reserved', 'the retry under the same operation id commits');
      const again = await s.w.reserve({ subAccountId: acme, opId: sent.opId, item: 'sms.out', units: 1n });
      expect.equal(again.status, 'replay', 'a second retry replays');
      expect.equal(await count(h, 'select count(*) as n from wallet.reservation where op_id = $1', [sent.opId]), 1, 'one reservation');
      expect.equal(await count(h, 'select count(*) as n from wallet.usage_event where op_id = $1', [sent.opId]), 1, 'one usage event, no duplicate');
      expect.equal((await usageOf(h, expect, acme)).filter((u) => u.opId === sent.opId).length, 1, 'usage lists it once');
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac8': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      await example1Rows(s);
      const alerts = await count(h, 'select count(*) as n from wallet.internal_alert');
      const sent = await text(s, 'Acme', { estimate: 2, billed: 3 });
      expect.ok(sent.settled !== null, 'the provider bills 3 segments');
      expect.ok((await count(h, 'select count(*) as n from wallet.internal_alert')) > alerts, 'an internal alert is raised');
      const owner = (await usageOf(h, expect, acme)).find((u) => u.opId === sent.opId);
      expect.equal([owner?.units, owner?.charge?.amountMicros, owner?.clientCharge?.amountMicros], [3, 30_000, 60_000], 'the reserved 2 settle and the third is charged as its own line');
      const seen = (await usageOf(h, expect, acme, h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest'))).find((u) => u.opId === sent.opId);
      expect.equal([seen?.charge, seen?.clientCharge?.amountMicros], [null, 60_000], 'Acme sees only the charges at the Account\'s prices');
      expect.ok(!JSON.stringify(await done(expect, h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest'), W.UsageList, {}, 'Acme reads usage')).includes('alert'), 'and nothing of the alert');
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.reserve.ac9': async ({ expect }) => {
    await birchHandedOver(async (h, harbor, juniper) => {
      const birch = harbor.sub('Birch');
      const slice = code.slice(harbor.accountId, birch);
      const before = (await harbor.row(slice)).available;
      const held = await harbor.w.reserve({ subAccountId: birch, opId: `op-${randomUUID()}`, item: 'sms.out', units: 1n });
      const other = await harbor.w.reserve({ subAccountId: harbor.sub('Acme'), opId: `op-${randomUUID()}`, item: 'sms.out', units: 1n });
      if (held.status === 'refused' || other.status === 'refused') throw new Error('a text was refused');
      const juniperBefore = (await juniper.w.balance(juniper.accountId)).total;
      await handOver(h, expect, 'Birch', 'Harbor', 'Juniper');
      harbor.advance(20 * 60_000);
      await harbor.w.expireDue();
      const { rows } = await h.pools.migrator.query<{ id: string; state: string }>('SELECT id, state FROM wallet.reservation WHERE id = ANY ($1)', [[held.reservationId, other.reservationId]]);
      const state = (id: string) => rows.find((r) => r.id === id)?.state;
      expect.equal([state(held.reservationId), state(other.reservationId)], ['expired', 'expired'], "Birch's reservation expires, and so does every other one past its deadline");
      expect.equal((await harbor.row(slice)).available, before, "the held money goes back to Harbor's slice for Birch");
      expect.equal((await juniper.w.balance(juniper.accountId)).total, juniperBefore, "Juniper's Wallet is untouched");
    });
  },
  'wallet.reserve.ac11': async ({ expect }) => {
    await birchHandedOver(async (h, harbor, juniper) => {
      const birch = harbor.sub('Birch');
      const slice = code.slice(harbor.accountId, birch);
      const sent = await text(harbor, 'Birch', { estimate: 1, settle: false });
      if (sent.reserved.status === 'refused') throw new Error('the text was refused');
      await harbor.w.markAttempted(birch, sent.opId);
      const juniperBefore = (await juniper.w.balance(juniper.accountId)).total;
      await handOver(h, expect, 'Birch', 'Harbor', 'Juniper');
      const before = (await harbor.row(slice)).available;
      const settled = await report(harbor, 'Birch', sent.opId, sent.providerRef, 'sms.out', 1, sent.reserved.reservationId);
      const charged = await harbor.w.charge({ subAccountId: birch, accountId: harbor.accountId, opId: `in-${randomUUID()}`, provider: 'twilio', providerRef: `SMIN${randomUUID().replace(/-/g, '')}`, item: 'sms.in', quantity: 1n, direction: 'inbound' });
      const { rows } = await h.pools.migrator.query<{ state: string; account_id: string }>('SELECT state, account_id::text FROM wallet.reservation WHERE id = $1', [sent.reserved.reservationId]);
      expect.equal([settled, rows[0]?.state, rows[0]?.account_id], ['settled', 'settled', harbor.accountId], "the text is charged once to Harbor's slice for Birch, from the money its reservation held there");
      expect.ok(charged !== undefined, 'the other usage is charged');
      expect.ok((await harbor.row(slice)).available < before, "the other usage is charged to Harbor's slice for Birch");
      expect.equal((await juniper.w.balance(juniper.accountId)).total, juniperBefore, "Juniper's Wallet is untouched");
    });
  },
  'wallet.reserve.ac10': async ({ h, expect }) => {
    await fundHarbor(h);
    const a = await ada(h, expect);
    const account = await channelAccount(h, expect, 'Acme main number');
    const texts = ['a'.repeat(306), `${'b'.repeat(70)}\u{1F600}`, 'c'.repeat(160)];
    await done(expect, h.as('Sam', { subAccount: 'Acme' }).driver('rest'), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body: 'Hi' }, 'a first text to Ada');
    const acme = h.world.subAccount('Acme').id;
    const heldIds = async () => (await h.pools.migrator.query<{ id: string }>("SELECT id FROM wallet.reservation WHERE sub_account_id = $1 AND op_id LIKE 'conversations.send:%'", [acme])).rows.map((r) => r.id);
    const held: { id: string; units: number }[] = [];
    for (const body of texts) {
      const before = new Set(await heldIds());
      await done(expect, h.as('Sam', { subAccount: 'Acme' }).driver('rest'), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: account.id, body }, `texting Ada ${[...body].length} characters`);
      const { rows } = await h.pools.migrator.query<{ id: string; units: string }>("SELECT id, units::text AS units FROM wallet.reservation WHERE sub_account_id = $1 AND op_id LIKE 'conversations.send:%' AND NOT (id = ANY ($2))", [acme, [...before]]);
      expect.equal(rows.length, 1, `one reservation for the text of ${[...body].length} characters`);
      held.push({ id: rows[0]?.id ?? '', units: Number(rows[0]?.units) });
    }
    const chargedOf = async () => {
      const { rows } = await h.pools.migrator.query<{ reservation_id: string; quantity: string }>('SELECT reservation_id, quantity::text AS quantity FROM wallet.usage_event WHERE reservation_id = ANY ($1)', [held.map((r) => r.id)]);
      return held.map((r) => rows.find((u) => u.reservation_id === r.id)?.quantity).map((q) => (q === undefined ? undefined : Number(q)));
    };
    let charged = await chargedOf();
    for (let i = 0; i < 40 && charged.some((u) => u === undefined); i++) {
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 500));
      charged = await chargedOf();
    }
    expect.equal(held.map((r) => r.units), [2, 2, 1], 'each text is reserved for its segments: 2 of 153 letters, 2 with an emoji (67 a segment once split), 1');
    expect.equal(charged, [2, 2, 1], 'and charged for them, as the carrier bills them');
  },
} satisfies Bindings;

