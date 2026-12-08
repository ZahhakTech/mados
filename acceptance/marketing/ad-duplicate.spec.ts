// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { A, adAccount } from './ads-support.ts';
import { RUN_TOOLS, adOf, adsOfAccount, built, campaignOf, counting, heldAt, must, running, setOf } from './ad-levels-support.ts';
import { BIRCH_ADMIN, MINUTE, SAM, asLacking, call, done, pass, refused, rest, undoLast } from './helpers.ts';

const BUILT = ['ad-accounts.connect', 'ad-campaigns.create', 'ad-sets.create', 'ads.create', 'ad-campaigns.get', 'ad-sets.get', 'ads.get', 'ad-sets.list', 'ads.list'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.duplicate.ac1': [...RUN_TOOLS, 'ad-campaigns.get', 'ad-sets.get', 'ad-sets.list', 'ads.list'],
  'marketing.ads.duplicate.ac2': [...BUILT],
  'marketing.ads.duplicate.ac3': [...BUILT],
  'marketing.ads.duplicate.ac4': [...BUILT],
  'marketing.ads.duplicate.ac5': [...BUILT, 'ad-campaigns.list'],
  'marketing.ads.duplicate.ac6': [...BUILT, 'activity-log.undo'],
  'marketing.ads.duplicate.ac7': [...BUILT, 'ad-campaigns.list'],
};

const settings = (s: { audienceId: string | null; pageRef: string | null; startsAt: string | null; endsAt: string | null; targeting: unknown }) => ({
  audienceId: s.audienceId,
  pageRef: s.pageRef,
  startsAt: s.startsAt === null ? null : Date.parse(s.startsAt),
  endsAt: s.endsAt === null ? null : Date.parse(s.endsAt),
  targeting: s.targeting,
});

