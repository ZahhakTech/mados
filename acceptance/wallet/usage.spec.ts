// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACME_ADMIN, ACME_USER, OWNER, accountScope, usd } from '../_support/money.ts';
import { R, ada, approvalOf, call, done, forbidden, mentions, poll, refused, rest } from '../_support/steps.ts';
import { SMS_TOOLS, V, aiSeen, nextAiReply, script, withAgent } from '../_support/live-agents.ts';
import { textIn } from '../_support/messaging.ts';
import { fake } from '../_support/fakes.ts';
import * as PL from '../contracts/platform.ts';
import { REBILL_TOOLS, W, rebill, usageOf } from '../_support/wallet-tools.ts';
import { agencyLedger, code, report, standIn, text } from '../_support/wallet.ts';

const today = (): string => new Date().toISOString().slice(0, 10);
const month = (): string => new Date().toISOString().slice(0, 7);

export const uses: BindingFile['uses'] = {
  'wallet.usage.list.ac6': [...SMS_TOOLS, 'own-providers.connect', 'channel-accounts.list'],
  'wallet.usage.list.ac2': [...REBILL_TOOLS],
  'wallet.usage.list.ac5': ['approvals.get'],
  'wallet.usage.list.ac7': ['wallet.topups.create'],
};


export default {
  'wallet.usage.list.ac1': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 5_000_000n);
      const ops: string[] = [];
      for (let i = 0; i < 100; i++) ops.push((await text(s, 'Acme', { estimate: 1, billed: 1 })).opId);
      for (let i = 0; i < 2; i++) {
        const opId = `call-${randomUUID()}`;
        const reserved = await s.w.reserve({ subAccountId: acme, opId, item: 'voice.out', units: 5n });
        if (reserved.status === 'refused') throw new Error('a call was refused');
        await s.w.markAttempted(acme, opId);
        await report(s, 'Acme', opId, `CA-${opId}`, 'voice.out', 3, reserved.reservationId);
        ops.push(opId);
      }
      await s.hourClose();
      const page = await done(expect, accountScope(h, OWNER), W.UsageList, { subAccountId: acme, from: today(), to: today(), limit: 200 }, "Acme's usage for the day");
      const all = await usageOf(h, expect, acme);
      const mine = all.filter((u) => ops.includes(u.opId));
      expect.equal(mine.length, 102, 'each text and call is listed');
      expect.ok(mine.every((u) => u.providerRef !== null && u.priceVersion > 0 && u.charge !== null), 'with its units, price book version and charge, linked to its message or call');
      expect.equal(mine.filter((u) => u.item === 'sms.out').reduce((n, u) => n + (u.charge?.amountMicros ?? 0), 0), 1_000_000, '100 texts at 10_000');
      expect.equal(mine.filter((u) => u.item === 'voice.out').map((u) => [u.units, u.charge?.amountMicros]), [[3, 60_000], [3, 60_000]], 'two 3-minute calls at 20_000 a minute');
      const { rows } = await h.pools.migrator.query<{ t: string }>(
        `select coalesce(sum(amount), 0)::text as t from wallet.transfer where ledger = 'USD' and sub_account_id = $1 and kind in ('settle', 'charge') and hour::date = $2::date`,
        [acme, today()],
      );
      expect.equal(page.totals.charge?.amountMicros, Number(rows[0]?.t ?? 0), "the day's total matches the ledger postings");
    } finally {
      await s.close();
    }
  },
  'wallet.usage.list.ac2': async ({ h, expect }) => {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      await rebill(h, expect, s, 'Acme');
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.cw(a, s.sub('Acme')), 5_000_000n, agencyLedger(a, 'USD'));
      await text(s, 'Acme', { estimate: 1, billed: 1 });
      await text(s, 'Birch', { estimate: 1, billed: 1 });
      for (const d of h.as(ACME_ADMIN, { subAccount: 'Acme' }).drivers) {
        const usage = await done(expect, d, W.UsageList, { limit: 200 }, `over ${d.surface}: Acme's Admin opens usage`);
        expect.ok(usage.usage.length > 0 && usage.usage.every((u) => u.subAccountId === s.sub('Acme')), 'only Acme\'s usage');
        expect.ok(usage.usage.every((u) => u.charge === null && u.clientCharge !== null) && usage.totals.charge === null, "at Harbor's prices, with no sign of ours");
        refused(expect, await call(d, W.UsageList, { subAccountId: s.sub('Birch') }), 'not_found', "Birch's usage by id");
      }
    } finally {
      await s.close();
    }
  },
  'wallet.usage.list.ac3': async ({ h, expect }) => {
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.UsageList, {}), `over ${d.surface}`);
  },
  'wallet.usage.list.ac4': async ({ h, expect }) => {
    const cli = h.as(OWNER, { subAccount: null }).driver('cli');
    const message = refused(expect, await cli.call(W.UsageList.name, { from: '2026-05-10', to: '2026-05-01' }), 'invalid_input', 'usage from 10 May to 1 May through the CLI', 'to');
    mentions(expect, message, ['before'], 'the error says the range ends before it starts');
  },
  'wallet.usage.list.ac5': async ({ h, expect }) => {
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, W.UsageExport, { from: '2025-11-01', to: today() }), 'the assistant exports a year of usage');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the export waits in the Approvals list, and no file exists until someone approves');
  },
  'wallet.usage.list.ac7': async ({ h, expect }) => {
    const owner = accountScope(h, OWNER);
    const first = await done(expect, owner, W.TopUpCreate, { amount: usd(20) }, 'the first top-up');
    const second = await done(expect, owner, W.TopUpCreate, { amount: usd(30) }, 'the second top-up');
    const receipts = await done(expect, owner, W.ReceiptList, { kind: 'topup', month: month(), limit: 200 }, "this month's receipts");
    for (const t of [first.topUp, second.topUp]) {
      const receipt = receipts.receipts.find((r) => r.topUpId === t.id);
      expect.equal([receipt?.amount, receipt?.tax], [t.amount, t.tax], 'each top-up has a receipt with its tax');
    }
    const statements = await done(expect, owner, W.ReceiptList, { kind: 'statement', month: month() }, "this month's statement");
    expect.ok(statements.receipts.some((r) => r.kind === 'statement' && r.month === month()), "and the month's Wallet charges have a statement");
  },
  'wallet.usage.list.ac6': async ({ h, expect }) => {
    const own = '+12025550186';
    const keys = fake(h, 'carrier').ownAccount('twilio', [own]);
    await done(expect, rest(h, ACME_ADMIN), PL.OwnProviderConnect, { kind: 'phone', provider: 'twilio', keys, accepted: { wordingVersion: 'own-phone-carrier-v1' } }, "connecting Acme's own Twilio account");
    const accounts = (await done(expect, rest(h, ACME_ADMIN), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts;
    const number = accounts.find((c) => c.address === own);
    if (!number) throw new Error(`Acme's own number ${own} is no Channel account: ${accounts.map((c) => c.address).join(', ')}`);
    const acme = h.world.subAccount('Acme').id;
    const a = await ada(h, expect);
    const seen = new Set((await usageOf(h, expect, acme)).map((u) => u.id));
    await withAgent(h, expect, {}, async () => {
      const replies = await aiSeen(h, expect, a.id);
      script(h, [{ text: 'We are open 8 to 6.' }]);
      await textIn(h, expect, { from: a.phone ?? '', to: own, body: 'When are you open?' }, "Ada texts Acme's own number");
      await nextAiReply(h, expect, a.id, replies, "the agent's reply");
    }, number.id);
    const fresh = await poll(async () => {
      const got = (await usageOf(h, expect, acme)).filter((u) => !seen.has(u.id));
      const texts = got.filter((u) => u.item.startsWith('sms'));
      const ai = got.filter((u) => u.item.startsWith('ai') && u.outcome !== 'released');
      return texts.length >= 2 && ai.length > 0 && ai.every((u) => u.outcome !== 'deferred') ? { texts, ai } : null;
    }, 'both texts and the AI reply in the usage');
    for (const t of fresh.texts) {
      expect.equal([t.outcome, t.charge?.amountMicros ?? 0], ['own_key', 0], `the ${t.direction} text shows as sent through Acme's own provider with no provider charge from us`);
    }
    expect.ok(fresh.ai.some((u) => (u.charge?.amountMicros ?? 0) > 0), `the AI reply is charged as usual: ${JSON.stringify(fresh.ai.map((u) => [u.item, u.outcome, u.charge]))}`);
  },
} satisfies Bindings;
