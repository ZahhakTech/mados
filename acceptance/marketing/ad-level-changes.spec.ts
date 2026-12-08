// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { approvalOf } from '../_support/steps.ts';
import { A, adAccount, fakeAds, micros } from './ads-support.ts';
import { RUN_TOOLS, adOf, approvalWords, built, campaignOf, counting, must, names, netCampaign, netSet, onCalendar, running, setOf } from './ad-levels-support.ts';
import { MINUTE, SAM, asLacking, assistantOf, call, done, mentions, pass, refused, rest, undoLast } from './helpers.ts';

const BUILT = ['ad-accounts.connect', 'ad-campaigns.create', 'ad-sets.create', 'ads.create'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.level-changes.ac1': [...RUN_TOOLS],
  'marketing.ads.level-changes.ac2': [...RUN_TOOLS, 'campaigns.list'],
  'marketing.ads.level-changes.ac3': [...RUN_TOOLS],
  'marketing.ads.level-changes.ac4': [...RUN_TOOLS],
  'marketing.ads.level-changes.ac5': [...BUILT],
  'marketing.ads.level-changes.ac6': [...RUN_TOOLS, 'approvals.get'],
  'marketing.ads.level-changes.ac7': [...BUILT],
  'marketing.ads.level-changes.ac8': [...RUN_TOOLS, 'activity-log.undo'],
  'marketing.ads.level-changes.ac9': [...RUN_TOOLS],
};

const daily = (n: number) => ({ kind: 'daily' as const, amountMicros: micros(n) });

