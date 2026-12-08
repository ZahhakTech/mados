// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { OWNER, code, connect, ok, payAccount, rest, said, type Money, type PaymentAccount } from './attack-payments.ts';
import { bootLifecycle } from './attack-payments-lifecycle.ts';

interface TheirPrice {
  id: string;
  amountMicros: number;
  currency: string;
  recurring: { interval: 'day' | 'week' | 'month' | 'year'; every: number } | null;
}
interface TheirProduct {
  id: string;
  name: string;
  description: string | null;
  prices: TheirPrice[];
}
interface Imported {
  products: { id: string; providerProductId: string; name: string; result: string; pricesAdded: number }[];
  skipped: { providerProductId: string; name: string; reason: string }[];
  cursor: string | null;
}
interface Listed {
  id: string;
  name: string;
  description: string | null;
  prices: { id: string; amount: Money; recurring: { interval: string; every: number } | null; active: boolean }[];
}

const one = (id: string, dollars: number, currency = 'USD'): TheirPrice => ({ id, amountMicros: Math.round(dollars * 1_000_000), currency, recurring: null });
const monthly = (id: string, dollars: number): TheirPrice => ({ id, amountMicros: Math.round(dollars * 1_000_000), currency: 'USD', recurring: { interval: 'month', every: 1 } });

