// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { brandId, harborPay, pro, subscribe } from '../_support/account.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { agencyLedger, code, standIn, text, type StandIn } from '../_support/wallet.ts';
import { rebill, usageOf } from '../_support/wallet-tools.ts';

async function textsLine(h: Harness, expect: Expect, subAccountId: string) {
  const list = expect.done<{ lines: { item: string; rebilled: boolean; from: string }[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId }), 'the price list');
  const line = list.lines.find((l) => l.item === 'texts');
  return line ? { rebilled: line.rebilled, from: line.from } : null;
}

export async function textCharge(h: Harness, expect: Expect, s: StandIn, name: string): Promise<{ refused: boolean; charged: number }> {
  const a = s.accountId;
  const sub = s.sub(name);
  await s.w.reloadPrices();
  s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
  await s.set(code.wallet(a), 50_000_000n);
  await s.set(code.slice(a, sub), 1_000_000n);
  const sent = await text(s, name, { estimate: 1, billed: 1 });
  const usage = await usageOf(h, expect, sub);
  return { refused: sent.reserved.status === 'refused', charged: usage.find((u) => u.opId === sent.opId)?.clientCharge?.amountMicros ?? 0 };
}

export async function freshClient(h: Harness, expect: Expect): Promise<{ name: string; id: string }> {
  const name = `Lakeside Physio ${Math.random().toString(36).slice(2, 7)}`;
  const made = expect.done<{ id: string }>(await accountScope(h, OWNER).call('clients.create', { name, timeZone: 'UTC', brandId: brandId(h) }), 'a new client');
  return { name, id: made.id };
}

