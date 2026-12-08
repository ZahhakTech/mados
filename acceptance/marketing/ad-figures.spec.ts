// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, adAccount, fakeAds, micros } from './ads-support.ts';
import { RUN_TOOLS, adOf, adsOfAccount, campaignOf, day, levelsOfAccount, must, netAd, nyDate, running, setOf, type Built } from './ad-levels-support.ts';
import { BIRCH_ADMIN, SAM, asLacking, call, done, refused, rest } from './helpers.ts';

const READ = [...RUN_TOOLS, 'ad-sets.get', 'ad-campaigns.get'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.figures.ac1': [...READ],
  'marketing.ads.figures.ac2': [...READ],
  'marketing.ads.figures.ac3': [...READ],
  'marketing.ads.figures.ac4': [...READ],
  'marketing.ads.figures.ac5': [...READ, 'ad-campaigns.list'],
  'marketing.ads.figures.ac6': [...READ, 'ad-campaigns.list', 'ad-sets.list'],
  'marketing.ads.figures.ac7': [...READ, 'ad-campaigns.list', 'ad-sets.list', 'ads.list'],
  'marketing.ads.figures.ac8': [...READ, 'ad-campaigns.list', 'ad-sets.list', 'ads.list'],
};

async function cpmsOf(h: Harness, expect: Expect, adAccountId: string, b: Built) {
  const set = must(b.sets[0], 'the Ad set').set;
  const listed = await levelsOfAccount(h, expect, adAccountId);
  const ads = await adsOfAccount(h, expect, adAccountId);
  return {
    opened: {
      campaign: (await campaignOf(h, expect, b.campaign.id)).figures.cpmMicros,
      set: (await setOf(h, expect, set.id)).figures.cpmMicros,
      ads: await Promise.all(b.ads.map(async (ad) => (await adOf(h, expect, ad.id)).figures.cpmMicros)),
    },
    listed: {
      campaign: listed.campaigns.find((c) => c.id === b.campaign.id)?.figures.cpmMicros,
      set: listed.sets.find((s) => s.id === set.id)?.figures.cpmMicros,
      ads: b.ads.map((ad) => ads.find((a) => a.id === ad.id)?.figures.cpmMicros),
    },
  };
}

