// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { OWNER, accountScope, usd } from '../_support/money.ts';
import { P, as } from '../_support/platform.ts';
import { ADMIN, R, call, done, mentions, rest } from '../_support/steps.ts';
import { acmeCap, fundHarbor, setAcmeDaily } from '../_support/wallet-sends.ts';
import { W, accountWallet, sliceOf } from '../_support/wallet-tools.ts';
import { code, standIn } from '../_support/wallet.ts';
import { BULK_TOOLS, HOUR, exactlyOnce, jobOf, later, recipients, sentCount, settled, sms, start, untilJob, untilTexts, type Recipients } from './bulk-send.ts';

const SEND = sms('Your order is ready');
const WALLET_TOOLS = ['wallet.get', 'wallet.caps.get', 'wallet.caps.update', 'wallet.topups.create', 'needs-attention.list'] as const;
const TOOLS = [...BULK_TOOLS, ...WALLET_TOOLS];

async function price(h: Harness, expect: Expect): Promise<number> {
  const one = await recipients(h, expect, 1);
  const before = (await acmeCap(h, expect)).spentToday.amountMicros;
  const job = await start(h, expect, { kind: 'contact', selection: { ids: one.ids }, action: SEND }, 'texting one new Contact');
  await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the one text going');
  const spent = (await acmeCap(h, expect)).spentToday.amountMicros - before;
  expect.ok(spent > 0, `a text costs something: ${spent}`);
  return spent;
}

async function harborHolds(h: Harness, micros: bigint): Promise<void> {
  const s = await standIn(h);
  try {
    for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
    await s.set(code.wallet(s.accountId), micros);
  } finally {
    await s.close();
  }
}

async function shortOfMoney(h: Harness, expect: Expect): Promise<{ set: Recipients; mark: number; id: string }> {
  const each = await price(h, expect);
  const set = await recipients(h, expect, 6);
  await harborHolds(h, BigInt(3 * each + Math.floor(each / 2)));
  const mark = h.fakes.sms.sent.length;
  const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'texting the 6');
  await untilJob(h, expect, rest(h, 'Sam'), job.id, (j) => j.status === 'waiting' || settled(j), 'the send stopping for money');
  return { set, mark, id: job.id };
}

async function harborAttention(h: Harness, expect: Expect) {
  return (await done(expect, as(h, OWNER, null), P.NeedsAttentionList, { wholeAccount: true }, "reading Harbor's Needs attention")).items;
}

export const uses: BindingFile['uses'] = {
  'contacts.bulk.funds.ac1': [...TOOLS, 'records.bulk.cancel'],
  'contacts.bulk.funds.ac2': TOOLS,
  'contacts.bulk.funds.ac3': TOOLS,
  'contacts.bulk.funds.ac4': TOOLS,
  'contacts.bulk.funds.ac5': [...TOOLS, 'approvals.list'],
};

