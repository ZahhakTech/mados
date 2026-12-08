// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { usageOf } from '../_support/wallet-tools.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ADMIN, BIRCH_ADMIN, DAY, M, SAM, asLacking, attentionAbout, call, done, mentions, pass, poll, refused, rest } from './helpers.ts';

const LOOKUP = 'reputation.competitor-lookup';
const TOOLS = ['reputation.competitors.update', 'reputation.competitors.list', 'wallet.usage.list'];
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

async function lookups(h: Harness, expect: Expect): Promise<number> {
  const usage = await usageOf(h, expect, h.world.subAccount('Acme').id);
  return usage.filter((u) => u.item === LOOKUP && ['settled', 'charged', 'charged_late'].includes(u.outcome)).reduce((sum, u) => sum + u.units, 0);
}

async function lookupsReach(h: Harness, expect: Expect, want: number): Promise<number> {
  let last = -1;
  await poll(async () => {
    last = await lookups(h, expect);
    return last >= want ? true : null;
  }, `${want} lookups charged`, 20_000).catch(() => undefined);
  return last;
}

function listed(h: Harness, name: string): void {
  const listings = h.fakes.marketing.listings;
  try {
    listings.refOf(name, 'Nice');
  } catch {
    listings.business(name, 'Nice');
  }
}

const comparison = async (h: Harness, expect: Expect, who = SAM, subAccount = 'Acme') => done(expect, rest(h, who, subAccount), M.ReputationCompetitorsList, {}, 'opening the comparison');

export const uses: BindingFile['uses'] = {
  'reputation.competitor.compare.ac1': TOOLS,
  'reputation.competitor.compare.ac2': TOOLS,
  'reputation.competitor.compare.ac3': TOOLS,
  'reputation.competitor.compare.ac4': TOOLS,
  'reputation.competitor.compare.ac5': [...TOOLS, 'needs-attention.list'],
  'reputation.competitor.compare.ac6': TOOLS,
};