export default {
  'marketing.ads.figures.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 1, perSet: 2 });
    const [first, second] = b.ads.map((ad) => must(netAd(h, ref, ad.id), ad.name).ref);
    if (!first || !second) throw new Error('two ads run');
    const today = nyDate(h);
    fakeAds(h).setDays(ref, first, [day(today, { spend: 30, impressions: 1_000, clicks: 40, leads: 2 })]);
    fakeAds(h).setDays(ref, second, [day(today, { spend: 10, impressions: 1_000, clicks: 10 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const set = await setOf(h, expect, must(b.sets[0], 'the Ad set').set.id);
    const campaign = await campaignOf(h, expect, b.campaign.id);
    for (const [what, f] of [['the Ad set', set.figures], ['the Ad campaign', campaign.figures]] as const) {
      expect.equal(
        { spend: f.spendMicros, impressions: f.impressions, clicks: f.clicks, leads: f.leads, ctr: f.ctr, cpc: f.cpcMicros, perLead: f.costPerLeadMicros },
        { spend: micros(40), impressions: 2_000, clicks: 50, leads: 2, ctr: 2.5, cpc: 800_000, perLead: micros(20) },
        `${what} shows 40 spent, 2,000 impressions, 50 clicks, 2 leads, a click rate of 2.5%, 0.80 a click and 20 a lead`,
      );
    }
  },

  'marketing.ads.figures.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const ad = must(b.ads[0], 'the ad');
    fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [day(nyDate(h), { spend: 10, impressions: 500 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const f = (await setOf(h, expect, must(b.sets[0], 'the Ad set').set.id)).figures;
    expect.equal(f.spendMicros, micros(10), 'the Ad set shows 10 spent');
    expect.equal([f.cpcMicros, f.costPerLeadMicros, f.costPerConversionMicros], [null, null, null], 'cost per click, per lead and per conversion are empty, not zero');
  },

  'marketing.ads.figures.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const ad = must(b.ads[0], 'the ad');
    const [d1, d2, d3] = [nyDate(h, -2), nyDate(h, -1), nyDate(h)];
    fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [
      day(d1, { spend: 10, impressions: 100, clicks: 1 }),
      day(d2, { spend: 20, impressions: 200, clicks: 2 }),
      day(d3, { spend: 30, impressions: 300, clicks: 3 }),
    ]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).figures.spendMicros, micros(60), 'the Ad campaign spent 60 over the three days');
    const two = await campaignOf(h, expect, b.campaign.id, { from: d2, to: d3 });
    expect.equal([two.figures.spendMicros, two.figures.impressions, two.figures.clicks], [micros(50), 500, 5], 'the figures cover only the last two days');
    expect.equal(two.days.map((d) => [d.day, d.spendMicros]), [[d2, micros(20)], [d3, micros(30)]], 'and so does the day-by-day list');
  },


  'marketing.ads.figures.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const ad = must(b.ads[0], 'the ad');
    fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [day(nyDate(h), { spend: 10, impressions: 500, clicks: 5 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    await asLacking(h, 'marketing', ['view'], async (sam) => refused(expect, await call(sam, A.AdCampaignList, { adAccountId: account.id }), 'forbidden', 'listing Ad campaigns without view in Marketing'));
  },

  'marketing.ads.figures.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const ad = must(b.ads[0], 'the ad');
    fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [day(nyDate(h), { spend: 10, impressions: 500, clicks: 5 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const campaigns = (await done(expect, birch, A.AdCampaignList, {}, "listing Birch's Ad campaigns")).adCampaigns;
    const sets = (await done(expect, birch, A.AdSetList, {}, "listing Birch's Ad sets")).adSets;
    const setIds = new Set(b.sets.map((s) => s.set.id));
    expect.ok(!campaigns.some((c) => c.id === b.campaign.id || c.adAccountId === account.id), `none of Acme's Ad campaigns show (${JSON.stringify(campaigns.map((c) => c.name))})`);
    expect.ok(!sets.some((s) => setIds.has(s.id) || s.adAccountId === account.id), `none of Acme's Ad sets show (${JSON.stringify(sets.map((s) => s.name))})`);
  },
  'marketing.ads.figures.ac4': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const outcome = await call(rest(h, SAM), A.AdCampaignGet, { id: b.campaign.id, from: nyDate(h), to: nyDate(h, -3) });
    expect.refused(outcome, 'invalid_input', 'a period that ends before it starts');
    const paths = outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path);
    expect.ok(paths.some((p) => p === 'from' || p === 'to' || p.startsWith('period')), `the refusal names the period (${JSON.stringify(outcome.ok ? outcome.data : outcome.error)})`);
  },

  'marketing.ads.figures.ac7': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 1, perSet: 2 });
    const [first, second] = b.ads.map((ad) => must(netAd(h, ref, ad.id), ad.name).ref);
    if (!first || !second) throw new Error('two ads run');
    const today = nyDate(h);
    fakeAds(h).setDays(ref, first, [day(today, { spend: 30, impressions: 1_000, clicks: 20 })]);
    fakeAds(h).setDays(ref, second, [day(today, { spend: 10, impressions: 1_000, clicks: 5 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const cpm = await cpmsOf(h, expect, account.id, b);
    const want = { campaign: micros(20), set: micros(20), ads: [micros(30), micros(10)] };
    expect.equal(cpm.opened, want, 'opened, the ads show a CPM of 30 and 10, the Ad set and the Ad campaign 20');
    expect.equal(cpm.listed, want, 'and listed, the same');
  },

  'marketing.ads.figures.ac8': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read');
    const cpm = await cpmsOf(h, expect, account.id, b);
    const want = { campaign: null, set: null, ads: [null] };
    expect.equal(cpm.opened, want, 'opened, CPM is empty, not zero, at each level');
    expect.equal(cpm.listed, want, 'and listed, the same');
  },
} satisfies Bindings;