const checks: AttackChecks = {
  async 'Acme at 2x then Birch at 3x: what Acme is charged'({ h, expect }): Promise<{ priceListMarkup: number | null | undefined; charged: number | undefined }> {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme', { markupBps: 20_000 });
      await rebill(h, expect, s, 'Birch', { markupBps: 30_000 });
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const list = expect.done<{ lines: { item: string; markupBps: number | null }[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId: acme }), "Acme's price list");
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const usage = await usageOf(h, expect, acme);
      return { priceListMarkup: list.lines.find((l) => l.item === 'texts')?.markupBps, charged: usage.find((u) => u.opId === sent.opId)?.clientCharge?.amountMicros };
    } finally {
      await s.close();
    }
  },

  async "Birch stops rebilling: what Acme is charged"({ h, expect }): Promise<{ charged: number | undefined }> {
    const s = await standIn(h);
    try {
      const a = s.accountId;
      const acme = s.sub('Acme');
      await rebill(h, expect, s, 'Acme', { markupBps: 20_000 });
      await rebill(h, expect, s, 'Birch', { markupBps: 20_000 });
      expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { subAccountId: s.sub('Birch') }, item: 'texts', rebill: false }), "Birch's texts no longer rebilled");
      await s.w.reloadPrices();
      s.advance(Math.max(1, Date.now() + 1 - s.now().getTime()));
      await s.set(code.wallet(a), 50_000_000n);
      await s.set(code.slice(a, acme), 1_000_000n);
      await s.set(code.cw(a, acme), 5_000_000n, agencyLedger(a, 'USD'));
      const sent = await text(s, 'Acme', { estimate: 1, billed: 1 });
      const usage = await usageOf(h, expect, acme);
      return { charged: usage.find((u) => u.opId === sent.opId)?.clientCharge?.amountMicros };
    } finally {
      await s.close();
    }
  },

  async "the Brand rebills calls: Cedar's price list and Wallets"({ h, expect }): Promise<{ shown: unknown[]; subWallets: number | undefined }> {
    const s = await standIn(h);
    try {
      const cedar = s.sub('Cedar');
      expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item: 'calls', rebill: true, markupBps: 20_000 }), "'Harbor Digital' rebilling calls at 2x");
      const list = expect.done<{ lines: { item: string; rebilled: boolean; markupBps: number | null; from: string }[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId: cedar }), "Cedar's price list");
      const calls = list.lines.find((l) => l.item === 'calls');
      expect.done(await accountScope(h, OWNER).call('wallet.get', { subAccountId: cedar }), "reading Cedar's Wallet");
      const { rows } = await h.pools.migrator.query<{ n: number }>("SELECT count(*)::int AS n FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1", [cedar]);
      return { shown: [calls?.rebilled, calls?.markupBps, calls?.from], subWallets: rows[0]?.n };
    } finally {
      await s.close();
    }
  },

  async "a Client plan rebills Birch's AI: its Wallet's currency"({ h, expect }): Promise<string | null> {
    const plan = await pro(h, expect);
    await subscribe(h, expect, 'Birch', plan.id);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { clientPlanId: plan.id }, item: 'ai', rebill: true, markupBps: 20_000 }), "'Pro' rebilling AI at 2x");
    const got = expect.done<{ subAccountWallet?: { available?: { currency?: string } } | null }>(await accountScope(h, OWNER).call('wallet.get', { subAccountId: h.world.subAccount('Birch').id }), "Birch's Wallet");
    return got.subAccountWallet?.available?.currency ?? null;
  },
  async "the Brand rebills texts, a client's own no: its price list and charge"({ h, expect }) {
    await harborPay(h, expect);
    const c = await freshClient(h, expect);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item: 'texts', rebill: true, markupBps: 20_000 }), "'Harbor Digital' rebilling texts at 2x");
    const before = await textsLine(h, expect, c.id);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { subAccountId: c.id }, item: 'texts', rebill: false }), "the client's texts not rebilled");
    const s = await standIn(h, { accountId: h.world.account('Harbor').id });
    try {
      return { before, after: await textsLine(h, expect, c.id), ...(await textCharge(h, expect, s, c.name)) };
    } finally {
      await s.close();
    }
  },

  async "a client's own no before its Brand rebills texts: its price list and charge"({ h, expect }) {
    await harborPay(h, expect);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item: 'texts', rebill: false }), "'Harbor Digital' not rebilling texts");
    const c = await freshClient(h, expect);
    const before = await textsLine(h, expect, c.id);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { subAccountId: c.id }, item: 'texts', rebill: false }), "the client's texts not rebilled");
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item: 'texts', rebill: true, markupBps: 20_000 }), "then 'Harbor Digital' rebilling texts at 2x");
    const s = await standIn(h, { accountId: h.world.account('Harbor').id });
    try {
      return { before, after: await textsLine(h, expect, c.id), ...(await textCharge(h, expect, s, c.name)) };
    } finally {
      await s.close();
    }
  },

  async "a bulk no for one item leaves the clients' other items following the Brand"({ h, expect }) {
    await harborPay(h, expect);
    for (const item of ['texts', 'calls'] as const) {
      expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item, rebill: true, markupBps: 20_000 }), `'Harbor Digital' rebilling ${item} at 2x`);
    }
    const clients = [await freshClient(h, expect), await freshClient(h, expect)];
    const job = expect.done<{ id: string }>(await accountScope(h, OWNER).call('clients.bulk.start', { subAccountIds: clients.map((c) => c.id), change: { rebilling: { item: 'calls', rebill: false } } }), 'calls not rebilled for both, in bulk');
    for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((done) => setTimeout(done, 200))) {
      const now = expect.done<{ status: string }>(await accountScope(h, OWNER).call('clients.bulk.get', { id: job.id }), 'the bulk job');
      if (now.status === 'finished') break;
    }
    const lines = async (id: string) => {
      const list = expect.done<{ lines: { item: string; rebilled: boolean; from: string }[] }>(await accountScope(h, OWNER).call('rebilling.get', { subAccountId: id }), 'the price list');
      return Object.fromEntries(list.lines.filter((l) => l.item === 'texts' || l.item === 'calls').map((l) => [l.item, { rebilled: l.rebilled, from: l.from }]));
    };
    return Promise.all(clients.map((c) => lines(c.id)));
  },

  async "a Client plan's no over its Brand's yes: Cedar's price list and charge"({ h, expect }) {
    await harborPay(h, expect);
    const plan = await pro(h, expect);
    await subscribe(h, expect, 'Cedar', plan.id);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { brandId: brandId(h) }, item: 'texts', rebill: true, markupBps: 20_000 }), "'Harbor Digital' rebilling texts at 2x");
    const cedar = h.world.subAccount('Cedar').id;
    const before = await textsLine(h, expect, cedar);
    expect.done(await accountScope(h, OWNER).call('rebilling.set', { target: { clientPlanId: plan.id }, item: 'texts', rebill: false }), "'Pro' not rebilling texts");
    const s = await standIn(h);
    try {
      return { before, after: await textsLine(h, expect, cedar), ...(await textCharge(h, expect, s, 'Cedar')) };
    } finally {
      await s.close();
    }
  },
};

export default checks;