export default {
  'contacts.bulk.funds.ac1': async ({ h, expect }) => {
    await fundHarbor(h);
    const each = await price(h, expect);
    const set = await recipients(h, expect, 300);
    const acme = h.world.subAccount('Acme').id;
    const before = sliceOf(await accountWallet(h, expect), acme).reserved;
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: { size: 100, everyMinutes: 60 } }, 'texting 300 in batches of 100 an hour');
    try {
      await untilTexts(h, mark, set.phones, 100, 'the first batch');
      await later(h, HOUR / 2);
      const reserved = sliceOf(await accountWallet(h, expect), acme).reserved - before;
      expect.ok(reserved <= 2 * 100 * each, `until the next batch is due, at most one batch of 100 texts is reserved: ${reserved} micros, one text ${each}`);
      expect.equal(sentCount(h, mark, set.phones), 100, 'and only the first batch has gone');
    } finally {
      await done(expect, rest(h, 'Sam'), R.BulkCancel, { id: job.id }, 'cancelling the rest of the send');
    }
  },
  'contacts.bulk.funds.ac2': async ({ h, expect }) => {
    try {
      const run = await shortOfMoney(h, expect);
      const job = await jobOf(expect, rest(h, 'Sam'), run.id);
      expect.equal(sentCount(h, run.mark, run.set.phones), 3, '3 are sent');
      expect.equal([job.status, job.notStarted, job.failed], ['waiting', 3, 0], 'the send waits for money with 3 not started and none failed');
      expect.equal(job.waitingFor?.kind, 'wallet', 'and says it waits for money in the Wallet');
      const items = await harborAttention(h, expect);
      expect.ok(items.some((i) => /wallet/i.test(`${i.title} ${i.detail}`) && /empty|fund|top/i.test(`${i.title} ${i.detail}`)), `Needs attention says the Wallet is empty: ${JSON.stringify(items.map((i) => i.title))}`);
    } finally {
      await fundHarbor(h);
    }
  },
  'contacts.bulk.funds.ac3': async ({ h, expect }) => {
    try {
      const run = await shortOfMoney(h, expect);
      await done(expect, accountScope(h, OWNER), W.TopUpCreate, { amount: usd(25) }, 'the Owner tops up');
      const item = (await harborAttention(h, expect)).find((i) => /paused|waiting|resume/i.test(`${i.title} ${i.detail} ${i.fix.label}`) && i.fix.tool !== null);
      expect.ok(item !== undefined, 'Needs attention offers to resume the send');
      if (item?.fix.tool) expect.done(await as(h, OWNER, 'Acme').call(item.fix.tool, item.fix.input), 'resuming it from Needs attention');
      await untilJob(h, expect, rest(h, 'Sam'), run.id, settled, 'the send finishing');
      exactlyOnce(expect, h, run.mark, run.set.phones, 'the other 3 get the SMS, and nobody gets it twice');
    } finally {
      await fundHarbor(h);
    }
  },
  'contacts.bulk.funds.ac4': async ({ h, expect }) => {
    await fundHarbor(h);
    const each = await price(h, expect);
    const set = await recipients(h, expect, 6);
    await setAcmeDaily(h, expect, (await acmeCap(h, expect)).spentToday.amountMicros + 3 * each + Math.floor(each / 2));
    try {
      const mark = h.fakes.sms.sent.length;
      const sam = rest(h, 'Sam');
      const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'texting the 6');
      const waiting = await untilJob(h, expect, sam, job.id, (j) => j.status === 'waiting' || settled(j), 'the send stopping at the cap');
      expect.equal(sentCount(h, mark, set.phones), 3, '3 are sent');
      expect.equal([waiting.status, waiting.waitingFor?.kind], ['waiting', 'cap'], 'and the send waits at the cap');
      mentions(expect, waiting.waitingFor?.detail ?? '', ['cap'], 'naming the cap');
      await later(h, 24 * HOUR);
      await untilJob(h, expect, sam, job.id, settled, 'the send carrying on the next day');
      exactlyOnce(expect, h, mark, set.phones, 'the next day the other 3 go by themselves, and nobody gets it twice');
    } finally {
      await setAcmeDaily(h, expect, null);
    }
  },
  'contacts.bulk.funds.ac5': async ({ h, expect }) => {
    await fundHarbor(h);
    const each = await price(h, expect);
    const set = await recipients(h, expect, 20);
    const asked = async () => (await done(expect, as(h, ADMIN), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list')).approvals.map((a) => a.id);
    const before = new Set(await asked());
    const mark = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 5 * each + Math.floor(each / 2) }).driver('mcp');
    const started = expect.done<{ id: string }>(await call(assistant, R.BulkStart, { kind: 'contact', selection: { ids: set.ids }, action: SEND }), 'the assistant texts 20 Contacts');
    const job = await untilJob(h, expect, assistant, started.id, (j) => j.status === 'waiting' || settled(j), 'the send stopping at the Grant cap');
    expect.equal(sentCount(h, mark, set.phones), 5, '5 are sent');
    expect.equal([job.status, job.notStarted, job.failed], ['waiting', 15, 0], 'the other 15 wait, with none failed');
    expect.equal(job.waitingFor?.kind, 'approval', "for a person's approval to spend past the Grant's cap");
    const fresh = (await asked()).filter((id) => !before.has(id));
    expect.equal(fresh.length, 1, 'one request waits in the Approvals list');
  },
} satisfies Bindings;