export default {
  'reputation.competitor.compare.ac1': async ({ h, expect }) => {
    const before = await lookups(h, expect);
    const out = await done(expect, rest(h, SAM), M.ReputationCompetitorsUpdate, { add: [{ name: 'Northwind', city: 'Nice' }, { name: 'Fabrikam', city: 'Nice' }] }, 'adding Northwind and Fabrikam in Nice');
    const shown = (await comparison(h, expect)).competitors.map((c) => [c.name, c.rating, c.reviewCount]).sort();
    expect.equal(shown, [['Fabrikam', 3.9, 48], ['Northwind', 4.4, 120]], 'their ratings and review counts show');
    expect.ok(out.own !== undefined && typeof out.own.reviewCount === 'number', `beside Acme's own (${JSON.stringify(out.own)})`);
    expect.equal((await lookupsReach(h, expect, before + 2)) - before, 2, 'and the two lookups are charged to the Wallet');
  },

  'reputation.competitor.compare.ac2': async ({ h, expect }) => {
    listed(h, 'Contoso');
    const before = await lookups(h, expect);
    const calls = h.fakes.marketing.listings.calls().finds;
    await asLacking(h, 'reputation', ['edit'], async (d) => refused(expect, await call(d, M.ReputationCompetitorsUpdate, { add: [{ name: 'Contoso', city: 'Nice' }] }), 'forbidden', 'adding Contoso as a competitor'));
    expect.equal(h.fakes.marketing.listings.calls().finds, calls, 'the data provider is not asked');
    expect.equal(await lookups(h, expect), before, 'nothing is charged');
    expect.ok(!(await comparison(h, expect)).competitors.some((c) => c.name === 'Contoso'), 'and Contoso is not compared');
  },

  'reputation.competitor.compare.ac3': async ({ h, expect }) => {
    const before = await lookups(h, expect);
    const message = refused(expect, await call(rest(h, SAM), M.ReputationCompetitorsUpdate, { add: [{ name: 'Nowhere Bistro', city: 'Nice' }] }), 'not_found', 'adding a business the provider does not know', 'add.0');
    mentions(expect, message, ['Nowhere Bistro'], 'naming the business not found');
    await pass(h, 1_000);
    expect.equal(await lookups(h, expect), before, 'nothing is charged');
    expect.equal((await comparison(h, expect)).competitors.length, 2, 'and nothing is added');
  },

  'reputation.competitor.compare.ac4': async ({ h, expect }) => {
    for (const name of ['Contoso', 'Tailspin', 'Litware']) listed(h, name);
    await done(expect, rest(h, SAM), M.ReputationCompetitorsUpdate, { add: [{ name: 'Contoso', city: 'Nice' }, { name: 'Tailspin', city: 'Nice' }, { name: 'Litware', city: 'Nice' }] }, 'filling the comparison to 5');
    expect.equal((await comparison(h, expect)).competitors.length, 5, 'Acme has 5 competitors');
    listed(h, 'Adventure Works');
    const message = refused(expect, await call(rest(h, SAM), M.ReputationCompetitorsUpdate, { add: [{ name: 'Adventure Works', city: 'Nice' }] }), 'invalid_input', 'adding a sixth', 'add');
    mentions(expect, message, ['5'], 'saying the limit is 5');
    expect.equal((await comparison(h, expect)).competitors.length, 5, 'still 5');
  },

  'reputation.competitor.compare.ac5': async ({ h, expect }) => {
    const listings = h.fakes.marketing.listings;
    const before = (await comparison(h, expect)).competitors;
    const northwind = before.find((c) => c.name === 'Northwind');
    expect.ok(northwind !== undefined, 'Northwind is compared');
    listings.setFigures(listings.refOf('Northwind', 'Nice'), { rating: 4.8, reviewCount: 200 });
    await withEmptyWallet(h, async () => {
      await pass(h, 8 * DAY);
      const after = await poll(async () => {
        const now = (await comparison(h, expect)).competitors.find((c) => c.name === 'Northwind');
        return now?.note ? now : null;
      }, 'the refresh found the Wallet empty', 20_000).catch(async () => (await comparison(h, expect)).competitors.find((c) => c.name === 'Northwind'));
      expect.equal([after?.rating, after?.reviewCount], [4.4, 120], 'the last figures stay');
      expect.ok((after?.note ?? '').length > 0, `with why it was not read (${after?.note ?? 'no note'})`);
      const items = await attentionAbout(h, expect, ['wallet'], ADMIN);
      expect.ok(items.length > 0 && items.some((i) => /fund|top|add/i.test(`${i.fix.label} ${i.detail}`)), `Needs attention says the Wallet is empty, with a way to fund it (${JSON.stringify(items.map((i) => [i.title, i.fix.label]))})`);
    });
  },

  'reputation.competitor.compare.ac6': async ({ h, expect }) => {
    const acme = (await comparison(h, expect)).competitors;
    const northwind = acme.find((c) => c.name === 'Northwind');
    const birch = await comparison(h, expect, BIRCH_ADMIN, 'Birch');
    expect.ok(!birch.competitors.some((c) => c.name === 'Northwind' || acme.some((a) => a.id === c.id)), `Birch's comparison lists none of Acme's (${JSON.stringify(birch.competitors.map((c) => c.name))})`);
    const theirs = await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReputationCompetitorsUpdate, { remove: [northwind?.id ?? MISSING] });
    refused(expect, theirs, 'not_found', "Birch removing Acme's Northwind by id");
    expect.equal(theirs, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReputationCompetitorsUpdate, { remove: [MISSING] }), 'exactly as for an id that never existed');
    expect.ok((await comparison(h, expect)).competitors.some((c) => c.name === 'Northwind'), 'and Acme still compares Northwind');
  },
} satisfies Bindings;