export default {
  'marketing.ads.duplicate.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 2, perSet: 1 });
    const before = heldAt(h, ref);
    const { result: copy, reached } = await counting(h, ref, () => done(expect, rest(h, SAM), A.AdCampaignDuplicate, { id: b.campaign.id }, 'copying the Ad campaign'));
    expect.equal(copy.name, `${b.campaign.name} (copy)`, "the copy is named with '(copy)'");
    expect.equal([copy.delivery, copy.objective, copy.budget], ['draft', b.campaign.objective, b.campaign.budget], 'a draft with the same goal and budget');
    expect.equal([copy.adSets, copy.ads], [2, 2], 'holding two Ad sets and two ads');
    const sets = (await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: copy.id }, "listing the copy's Ad sets")).adSets;
    expect.equal(sets.map((s) => s.delivery), ['draft', 'draft'], 'two draft Ad sets');
    const originals = [...b.sets].map((s) => s.set);
    for (const original of originals) {
      const twin = sets.find((s) => s.name === original.name);
      expect.ok(twin !== undefined, `the copy holds a copy of ${original.name}`);
      if (twin) expect.equal(settings(twin), settings(original), `${original.name}'s copy has the same settings`);
    }
    const ads = (await adsOfAccount(h, expect, account.id)).filter((a) => a.adCampaignId === copy.id);
    expect.equal(ads.map((a) => a.delivery).sort(), ['draft', 'draft'], 'two draft ads');
    for (const original of b.ads) {
      const twin = ads.find((a) => a.name === original.name);
      expect.ok(twin !== undefined, `the copy holds a copy of ${original.name}`);
      if (twin) expect.equal(twin.creatives, original.creatives, `${original.name}'s copy has the same creatives`);
    }
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal(heldAt(h, ref), before, 'the network holds nothing new');
  },

  'marketing.ads.duplicate.ac2': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const first = await built(h, expect, account.id, { perSet: 2 });
    const second = await built(h, expect, account.id, { name: 'Summer offer', sets: 0 });
    const set = must(first.sets[0], 'the Ad set').set;
    const copy = await done(expect, rest(h, SAM), A.AdSetDuplicate, { id: set.id, adCampaignId: second.campaign.id }, 'copying the Ad set into the second Ad campaign');
    expect.equal([copy.adCampaignId, copy.delivery, copy.ads], [second.campaign.id, 'draft', 2], 'the second Ad campaign holds a draft copy with its two ads');
    const sets = (await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: second.campaign.id }, "listing the second Ad campaign's Ad sets")).adSets;
    expect.equal(sets.map((s) => s.id), [copy.id], 'it is in the second Ad campaign');
    const ads = (await adsOfAccount(h, expect, account.id)).filter((a) => a.adSetId === copy.id);
    expect.equal(ads.map((a) => a.name).sort(), first.ads.map((a) => a.name).sort(), 'with copies of its ads');
    expect.ok(ads.every((a) => a.delivery === 'draft' && a.adCampaignId === second.campaign.id), 'each a draft in the second Ad campaign');
    expect.equal((await campaignOf(h, expect, first.campaign.id)).adSets, 1, 'the first keeps its own Ad set');
  },

  'marketing.ads.duplicate.ac3': async ({ h, expect }) => {
    const one = await adAccount(h, expect);
    const other = await adAccount(h, expect);
    const first = await built(h, expect, one.account.id);
    const elsewhere = await built(h, expect, other.account.id, { name: 'Summer offer', sets: 0 });
    const set = must(first.sets[0], 'the Ad set').set;
    const outcome = await call(rest(h, SAM), A.AdSetDuplicate, { id: set.id, adCampaignId: elsewhere.campaign.id });
    refused(expect, outcome, 'invalid_input', 'copying an Ad set into an Ad campaign of another ad account', 'adCampaignId');
    expect.equal((await campaignOf(h, expect, elsewhere.campaign.id)).adSets, 0, 'nothing is made in the other Ad campaign');
    expect.equal((await campaignOf(h, expect, first.campaign.id)).adSets, 1, 'nor in the first');
    expect.equal((await adsOfAccount(h, expect, other.account.id)).length, 0, 'and no ad on the other ad account');
  },

  'marketing.ads.duplicate.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    const ad = must(b.ads[0], 'the ad');
    const { result: copy, reached } = await counting(h, ref, () => done(expect, rest(h, SAM), A.AdDuplicate, { id: ad.id, name: 'Spring offer, photo 2' }, 'copying the ad with a name'));
    expect.equal([copy.name, copy.delivery, copy.adSetId], ['Spring offer, photo 2', 'draft', ad.adSetId], 'a draft ad of that name sits in the same Ad set');
    expect.equal((await adOf(h, expect, copy.id)).creatives, ad.creatives, 'with the same creatives');
    expect.equal((await setOf(h, expect, ad.adSetId ?? '')).ads, 2, 'the Ad set holds both');
    expect.equal(reached, [], 'nothing reaches the network');
  },

  'marketing.ads.duplicate.ac5': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    await asLacking(h, 'marketing', ['create'], async (sam) => refused(expect, await call(sam, A.AdCampaignDuplicate, { id: b.campaign.id }), 'forbidden', 'copying an Ad campaign without create in Marketing'));
    const campaigns = (await done(expect, rest(h, SAM), A.AdCampaignList, { adAccountId: account.id }, "listing the ad account's Ad campaigns")).adCampaigns;
    expect.equal(campaigns.map((c) => c.id), [b.campaign.id], 'nothing is made');
  },

  'marketing.ads.duplicate.ac6': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id, { sets: 2, perSet: 1 });
    const copy = await done(expect, rest(h, SAM), A.AdCampaignDuplicate, { id: b.campaign.id }, 'copying the Ad campaign');
    const copiedSets = (await done(expect, rest(h, SAM), A.AdSetList, { adCampaignId: copy.id }, "listing the copy's Ad sets")).adSets;
    const copiedAds = (await adsOfAccount(h, expect, account.id)).filter((a) => a.adCampaignId === copy.id);
    expect.equal([copiedSets.length, copiedAds.length], [2, 2], 'the copy holds two Ad sets and two ads');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), copy.id, 'undoing the copy');
    refused(expect, await call(rest(h, SAM), A.AdCampaignGet, { id: copy.id }), 'not_found', 'the copy is gone');
    for (const s of copiedSets) refused(expect, await call(rest(h, SAM), A.AdSetGet, { id: s.id }), 'not_found', `the copy of ${s.name} is gone`);
    for (const a of copiedAds) refused(expect, await call(rest(h, SAM), A.AdGet, { id: a.id }), 'not_found', `the copy of ${a.name} is gone`);
    const original = await campaignOf(h, expect, b.campaign.id);
    expect.equal([original.name, original.budget, original.adSets, original.ads, original.delivery], [b.campaign.name, b.campaign.budget, 2, 2, 'draft'], 'the original is unchanged');
    for (const ad of b.ads) expect.equal((await adOf(h, expect, ad.id)).creatives, ad.creatives, `${ad.name} is unchanged`);
  },

  'marketing.ads.duplicate.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), A.AdCampaignDuplicate, { id: b.campaign.id }), 'not_found', "Birch's Admin copying Acme's Ad campaign");
    const acme = (await done(expect, rest(h, SAM), A.AdCampaignList, { adAccountId: account.id }, "listing Acme's Ad campaigns")).adCampaigns;
    expect.equal(acme.map((c) => c.id), [b.campaign.id], 'nothing is made in Acme');
    const birch = (await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), A.AdCampaignList, {}, "listing Birch's Ad campaigns")).adCampaigns;
    expect.ok(!birch.some((c) => c.adAccountId === account.id), 'nor in Birch');
  },
} satisfies Bindings;