let h: Harness;
let account: PaymentAccount;
const theirs: TheirProduct[] = [];
beforeAll(async () => {
  h = await bootLifecycle();
  account = await payAccount(h);
  (h.fakes.payments as unknown as { catalogue: TheirProduct[] }).catalogue = theirs;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);
const mcp = () => h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
const cli = () => h.as(OWNER, { subAccount: 'Acme' }).driver('cli');
const cents = (m: Money) => m.amountMicros / 10_000;
const bring = async (input: Record<string, unknown> = {}, by = owner()) => ok<Imported>(await by.call('payments.products.import', input), 'importing');
const results = (out: Imported) => out.products.map((p) => `${p.name}: ${p.result} ${p.pricesAdded}`);
const catalogue = async (subAccount = 'Acme') => ok<{ products: Listed[] }>(await owner(subAccount).call('payments.products.list', { limit: 200 }), 'listing products').products;
const named = async (name: string, subAccount = 'Acme') => (await catalogue(subAccount)).filter((p) => p.name === name);
const onSale = (p: Listed | undefined) => (p?.prices ?? []).filter((x) => x.active).map((x) => `${cents(x.amount)} ${x.amount.currency}${x.recurring ? ` / ${x.recurring.interval}` : ''}`);
function stock(products: TheirProduct[]): void {
  theirs.length = 0;
  theirs.push(...products);
}

describe('importing the products of a Payment account', () => {
  it('regression: makes each product on sale once with its prices in their own currency, skips one with no price and one whose price is a fraction of a cent, saying why; importing again over MCP and the CLI, and twice at once, makes nothing twice', async () => {
    stock([
      { id: 'prod_cedar_mat', name: 'Cedar bath mat', description: 'Slatted western red cedar.', prices: [one('price_cedar_mat', 42)] },
      { id: 'prod_sauna_club', name: 'Sauna club membership', description: null, prices: [monthly('price_sauna_month', 59), { id: 'price_sauna_year', amountMicros: 590_000_000, currency: 'USD', recurring: { interval: 'year', every: 1 } }] },
      { id: 'prod_birch_whisk', name: 'Birch whisk', description: null, prices: [one('price_whisk_eur', 12, 'EUR')] },
      { id: 'prod_voucher', name: 'Gift voucher', description: null, prices: [] },
      { id: 'prod_essence', name: 'Sauna essence', description: null, prices: [{ id: 'price_essence', amountMicros: 9_995_000, currency: 'USD', recurring: null }] },
    ]);
    const first = await bring();
    const mat = (await named('Cedar bath mat'))[0];
    const again = [await bring({}, mcp()), await bring({}, cli())];
    const atOnce = await Promise.all([owner().call('payments.products.import', {}), owner().call('payments.products.import', {})]);
    const counts = await Promise.all(['Cedar bath mat', 'Sauna club membership', 'Birch whisk', 'Gift voucher', 'Sauna essence'].map(async (n) => (await named(n)).length));
    expect(
      JSON.stringify({
        first: results(first),
        skipped: first.skipped.map((s) => s.name),
        reasons: first.skipped.every((s) => s.reason.length > 0),
        mat: [mat?.description, onSale(mat)],
        club: onSale((await named('Sauna club membership'))[0]),
        whisk: onSale((await named('Birch whisk'))[0]),
        again: again.map(results),
        atOnce: atOnce.map(code),
        counts,
      }),
      atOnce.map(said).join(' | ').slice(0, 900),
    ).toBe(
      JSON.stringify({
        first: ['Cedar bath mat: created 1', 'Sauna club membership: created 2', 'Birch whisk: created 1'],
        skipped: ['Gift voucher', 'Sauna essence'],
        reasons: true,
        mat: ['Slatted western red cedar.', ['4200 USD']],
        club: ['5900 USD / month', '59000 USD / year'],
        whisk: ['1200 EUR'],
        again: [
          ['Cedar bath mat: unchanged 0', 'Sauna club membership: unchanged 0', 'Birch whisk: unchanged 0'],
          ['Cedar bath mat: unchanged 0', 'Sauna club membership: unchanged 0', 'Birch whisk: unchanged 0'],
        ],
        atOnce: ['ok', 'ok'],
        counts: [1, 1, 1, 0, 0],
      }),
    );
  });

  it('regression: a product imported before gains only the price the provider added since, keeps the name staff gave it and the price it had, and a price staff stopped selling here is not brought back', async () => {
    stock([{ id: 'prod_felt_hat', name: 'Felt sauna hat', description: 'Wool felt, one size.', prices: [one('price_hat', 24), one('price_hat_pair', 40)] }]);
    await bring();
    const made = (await named('Felt sauna hat'))[0] as Listed;
    const pair = made.prices.find((p) => cents(p.amount) === 4000);
    const single = made.prices.find((p) => cents(p.amount) === 2400);
    ok(await owner().call('payments.products.update', { id: made.id, name: 'Wool sauna hat', prices: [{ id: single?.id, amount: single?.amount, active: true }] }), 'renaming it and selling the single alone');
    const quiet = await bring();
    theirs[0]?.prices.push(one('price_hat_child', 18));
    if (theirs[0]) theirs[0].name = 'Felt sauna hat (2027)';
    const grown = await bring();
    const after = (await catalogue()).find((p) => p.id === made.id);
    const settled = await bring();
    expect(
      JSON.stringify({ quiet: results(quiet), grown: results(grown), name: after?.name, onSale: onSale(after), kept: after?.prices.find((p) => p.active && cents(p.amount) === 2400)?.id === single?.id, pairBack: after?.prices.some((p) => p.active && p.id === pair?.id), settled: results(settled), others: (await named('Felt sauna hat')).length + (await named('Felt sauna hat (2027)')).length }),
    ).toBe(JSON.stringify({ quiet: ['Wool sauna hat: unchanged 0'], grown: ['Wool sauna hat: prices-added 1'], name: 'Wool sauna hat', onSale: ['2400 USD', '1800 USD'], kept: true, pairBack: false, settled: ['Wool sauna hat: unchanged 0'], others: 0 }));
  });

  it('regression: a product staff put in the trash stays there and is not made again, even once the provider adds a price to it; a page at a time reads each product once, and a cursor the provider does not know is refused naming it', async () => {
    stock([
      { id: 'prod_ladle', name: 'Copper sauna ladle', description: null, prices: [one('price_ladle', 31)] },
      { id: 'prod_bucket', name: 'Pine water bucket', description: null, prices: [one('price_bucket', 47)] },
      { id: 'prod_timer', name: 'Sand timer', description: null, prices: [one('price_timer', 16)] },
    ]);
    const pages: Imported[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await bring({ limit: 1, ...(cursor ? { cursor } : {}) });
      pages.push(page);
      cursor = page.cursor;
    } while (cursor && pages.length < 6);
    const ladle = (await named('Copper sauna ladle'))[0] as Listed;
    ok(await owner().call('payments.products.delete', { id: ladle.id }), 'putting the ladle in the trash');
    theirs[0]?.prices.push(one('price_ladle_long', 39));
    const afterTrash = await bring();
    const badCursor = await owner().call('payments.products.import', { cursor: 'prod_never_listed' });
    const counts = await Promise.all(['Copper sauna ladle', 'Pine water bucket', 'Sand timer'].map(async (n) => (await named(n)).length));
    expect(JSON.stringify({ pages: pages.map(results), afterTrash: results(afterTrash), listed: counts, badCursor: code(badCursor), field: badCursor.ok ? '' : (badCursor.error.fields?.[0]?.path ?? '') }), said(badCursor)).toBe(
      JSON.stringify({
        pages: [['Copper sauna ladle: created 1'], ['Pine water bucket: created 1'], ['Sand timer: created 1']],
        afterTrash: ['Copper sauna ladle: unchanged 0', 'Pine water bucket: unchanged 0', 'Sand timer: unchanged 0'],
        listed: [0, 1, 1],
        badCursor: 'invalid_input',
        field: 'cursor',
      }),
    );
  });
});

describe("another Sub-account's Payment account", () => {
  it("regression: Birch, with no Payment account, imports nothing and is told why; Birch naming Acme's account, and Acme naming Birch's once it has one, are not found and make nothing; Birch's own import makes Birch's products and none of Acme's twice", async () => {
    stock([{ id: 'prod_robe', name: 'Linen sauna robe', description: null, prices: [one('price_robe', 88)] }]);
    await bring();
    const none = await owner('Birch').call('payments.products.import', {});
    const acmes = await owner('Birch').call('payments.products.import', { paymentAccountId: account.id });
    const beforeBirch = (await named('Linen sauna robe', 'Birch')).length;
    const birchAccount = await connect(h, { subAccount: 'Birch' });
    const birches = await owner().call('payments.products.import', { paymentAccountId: birchAccount.id });
    const unknown = await owner().call('payments.products.import', { paymentAccountId: '00000000-0000-7000-8000-000000000000' });
    const own = await bring({}, owner('Birch'));
    const outcomes: Outcome[] = [none, acmes, birches, unknown];
    expect(JSON.stringify({ refused: outcomes.map(code), beforeBirch, own: results(own), acme: (await named('Linen sauna robe')).length, birch: (await named('Linen sauna robe', 'Birch')).length }), outcomes.map(said).join(' | ').slice(0, 1200)).toBe(
      JSON.stringify({ refused: ['invalid_input', 'not_found', 'not_found', 'not_found'], beforeBirch: 0, own: ['Linen sauna robe: created 1'], acme: 1, birch: 1 }),
    );
  });
});
