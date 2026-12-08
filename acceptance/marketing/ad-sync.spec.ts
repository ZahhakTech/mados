// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, AD_TOOLS, activeAd, adAccount, adOf, fakeAds, micros } from './ads-support.ts';
import { levelsOfAccount } from './ad-levels-support.ts';
import { ADMIN, BIRCH_ADMIN, HOUR, M, MINUTE, SAM, asLacking, attentionAbout, call, done, now, pass, refused, rest, undoLast } from './helpers.ts';

const SYNCED = ['ad-accounts.connect', 'ads.list'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.sync.ac1': [...SYNCED, 'campaigns.list'],
  'marketing.ads.sync.ac2': [...SYNCED, 'ads.sync'],
  'marketing.ads.sync.ac3': [...AD_TOOLS, 'ads.publish', 'ads.sync', 'needs-attention.list'],
  'marketing.ads.sync.ac4': [...AD_TOOLS, 'ads.publish', 'ads.sync', 'ads.update'],
  'marketing.ads.sync.ac5': [...AD_TOOLS, 'ads.publish', 'ads.sync'],
  'marketing.ads.sync.ac6': [...SYNCED, 'ads.sync'],
  'marketing.ads.sync.ac7': [...AD_TOOLS, 'ads.publish', 'ads.sync', 'ads.list', 'ad-accounts.update', 'ad-campaigns.list', 'ad-sets.list'],
  'marketing.ads.sync.ac8': [...SYNCED, 'ads.sync', 'ad-accounts.update', 'ad-campaigns.list', 'ad-sets.list'],
  'marketing.ads.sync.ac9': [...SYNCED, 'ads.sync', 'ad-accounts.update', 'ad-accounts.get', 'activity-log.undo', 'ad-campaigns.list', 'ad-sets.list'],
  'marketing.ads.sync.ac10': ['ad-accounts.connect', 'ad-accounts.update', 'ad-accounts.get'],
};

async function bringIn(h: Harness, expect: Expect, adAccountId: string, on: boolean, d = rest(h, ADMIN)) {
  const out = await done(expect, d, A.AdAccountUpdate, { id: adAccountId, syncCampaigns: on }, `turning ${on ? 'on' : 'off'} bringing in what is made at the network`);
  expect.equal(out.syncCampaigns, on, `bringing in what is made at the network is ${on ? 'on' : 'off'}`);
}

async function heldHere(h: Harness, expect: Expect, adAccountId: string, name: string) {
  const { campaigns, sets } = await levelsOfAccount(h, expect, adAccountId);
  const ads = (await done(expect, rest(h, SAM), A.AdList, { adAccountId, limit: 200 }, "listing the ad account's ads")).ads;
  return { campaigns: campaigns.filter((c) => c.name === name), sets: sets.filter((s) => s.name === name), ads: ads.filter((a) => a.name === name) };
}

