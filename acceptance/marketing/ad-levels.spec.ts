// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { A, CLOSED_ADS, adAccount, draftAd, fakeAds, micros } from './ads-support.ts';
import { BUILD_TOOLS, adsOfAccount, answerLost, built, campaignOf, heldAt, heldFirstRead, levelsOfAccount, must, netCampaign, netSet, onCalendar, schedule, setOf } from './ad-levels-support.ts';
import { BIRCH_ADMIN, HOUR, MINUTE, SAM, asLacking, assistantOf, call, done, mentions, pass, refused, rest, undoLast } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.ads.levels.ac1': ['ad-accounts.connect', 'campaigns.list'],
  'marketing.ads.levels.ac2': [...BUILD_TOOLS],
  'marketing.ads.levels.ac3': [...BUILD_TOOLS],
  'marketing.ads.levels.ac4': ['ad-accounts.connect'],
  'marketing.ads.levels.ac5': ['ad-accounts.connect', 'ad-sets.list'],
  'marketing.ads.levels.ac6': ['ad-accounts.connect', 'ad-sets.list'],
  'marketing.ads.levels.ac7': ['ad-accounts.connect', 'ad-campaigns.list'],
  'marketing.ads.levels.ac8': [...BUILD_TOOLS, 'ad-sets.list'],
  'marketing.ads.levels.ac9': ['ad-accounts.connect', 'activity-log.undo'],
  'marketing.ads.levels.ac10': ['ad-accounts.connect', 'ad-campaigns.list', 'ad-sets.list', 'ads.list'],
  'marketing.ads.levels.ac11': ['ad-accounts.connect', 'ad-campaigns.list'],
};

