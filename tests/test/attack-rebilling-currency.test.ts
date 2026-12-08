// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Data = Record<string, unknown>;
const at = (owner: string, subAccount: string | null = null) => h.as(owner, { subAccount }).driver('rest');
async function must(owner: string, tool: string, input: unknown): Promise<Data> {
  const out = await at(owner).call(tool, input);
  if (!out.ok) throw new Error(`${owner}: ${tool} failed: ${JSON.stringify(out.error)}`);
  return out.data as Data;
}

async function client(owner: string, currency: string, brandId?: string): Promise<string> {
  const id = String((await must(owner, 'clients.create', { name: `${currency} client ${Math.random().toString(36).slice(2, 8)}`, timeZone: 'UTC', currency, ...(brandId ? { brandId } : {}) }))['id']);
  return withCard(owner, id);
}

async function withCard(owner: string, subAccountId: string): Promise<string> {
  const card = h.makers['wallet.billing-card:subAccount'];
  if (!card) throw new Error('the Wallet module file makes no client with a card');
  await card({ tool: 'rebilling.set', field: 'subAccountId', fakes: h.fakes, subAccountId, made: {}, call: (tool, input) => must(owner, tool, input) });
  return subAccountId;
}

const rebillTexts = (owner: string, subAccountId: string, currency?: string) =>
  at(owner).call('rebilling.set', { target: { subAccountId }, item: 'texts', rebill: true, markupBps: 15_000, ...(currency ? { currency } : {}) });

async function wallets(subAccountId: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: number }>("SELECT count(*)::int AS n FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1", [subAccountId]);
  return rows[0]?.n ?? 0;
}

async function walletCurrency(owner: string, subAccountId: string): Promise<string | null> {
  const got = await must(owner, 'wallet.get', { subAccountId });
  return (got['subAccountWallet'] as { available?: { currency?: string } } | null | undefined)?.available?.currency ?? null;
}

const said = (out: Outcome) => (out.ok ? 'ok' : `${out.error.code}: ${out.error.message}`);

describe("an Account's one rebilling currency", () => {
  it('two own-level settings at once, for Sub-accounts in EUR and GBP: exactly one is accepted, the other refused naming the currency the Account rebills in', async () => {
    const owner = 'Owner of Kestrel';
    const eur = await client(owner, 'EUR');
    const gbp = await client(owner, 'GBP');
    const [first, second] = await Promise.all([rebillTexts(owner, eur), rebillTexts(owner, gbp)]);
    const won = first.ok ? 'EUR' : 'GBP';
    const lost = first.ok ? second : first;
    expect({
      accepted: [first, second].filter((out) => out.ok).length,
      lost: lost.ok ? 'accepted' : { code: lost.error.code, namesTheCurrency: lost.error.message.includes(`rebills in ${won}`) },
      wonWallet: await walletCurrency(owner, first.ok ? eur : gbp),
      lostWallets: await wallets(first.ok ? gbp : eur),
    }).toEqual({ accepted: 1, lost: { code: 'invalid_input', namesTheCurrency: true }, wonWallet: won, lostWallets: 0 });
  });

  it('regression: a setting that rolls back (its entry refused) chooses no currency and opens no Sub-account Wallet: a later setting in another currency is accepted', async () => {
    const owner = 'Owner of Harbor';
    const gbp = await client(owner, 'GBP');
    const eur = await client(owner, 'EUR');
    await h.failActivityLog(h.world.account('Harbor').id);
    const rolled = await rebillTexts(owner, gbp).finally(() => h.clearFaults());
    const left = await wallets(gbp);
    const later = await rebillTexts(owner, eur);
    expect({ rolledBack: rolled.ok ? 'accepted' : 'failed', walletsLeft: left, later: said(later), laterWallet: await walletCurrency(owner, eur) }).toEqual({
      rolledBack: 'failed',
      walletsLeft: 0,
      later: 'ok',
      laterWallet: 'EUR',
    });
  });

  it("straight after an own-level setting, with nothing read or spent first: the client's alert level and automatic top-up are set, and its receipts list opens its Sub-account Wallet", async () => {
    const owner = 'Owner of Harbor';
    const alerted = await client(owner, 'EUR');
    const recharged = await client(owner, 'EUR');
    const cedar = await withCard(owner, h.world.subAccount('Cedar').id);
    const eur = (amountMicros: number) => ({ amountMicros, currency: 'EUR' });
    const set = [said(await rebillTexts(owner, alerted)), said(await rebillTexts(owner, recharged)), said(await rebillTexts(owner, cedar, 'EUR'))];
    const alerts = await at(owner).call('wallet.alerts.update', { subAccountId: alerted, level: eur(20_000_000) });
    const recharge = await at(owner).call('wallet.auto-recharge.update', { subAccountId: recharged, on: true, threshold: eur(10_000_000), amount: eur(50_000_000), monthlyLimit: eur(200_000_000) });
    const receipts = await at(owner, 'Cedar').call('wallet.receipts.list', {});
    expect({ set, alerts: said(alerts), recharge: said(recharge), receipts: said(receipts), cedarWallets: await wallets(cedar) }).toEqual({
      set: ['ok', 'ok', 'ok'],
      alerts: 'ok',
      recharge: 'ok',
      receipts: 'ok',
      cedarWallets: 1,
    });
  });

  it("a Brand's and a Client plan's setting open their Sub-accounts' Wallets in the Account's currency (EUR), not each Sub-account's own (USD)", async () => {
    const owner = 'Owner of Harbor';
    const byPlan = await attackCheck<string | null>('rebilling.ts', "a Client plan rebills Birch's AI: its Wallet's currency", { h, expect: acceptanceExpect });
    const brandId = h.world.brand('Harbor Digital').id;
    await must(owner, 'rebilling.set', { target: { brandId }, item: 'calls', rebill: true, markupBps: 20_000 });
    const byBrand = await client(owner, 'USD', brandId);
    expect({ byPlan, byBrand: await walletCurrency(owner, byBrand) }).toEqual({ byPlan: 'EUR', byBrand: 'EUR' });
  });
});