const outsideName = (h: Parameters<typeof now>[0]) => `Made at the network ${now(h).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export default {
  'marketing.ads.sync.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const name = outsideName(h);
    fakeAds(h).makeAd(ref, { name, budgetMicros: micros(15) });
    await pass(h, HOUR + MINUTE);
    const listed = await done(expect, rest(h, SAM), A.AdList, { adAccountId: account.id }, "listing the ad account's ads");
    const ad = listed.ads.find((a) => a.name === name);
    expect.ok(ad !== undefined, `the ad made at the network is among Acme's ads within an hour (${JSON.stringify(listed.ads.map((a) => a.name))})`);
    if (!ad) return;
    expect.equal(ad.outside, true, 'marked as made in the network');
    expect.equal(ad.budget.amountMicros, micros(15), "with the network's budget");
    const cal = await done(expect, rest(h, SAM), M.CampaignList, { from: new Date(now(h) - 2 * HOUR).toISOString(), to: new Date(now(h) + HOUR).toISOString(), types: ['ad'] }, 'the calendar');
    expect.ok(cal.campaigns.some((c) => c.id === ad.id), 'and it sits on the calendar');
  },

  'marketing.ads.sync.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    fakeAds(h).makeAd(ref, { name: outsideName(h) });
    const synced = await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'syncing the ad account');
    expect.equal(synced.results[0]?.added, 1, 'Acme has a synced ad');
    await asLacking(h, 'marketing', ['view'], async (sam) => refused(expect, await call(sam, A.AdList, { adAccountId: account.id }), 'forbidden', 'listing the ads'));
  },

  'marketing.ads.sync.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    const [there] = fakeAds(h).ads(ref).filter((a) => a.name === ad.name);
    if (!there) throw new Error('the ad is not at the network');
    fakeAds(h).revoke();
    fakeAds(h).changeAd(ref, there.ref, { budgetMicros: micros(35), name: `${ad.name} renamed` });
    await pass(h, HOUR + MINUTE);
    const after = await adOf(h, expect, ad.id);
    expect.equal(after.budget.amountMicros, micros(20), 'the budget here is unchanged');
    expect.equal(after.name, ad.name, 'and so is the name');
    const items = await attentionAbout(h, expect, [account.name]);
    expect.ok(items.some((i) => i.fix.tool === 'ad-accounts.connect'), `Needs attention lists the ad account with a reconnect link (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
  },

  'marketing.ads.sync.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    const [there] = fakeAds(h).ads(ref).filter((a) => a.name === ad.name);
    if (!there) throw new Error('the ad is not at the network');
    await done(expect, rest(h, SAM), A.AdUpdate, { id: ad.id, budget: { kind: 'daily', amountMicros: micros(40) } }, 'raising the budget to 40 here');
    await h.clock.advance(MINUTE);
    fakeAds(h).changeAd(ref, there.ref, { budgetMicros: micros(30) });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the sync');
    const after = await adOf(h, expect, ad.id);
    expect.equal(after.budget.amountMicros, micros(30), "the ad keeps the network's 30");
    const budget = after.conflict.find((c) => c.field === 'budget');
    const shown = JSON.stringify(budget ?? after.conflict);
    expect.ok(budget !== undefined && shown.includes(String(micros(30))) && shown.includes(String(micros(40))), `its page shows both changes, 30 at the network and 40 here (${shown})`);
  },

  'marketing.ads.sync.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    const [there] = fakeAds(h).ads(ref).filter((a) => a.name === ad.name);
    if (!there) throw new Error('the ad is not at the network');
    fakeAds(h).setDays(ref, there.ref, [{ day: new Date(now(h)).toISOString().slice(0, 10), spendMicros: micros(12), impressions: 1_000, clicks: 50, results: 4 }]);
    await pass(h, HOUR + MINUTE);
    const after = await adOf(h, expect, ad.id);
    expect.equal(after.figures.impressions, 1_000, 'the ad shows 1,000 impressions');
    expect.equal(after.figures.clicks, 50, 'and 50 clicks');
  },

  'marketing.ads.sync.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const name = outsideName(h);
    fakeAds(h).makeAd(ref, { name });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'syncing the ad account');
    const acme = (await done(expect, rest(h, SAM), A.AdList, { adAccountId: account.id }, "Acme's ads")).ads;
    expect.ok(acme.some((a) => a.name === name), 'Acme has the synced ad');
    const birch = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), A.AdList, {}, "listing Birch's ads");
    const ids = new Set(acme.map((a) => a.id));
    expect.ok(!birch.ads.some((a) => ids.has(a.id) || a.name === name || a.adAccountId === account.id), `none of Acme's ads appear (${JSON.stringify(birch.ads.map((a) => a.name))})`);
  },

  'marketing.ads.sync.ac7': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ours = await activeAd(h, expect, account.id);
    const [there] = fakeAds(h).ads(ref).filter((a) => a.name === ours.name);
    if (!there) throw new Error('the ad is not at the network');
    await bringIn(h, expect, account.id, false);
    fakeAds(h).makeAd(ref, { name: 'Autumn sale', budgetMicros: micros(15) });
    fakeAds(h).setDays(ref, there.ref, [{ day: new Date(now(h)).toISOString().slice(0, 10), spendMicros: micros(12), impressions: 1_000, clicks: 30, results: 2 }]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the next sync');
    const held = await heldHere(h, expect, account.id, 'Autumn sale');
    expect.equal([held.campaigns.length, held.sets.length, held.ads.length], [0, 0, 0], `the sync brings in neither the Ad campaign 'Autumn sale' nor its Ad set or ad (${JSON.stringify(held)})`);
    const after = await adOf(h, expect, ours.id);
    expect.equal([after.figures.impressions, after.figures.spendMicros], [1_000, micros(12)], 'their own ad shows the 1,000 impressions and the 12 it spent');
  },

  'marketing.ads.sync.ac8': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    await bringIn(h, expect, account.id, false);
    fakeAds(h).makeAd(ref, { name: 'Autumn sale', budgetMicros: micros(15) });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'a sync while it is off');
    const before = await heldHere(h, expect, account.id, 'Autumn sale');
    expect.equal([before.campaigns.length, before.ads.length], [0, 0], "the sync left out 'Autumn sale'");
    await bringIn(h, expect, account.id, true, h.as(ADMIN, { subAccount: 'Acme' }).driver('cli'));
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the next sync');
    const held = await heldHere(h, expect, account.id, 'Autumn sale');
    expect.equal(held.campaigns.map((c) => c.outside), [true], `the Ad campaign 'Autumn sale' is brought in, marked as made in the network (${JSON.stringify(held.campaigns.map((c) => c.name))})`);
    expect.equal(held.ads.map((a) => a.outside), [true], `and so is its ad (${JSON.stringify(held.ads.map((a) => a.name))})`);
  },

  'marketing.ads.sync.ac9': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    await bringIn(h, expect, account.id, false);
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, ADMIN), account.id, 'undoing turning it off');
    const read = await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: account.id }, 'reading the ad account');
    expect.equal(read.syncCampaigns, true, 'bringing in what is made at the network is on again');
    fakeAds(h).makeAd(ref, { name: 'Winter sale', budgetMicros: micros(15) });
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the next sync');
    const held = await heldHere(h, expect, account.id, 'Winter sale');
    expect.equal([held.campaigns.length, held.ads.length], [1, 1], `the next sync brings in the Ad campaign 'Winter sale' and its ad (${JSON.stringify(held)})`);
  },

  'marketing.ads.sync.ac10': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    await asLacking(h, 'marketing', ['manage-settings'], async (sam) =>
      refused(expect, await call(sam, A.AdAccountUpdate, { id: account.id, syncCampaigns: false }), 'forbidden', 'turning off bringing in what is made at the network'),
    );
    const read = await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: account.id }, 'reading the ad account');
    expect.equal(read.syncCampaigns, true, 'it stays on');
  },
} satisfies Bindings;