export default {
  'marketing.ads.levels.ac1': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: 'Spring offer' });
    expect.ok(ad.adCampaignId !== null && ad.adSetId !== null, `the ad names its Ad campaign and its Ad set (${ad.adCampaignId}, ${ad.adSetId})`);
    if (ad.adCampaignId === null || ad.adSetId === null) return;
    const campaign = await campaignOf(h, expect, ad.adCampaignId);
    expect.equal([campaign.objective, campaign.budget], ['traffic', { kind: 'daily', amountMicros: micros(20) }], 'its Ad campaign has the goal and 20 a day');
    expect.equal([campaign.adSets, campaign.ads, campaign.adAccountId], [1, 1, account.id], 'and holds just its Ad set and the ad');
    const set = await setOf(h, expect, ad.adSetId);
    expect.equal(set.adCampaignId, campaign.id, 'its Ad set sits in that Ad campaign');
    expect.equal([set.startsAt, set.endsAt].map((t) => (t === null ? null : Date.parse(t))), [ad.startsAt, ad.endsAt].map((t) => (t === null ? null : Date.parse(t))), 'its Ad set has the dates');
    const days = (Date.parse(set.endsAt ?? '') - Date.parse(set.startsAt ?? '')) / 86_400_000;
    expect.equal(days, 7, 'which are 7 days');
    for (const n of [0, 3, 6]) expect.ok(await onCalendar(h, expect, ad.id, set.startsAt ?? '', n), `it sits on the calendar on day ${n + 1} of its 7`);
  },

  'marketing.ads.levels.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { sets: 1, perSet: 2 });
    for (const ad of b.ads) await done(expect, rest(h, SAM), A.AdPublish, { id: ad.id }, `publishing ${ad.name}`);
    expect.equal(heldAt(h, ref), { campaigns: 1, adSets: 1, ads: 2 }, 'the network holds one campaign, one ad set and both ads');
    const set = must(netSet(h, ref, b.sets[0]?.set.id ?? ''), 'the Ad set');
    expect.equal(set.campaignRef, must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').ref, 'the ad set is in the campaign');
    expect.equal(fakeAds(h).ads(ref).map((a) => a.adSetRef), [set.ref, set.ref], 'both ads are in that one ad set');
  },

  'marketing.ads.levels.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { sets: 1, perSet: 2 });
    const [first, second] = b.ads;
    if (!first || !second) throw new Error('two ads were drafted');
    const outcomes = await heldFirstRead(h, ref, async (release) => {
      const calls = [call(rest(h, SAM), A.AdPublish, { id: first.id }), call(rest(h, SAM), A.AdPublish, { id: second.id })];
      await Promise.race(calls);
      release();
      return Promise.all(calls);
    });
    const went = outcomes.filter((o) => o.ok);
    const turnedAway = outcomes.filter((o) => !o.ok);
    expect.equal([went.length, turnedAway.length], [1, 1], `one goes and the other is refused (${JSON.stringify(outcomes.map((o) => (o.ok ? 'ok' : o.error)))})`);
    const refusal = turnedAway[0];
    if (refusal && !refusal.ok) {
      const words = refused(expect, refusal, 'invalid_input', 'the second publish');
      mentions(expect, words, ['being sent', 'try again'], 'it says the Ad set is being sent and to try again shortly');
    }
    expect.equal(heldAt(h, ref).campaigns, 1, 'the network holds one campaign');
    expect.equal(heldAt(h, ref).adSets, 1, 'and one ad set');
  },

  'marketing.ads.levels.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: 'Spring offer' });
    const { result: first, lost } = await answerLost(h, ref, () => call(rest(h, SAM), A.AdPublish, { id: ad.id }));
    expect.ok(lost, 'the network took the ad and its answer was lost');
    expect.equal(heldAt(h, ref), { campaigns: 1, adSets: 1, ads: 1 }, `the network holds the ad and its levels after the lost answer (first call: ${JSON.stringify(first.ok ? 'ok' : first.error)})`);
    const again = await done(expect, rest(h, SAM), A.AdPublish, { id: ad.id }, 'publishing the ad again');
    expect.equal(heldAt(h, ref), { campaigns: 1, adSets: 1, ads: 1 }, 'the network still holds one campaign, one ad set and one ad');
    expect.ok(again.delivery !== 'draft', `the ad here is at the network (${again.delivery})`);
    const there = must(fakeAds(h).ads(ref)[0], 'the ad');
    expect.equal(there.key, ad.id, 'the one ad at the network is ours');
    const set = must(netSet(h, ref, again.adSetId ?? ''), "the ad's Ad set");
    expect.equal(there.adSetRef, set.ref, "the ad here names the network's ad set");
    expect.equal(set.campaignRef, must(netCampaign(h, ref, again.adCampaignId ?? ''), "the ad's Ad campaign").ref, "and its campaign");
    const levels = await Promise.all([campaignOf(h, expect, again.adCampaignId ?? ''), setOf(h, expect, again.adSetId ?? '')]);
    expect.ok(levels.every((l) => l.delivery !== 'draft'), `and its levels here are at the network (${levels.map((l) => l.delivery).join(', ')})`);
  },

  'marketing.ads.levels.ac5': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect, { network: CLOSED_ADS });
    const campaign = await done(expect, rest(h, SAM), A.AdCampaignCreate, { adAccountId: account.id, name: 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: micros(20) } }, 'drafting an Ad campaign');
    const outcome = await call(rest(h, SAM), A.AdSetCreate, { adCampaignId: campaign.id, name: 'United States and Britain', ...schedule(h), targeting: { countries: ['US', 'GB'] } });
    refused(expect, outcome, 'invalid_input', 'an Ad set reaching two countries on a network that takes no country targeting', 'targeting.countries');
    const sets = await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: campaign.id }, "listing the Ad campaign's Ad sets");
    expect.equal(sets.adSets.length, 0, 'nothing is made');
  },

  'marketing.ads.levels.ac6': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const campaign = await done(expect, rest(h, SAM), A.AdCampaignCreate, { adAccountId: account.id, name: 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: micros(20) } }, 'drafting an Ad campaign');
    const { startsAt } = schedule(h);
    const outcome = await call(rest(h, SAM), A.AdSetCreate, { adCampaignId: campaign.id, name: 'New York, 25 to 54', startsAt, endsAt: new Date(Date.parse(startsAt) - 86_400_000).toISOString() });
    refused(expect, outcome, 'invalid_input', 'an Ad set that ends before it starts', 'endsAt');
    const sets = await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: campaign.id }, "listing the Ad campaign's Ad sets");
    expect.equal(sets.adSets.length, 0, 'nothing is made');
  },

  'marketing.ads.levels.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    await asLacking(h, 'marketing', ['create'], async (sam) => {
      const outcome = await call(sam, A.AdCampaignCreate, { adAccountId: account.id, name: 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: micros(20) } });
      refused(expect, outcome, 'forbidden', 'making an Ad campaign without create in Marketing');
    });
    expect.equal((await levelsOfAccount(h, expect, account.id)).campaigns.length, 0, 'nothing is made');
  },

  'marketing.ads.levels.ac8': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { sets: 1, perSet: 1 });
    const setId = b.sets[0]?.set.id ?? '';
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    refused(expect, await call(birch, A.AdCampaignGet, { id: b.campaign.id }), 'not_found', "Birch's Admin reading Acme's Ad campaign");
    refused(expect, await call(birch, A.AdSetGet, { id: setId }), 'not_found', "Birch's Admin reading Acme's Ad set");
    refused(expect, await call(birch, A.AdSetCreate, { adCampaignId: b.campaign.id, name: 'Birch customers', ...schedule(h) }), 'not_found', "Birch's Admin making a Birch Ad set in Acme's Ad campaign");
    const sets = await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: b.campaign.id }, "listing Acme's Ad sets");
    expect.equal(sets.adSets.map((s) => s.id), [setId], 'nothing is made: the Ad campaign holds its one Ad set');
    expect.equal((await done(expect, birch, A.AdSetList, {}, "listing Birch's Ad sets")).adSets.filter((s) => s.adCampaignId === b.campaign.id).length, 0, 'and Birch holds none in it');
  },

  'marketing.ads.levels.ac9': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const ad = await draftAd(h, expect, account.id, { name: 'Spring offer' });
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), ad.id, 'undoing the draft');
    refused(expect, await call(rest(h, SAM), A.AdGet, { id: ad.id }), 'not_found', 'the ad is gone');
    refused(expect, await call(rest(h, SAM), A.AdSetGet, { id: ad.adSetId ?? '' }), 'not_found', 'its Ad set is gone');
    refused(expect, await call(rest(h, SAM), A.AdCampaignGet, { id: ad.adCampaignId ?? '' }), 'not_found', 'its Ad campaign is gone');
  },

  'marketing.ads.levels.ac10': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const name = 'Made in the network ad manager';
    const adRef = fakeAds(h).makeAd(ref, { name, budgetMicros: micros(15) });
    await pass(h, HOUR + MINUTE);
    const ad = (await adsOfAccount(h, expect, account.id)).find((a) => a.name === name);
    expect.ok(ad !== undefined, `the ad made at the network shows here within an hour (${adRef})`);
    if (!ad) return;
    expect.ok(ad.outside, 'marked as made outside');
    const { campaigns, sets } = await levelsOfAccount(h, expect, account.id);
    const campaign = campaigns.find((c) => c.id === ad.adCampaignId);
    const set = sets.find((s) => s.id === ad.adSetId);
    expect.ok(campaign !== undefined && set !== undefined, `with an Ad campaign and an Ad set of its own (${ad.adCampaignId}, ${ad.adSetId})`);
    expect.equal([campaign?.outside, set?.outside], [true, true], 'each marked as made outside');
    expect.equal([campaign?.ads, set?.ads, set?.adCampaignId], [1, 1, campaign?.id], 'holding just that ad');
  },

  'marketing.ads.levels.ac11': async ({ h, expect }) => {
    const open = await adAccount(h, expect);
    const closed = await adAccount(h, expect, { network: CLOSED_ADS });
    const shown = await draftAd(h, expect, open.account.id, { name: 'Spring offer' });
    const hidden = await draftAd(h, expect, closed.account.id, { name: 'Spring offer, closed network' });
    const { driver } = assistantOf(h, SAM);
    const listed = await done(expect, driver, A.AdCampaignList, {}, 'the assistant listing Ad campaigns');
    expect.ok(listed.adCampaigns.some((c) => c.id === shown.adCampaignId), "the open network's Ad campaign shows");
    expect.ok(!listed.adCampaigns.some((c) => c.id === hidden.adCampaignId || c.network === CLOSED_ADS), `none from the closed network show (${JSON.stringify(listed.adCampaigns.map((c) => c.network))})`);
    expect.ok(listed.closedNetworks.some((n) => /closed/i.test(n)), `the answer names the network as closed (${JSON.stringify(listed.closedNetworks)})`);
  },
} satisfies Bindings;
