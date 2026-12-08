// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, defaultTools, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { raiseTool } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true, tools: (deps) => [...defaultTools(deps), raiseTool()] });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 6 * 60_000;
const check = (name: string) => attackCheck('ads-revenue.ts', name, { h, expect: acceptanceExpect });

describe('which ad a sale counts for', () => {
  it('a lead form’s Contact counts for its ad over any source, a won Opportunity’s source over its Contact’s, a Contact’s source (case and spaces aside), then the form’s UTM campaign; a referral counts for none', async () => {
    await check('each sale counts for the ad it came from, in order');
  }, SLOW);

  it('a click the network names counts for its ad over the UTM campaign the address named', async () => {
    await check('a click the network names counts for its ad over the campaign it came with');
  }, SLOW);

  it('a name two Ad campaigns share, on one network or across two (case aside), counts for neither, and an Ad campaign is named by its id at the network', async () => {
    await check('a name two Ad campaigns share counts for neither');
  }, SLOW);

  it('a renamed Ad campaign that spends again is named by its new name', async () => {
    await check('a renamed Ad campaign that spends again is named by its new name');
  }, SLOW);
});

describe('payments and won Opportunities', () => {
  it('a payment on an open or lost Opportunity’s invoice counts as paid, on a won one’s inside its value alone (part payments too), and again once it is reopened; ROI and cost per sale follow', async () => {
    await check('a payment on an Opportunity’s invoice counts once, in its value once it is won');
  }, SLOW);

  it('a paid invoice cannot be pointed at another Opportunity, and undoing its earlier change leaves the payment counted once', async () => {
    await check('a paid invoice cannot be pointed at another Opportunity');
  }, SLOW);

  it('a refund adds no sale and leaves the payment counted as collected', async () => {
    await check('a refund adds no sale and leaves the payment as collected');
  }, SLOW);

  it('spend in euros and revenue in dollars: revenue after spend and ROI are no figure, cost per sale in euros', async () => {
    await check('ROI across two currencies is no figure');
  }, SLOW);
});

describe('Roles', () => {
  it('without Opportunities, Payments or Marketing, with the value hidden, or assigned to me only, each ads figure is refused or answers what the Role sees, by Ad campaign, as Records and in a report (refused whole or with no figure)', async () => {
    await check('a Role reads only the ads figures it may');
  }, SLOW);

  it('a Role hiding the source counts no sale by the source it hides', async () => {
    await check('a Role hiding the source counts no sale by it');
  }, SLOW);
});

describe('formulas', () => {
  it('only the ads formulas break down, by Ad campaign: a key one side lacks counts nothing there, a ratio over nothing is no figure, and the rows make up the total', async () => {
    await check('the ads formulas break down by Ad campaign, row by row');
  }, SLOW);
});

describe('pinned and fixed', () => {
  it('regression: a Role that reads Marketing but not Opportunities or Payments runs the ads library reports, their sales sections empty', async () => {
    await check('a Role without Opportunities or Payments still runs the ads library reports, their sales sections empty');
  }, SLOW);

  it('regression: a payment recorded before opportunityId was carried, on a won Opportunity’s invoice, counts once, inside its value', async () => {
    await check('a payment recorded before opportunityId was carried counts once beside its won Opportunity');
  }, SLOW);

  it('regression: a renamed Ad campaign is named by its new name before it spends again', async () => {
    await check('a renamed Ad campaign is named by its new name once the rename is read in');
  }, SLOW);

  it('regression: a name shared with an Ad campaign that has not spent yet counts for neither', async () => {
    await check('a name shared with an Ad campaign that has not spent yet counts for neither');
  }, SLOW);
});
