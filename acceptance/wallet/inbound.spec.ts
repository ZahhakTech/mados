// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as W from '../contracts/wallet.ts';
import { scopedKey } from '../_support/platform.ts';
import { call, forbidden } from '../_support/steps.ts';
import { REBILL_TOOLS, rebill, usageOf } from '../_support/wallet-tools.ts';
import { PB2, agencyLedger, code, inbound, standIn, text } from '../_support/wallet.ts';

export const uses: BindingFile['uses'] = {
  'wallet.charge.after.ac3': [...REBILL_TOOLS],
  'wallet.charge.after.ac5': ['keys.create'],
  'wallet.charge.after.ac6': [...REBILL_TOOLS],
};

export default {
  'wallet.charge.after.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      const before = (await usageOf(h, expect, acme)).length;
      await inbound(s, 'Acme', 1);
      expect.equal((await s.row(code.slice(a, acme))).available, -10_000n, "its charge takes Acme's slice below zero");
      const usage = await usageOf(h, expect, acme);
      const event = usage.find((u) => u.item === 'sms.in' && u.direction === 'inbound');
      expect.equal([usage.length - before, event?.outcome, event?.charge?.amountMicros], [1, 'charged', 10_000], 'the text is charged afterwards');
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
  'wallet.charge.after.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await inbound(s, 'Acme', 1);
      const before = await s.row(code.slice(a, acme));
      expect.ok(before.available < 0n, "Acme's slice is below zero");
      await inbound(s, 'Acme', 1);
      expect.equal((await s.row(code.slice(a, acme))).available, before.available - 10_000n, 'STOP is charged like any other text');
    } finally {
      await s.close();
    }
  },
  'wallet.charge.after.ac3': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 15_000n);
      await s.set(code.cw(a, acme), 25_000n, agencyLedger(a, 'USD'));
      const sentAt = s.now();
      const op601 = await text(s, 'Acme', { estimate: 1, settle: false });
      if (op601.reserved.status === 'refused') throw new Error('op-601 was refused');
      await s.w.markAttempted(acme, op601.opId);
      s.advance(72 * 3_600_000 + 60_000);
      await s.w.expireDue();
      await s.w.expireDue();
      await text(s, 'Acme', { estimate: 1, billed: 1 });
      expect.equal([await s.row(code.slice(a, acme)), await s.row(code.cw(a, acme))], [{ available: 5_000n, reserved: 0n }, { available: 5_000n, reserved: 0n }], 'after the expiry and op-602: slice 5_000, Sub-account Wallet 5_000');
      s.advance(24 * 3_600_000);
      await s.prices(PB2);
      const late = await s.w.settle({ subAccountId: acme, opId: op601.opId, provider: 'twilio', providerRef: `SM601-${randomUUID()}`, item: 'sms.out', quantity: 1n, happenedAt: sentAt, direction: 'outbound' });
      expect.equal(late, 'charged_late', 'reconciliation finds it delivered and charges it');
      expect.equal(
        [await s.row(code.slice(a, acme)), await s.row(code.cw(a, acme))],
        [{ available: -5_000n, reserved: 0n }, { available: -15_000n, reserved: 0n }],
        "at pb-1's 10_000, not pb-2's 11_000, though it takes Acme's slice below zero",
      );
      const event = (await usageOf(h, expect, acme)).find((u) => u.opId === op601.opId);
      expect.equal([event?.outcome, event?.charge?.amountMicros, event?.clientCharge?.amountMicros], ['charged_late', 10_000, 20_000], 'usage shows the late charge at the old price');
      const again = await s.w.settle({ subAccountId: acme, opId: op601.opId, provider: 'twilio', providerRef: `SM601-again`, item: 'sms.out', quantity: 1n, happenedAt: sentAt, direction: 'outbound' });
      expect.equal(again, 'replay', 'a repeat of the same result changes nothing');
      expect.equal((await s.row(code.slice(a, acme))).available, -5_000n, 'the slice is unchanged');
      await s.hourClose();
      expect.equal(await s.balanced(), [], 'every ledger adds up to zero');
    } finally {
      await s.close();
    }
  },
  'wallet.charge.after.ac5': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const acme = s.sub('Acme');
      await inbound(s, 'Acme', 1);
      expect.ok((await usageOf(h, expect, acme)).some((u) => u.item === 'sms.in'), 'Acme has an inbound charge today');
      const key = await scopedKey(h, expect, { contacts: ['view'] });
      const outcome = await call(key.driver, W.UsageList, { subAccountId: acme, limit: 200 });
      forbidden(expect, outcome, "the App without view in Billing listing Acme's usage over REST");
      expect.ok(!outcome.ok, 'no usage is returned');
    } finally {
      await s.close();
    }
  },
  'wallet.charge.after.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      for (const sub of ['Birch', 'Cedar']) await s.set(code.slice(a, s.sub(sub)), 0n);
      await s.set(code.wallet(a), 0n);
      await s.set(code.slice(a, acme), 0n);
      await inbound(s, 'Acme', 2);
      const sent = await text(s, 'Acme');
      expect.equal(sent.reserved.status === 'refused' ? sent.reserved.reason : sent.reserved.status, 'wallet_empty', 'nothing is sent: the Wallet is below zero and the row is empty');
      expect.equal((await s.row(code.slice(a, acme))).available, -20_000n, 'nothing is reserved');
    } finally {
      await s.close();
    }
  },
  'wallet.charge.after.ac6': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const ledger = agencyLedger(a, 'USD');
      await rebill(h, expect, s, 'Acme');
      await rebill(h, expect, s, 'Birch');
      await s.set(code.wallet(a), 50_000_000n);
      for (const sub of ['Acme', 'Birch']) await s.set(code.slice(a, s.sub(sub)), 1_000_000n);
      await s.set(code.cw(a, s.sub('Acme')), 0n, ledger);
      await s.set(code.cw(a, s.sub('Birch')), 5_000_000n, ledger);
      await inbound(s, 'Acme', 3);
      expect.ok((await s.row(code.cw(a, s.sub('Acme')))).available < 0n, "Acme's Sub-account Wallet went below zero from inbound texts");
      const birch = await text(s, 'Birch');
      expect.equal(birch.reserved.status, 'reserved', "Birch's text goes as usual");
      const acme = await text(s, 'Acme');
      expect.equal(acme.reserved.status === 'refused' ? acme.reserved.reason : acme.reserved.status, 'client_wallet_empty', "only Acme's rebilled sending is paused");
      expect.equal(await s.balanced(), [], 'every row equals its ledger');
    } finally {
      await s.close();
    }
  },
} satisfies Bindings;