export default {
  'marketing.ads.level-changes.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 1, perSet: 2, budget: 20 });
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(20), 'the network campaign spends 20 a day first');
    await done(expect, rest(h, SAM), A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(30) }, 'raising the budget to 30 a day');
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(30), "the network's campaign spends 30 a day");
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(30), 'the Ad campaign shows 30 here');
    for (const ad of b.ads) expect.equal((await adOf(h, expect, ad.id)).budget.amountMicros, micros(30), `${ad.name} shows 30`);
  },

  'marketing.ads.level-changes.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const set = must(b.sets[0], 'the Ad set').set;
    const startsAt = set.startsAt ?? '';
    const end = Date.parse(set.endsAt ?? '');
    expect.equal((end - Date.parse(startsAt)) / 86_400_000, 7, 'the Ad set ends in 7 days');
    const later = new Date(end + 3 * 86_400_000).toISOString();
    await done(expect, rest(h, SAM), A.AdSetUpdate, { id: set.id, endsAt: later }, 'moving the end 3 days later');
    const there = must(netSet(h, ref, set.id), 'the Ad set');
    expect.equal(Date.parse(there.endsAt ?? ''), Date.parse(later), "the network's ad set ends 3 days later");
    const ad = must(b.ads[0], 'the ad');
    for (const n of [7, 9]) expect.ok(await onCalendar(h, expect, ad.id, startsAt, n), `its ad sits on the calendar on day ${n + 1}, up to the new end`);
    expect.ok(!(await onCalendar(h, expect, ad.id, startsAt, 11)), 'and not past it');
  },

  'marketing.ads.level-changes.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const set = must(b.sets[0], 'the Ad set').set;
    const before = must(netSet(h, ref, set.id), 'the Ad set');
    const moved = new Date(Date.parse(set.startsAt ?? '') + 86_400_000).toISOString();
    const { result: outcome, reached } = await counting(h, ref, () => call(rest(h, SAM), A.AdSetUpdate, { id: set.id, startsAt: moved }));
    const words = refused(expect, outcome, 'invalid_input', 'changing the start of an Ad set at its network', 'startsAt');
    mentions(expect, words, ['fixed', 'duplicate'], 'it says the start is fixed at the network and to duplicate the Ad set');
    expect.equal(reached, [], 'nothing reaches the network');
    const after = must(netSet(h, ref, set.id), 'the Ad set');
    expect.equal([after.startsAt, after.updatedAt], [before.startsAt, before.updatedAt], "the network's ad set is as it was");
    expect.equal(Date.parse((await setOf(h, expect, set.id)).startsAt ?? ''), Date.parse(set.startsAt ?? ''), 'and so is the Ad set here');
  },

  'marketing.ads.level-changes.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 1, perSet: 2, budget: 20 });
    await done(expect, rest(h, SAM), A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(40) }, 'setting the budget to 40 here');
    await pass(h, MINUTE);
    fakeAds(h).changeLevel(ref, 'campaign', must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').ref, { budgetMicros: micros(30) });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const campaign = await campaignOf(h, expect, b.campaign.id);
    expect.equal(campaign.budget.amountMicros, micros(30), "the Ad campaign keeps the network's 30");
    const both = (conflict: readonly { field: string; network: unknown; here: unknown }[], what: string) => {
      const budget = conflict.find((c) => c.field === 'budget');
      const shown = JSON.stringify(budget ?? conflict);
      expect.ok(budget !== undefined && shown.includes(String(micros(30))) && shown.includes(String(micros(40))), `${what} shows both changes, 30 at the network and 40 here (${shown})`);
    };
    both(campaign.conflict, 'the Ad campaign');
    for (const ad of b.ads) {
      const read = await adOf(h, expect, ad.id);
      expect.equal(read.budget.amountMicros, micros(30), `${ad.name} runs at the network's 30`);
      both(read.conflict, ad.name);
    }
  },

  'marketing.ads.level-changes.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { budget: 20 });
    const { result, reached } = await counting(h, ref, () => done(expect, rest(h, SAM), A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(25) }, "changing the draft's budget"));
    expect.equal(result.budget.amountMicros, micros(25), 'the change is kept here');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(25), 'and reads back');
    expect.equal(result.delivery, 'draft', 'it is still a draft');
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal(fakeAds(h).campaigns(ref).length, 0, 'the network holds no campaign');
  },

  'marketing.ads.level-changes.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { budget: 20 });
    const { driver } = assistantOf(h, SAM);
    const outcome = await call(driver, A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(50) });
    const approvalId = approvalOf(expect, outcome, 'the assistant raising the budget to 50 a day');
    const words = await approvalWords(h, expect, outcome, approvalId);
    expect.ok(names(words, 20) && names(words, 50), `the rise names both amounts, 20 and 50 (${words})`);
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(20), 'the network keeps 20 until then');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(20), 'and so does the Ad campaign here');
  },

  'marketing.ads.level-changes.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { budget: 20 });
    await asLacking(h, 'marketing', ['edit'], async (sam) => refused(expect, await call(sam, A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(30) }), 'forbidden', 'changing the budget without edit in Marketing'));
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(20), 'nothing changes');
  },

  'marketing.ads.level-changes.ac8': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { budget: 20 });
    await done(expect, rest(h, SAM), A.AdCampaignUpdate, { id: b.campaign.id, budget: daily(30) }, 'raising the budget from 20 to 30');
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(30), 'the network spends 30');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), b.campaign.id, 'undoing the rise');
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(20), "the network's campaign spends 20 a day again");
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(20), 'and the Ad campaign shows 20');
  },

  'marketing.ads.level-changes.ac9': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { budget: 20 });
    const { result: outcome, reached } = await counting(h, ref, () => call(rest(h, SAM), A.AdCampaignUpdate, { id: b.campaign.id, budget: { kind: 'daily', amountMicros: 500_000 } }));
    const words = refused(expect, outcome, 'invalid_input', "a daily budget below the network's least", 'budget');
    mentions(expect, words, ['least', '1'], "it names the least the network takes (1 a day)");
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').budget?.amountMicros, micros(20), 'the network keeps 20');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).budget.amountMicros, micros(20), 'nothing changes here');
  },
} satisfies Bindings;
