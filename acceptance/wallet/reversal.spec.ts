// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { approvedOperator, unapprovedOperator } from '../_support/platform.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { call, done, entries, forbidden, mentions, refused } from '../_support/steps.ts';
import { W, accountWallet, usageOf } from '../_support/wallet-tools.ts';
import { code, standIn, text } from '../_support/wallet.ts';

const OPERATOR_TOOLS = ['wallet.get', 'wallet.usage.list', 'operator-access.request', 'operator-access.decide'];

export const uses: BindingFile['uses'] = {
  'wallet.reversal.ac1': OPERATOR_TOOLS,
  'wallet.reversal.ac2': ['wallet.get', 'wallet.usage.list'],
  'wallet.reversal.ac3': OPERATOR_TOOLS,
  'wallet.reversal.ac4': ['wallet.get', 'wallet.usage.list'],
};

async function charged(h: Harness, expect: Expect, n: number) {
  const s = await standIn(h);
  const ops: string[] = [];
  try {
    await s.set(code.wallet(s.accountId), 10_000_000_000n);
    for (let i = 0; i < n; i++) ops.push((await text(s, 'Acme', { estimate: 1, billed: 1 })).opId);
  } finally {
    await s.close();
  }
  const usage = (await usageOf(h, expect, h.world.subAccount('Acme').id)).filter((u) => ops.includes(u.opId));
  expect.equal(usage.length, n, `the ${n} duplicate charges`);
  return usage;
}

const harbor = (h: Harness) => h.world.account('Harbor').id;

export default {
  'wallet.reversal.ac1': async ({ h, expect }) => {
    const usage = await charged(h, expect, 100);
    const cost = usage.reduce((sum, u) => sum + (u.charge?.amountMicros ?? 0), 0);
    const before = await accountWallet(h, expect);
    const { operator } = await approvedOperator(h, expect, { scope: 'read-write' });
    const reversed = await done(expect, operator.driver('internal'), W.ReversalCreate, { accountId: harbor(h), usageIds: usage.map((u) => u.id), reason: 'Sent twice by our bug' }, 'the Operator reversing the 100 duplicate charges');
    expect.equal(reversed.amount.amountMicros, cost, 'the reversal is what those texts cost');
    expect.equal((await accountWallet(h, expect)).balance.amountMicros, before.balance.amountMicros + cost, "Harbor's row rises by what those texts cost");
    const after = (await usageOf(h, expect, h.world.subAccount('Acme').id)).filter((u) => usage.some((x) => x.id === u.id));
    expect.equal(after.map((u) => [u.id, u.charge?.amountMicros]), usage.map((u) => [u.id, u.charge?.amountMicros]), 'the original charges stay as they were');
    expect.ok((await entries(h, reversed.id)).some((e) => e.principalKind === 'operator' && e.principalId === operator.principal.id), "Harbor's Activity log names the Operator");
  },
  'wallet.reversal.ac2': async ({ h, expect }) => {
    const usage = await charged(h, expect, 2);
    const before = await accountWallet(h, expect);
    const operator = unapprovedOperator(h, 'Harbor', 'Acme');
    forbidden(expect, await call(operator.driver('internal'), W.ReversalCreate, { accountId: harbor(h), usageIds: usage.map((u) => u.id), reason: 'Sent twice by our bug' }), 'the Operator reversing them without Harbor\'s approval');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing changes');
  },
  'wallet.reversal.ac3': async ({ h, expect }) => {
    const usage = await charged(h, expect, 100);
    const before = await accountWallet(h, expect);
    const { operator } = await approvedOperator(h, expect, { scope: 'read-write' });
    const usageIds = [...usage.map((u) => u.id), ...Array.from({ length: 50 }, () => randomUUID())];
    const message = refused(expect, await call(operator.driver('internal'), W.ReversalCreate, { accountId: harbor(h), usageIds, reason: 'Sent twice by our bug' }), 'invalid_input', 'the Operator reversing 150', 'usageIds');
    mentions(expect, message, ['100'], 'the error says only 100 were charged');
    expect.equal((await accountWallet(h, expect)).balance, before.balance, 'nothing changes');
  },
  'wallet.reversal.ac4': async ({ h, expect }) => {
    const s = await standIn(h);
    const ops: string[] = [];
    try {
      await s.set(code.wallet(s.accountId), 10_000_000n);
      for (let i = 0; i < 2; i++) ops.push((await text(s, 'Acme', { estimate: 1, billed: 1 })).opId);
    } finally {
      await s.close();
    }
    const usageIds = (await usageOf(h, expect, h.world.subAccount('Acme').id)).filter((u) => ops.includes(u.opId)).map((u) => u.id);
    expect.equal(usageIds.length, 2, 'the duplicate charges');
    const before = await accountWallet(h, expect);
    for (const d of h.as(OWNER, { subAccount: null }).drivers) {
      const message = refused(expect, await call(d, W.ReversalCreate, { accountId: h.world.account('Harbor').id, usageIds, reason: 'Sent twice by a bug' }), 'forbidden', `over ${d.surface}: the Owner reverses them`);
      mentions(expect, message, ['Operator'], 'only an Operator can reverse a charge, and Harbor can ask for one');
    }
    expect.equal((await accountWallet(h, expect, OWNER, accountScope(h, OWNER))).balance, before.balance, 'nothing changes');
  },
} satisfies Bindings;
