// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, CLOSED_ADS, CREATIVES, adAccount, fakeAds, micros } from './ads-support.ts';
import { RUN_TOOLS, built, must, netAd, schedule } from './ad-levels-support.ts';
import { DAY, MINUTE, SAM, asLacking, call, done, pass, refused, rest } from './helpers.ts';

const MADE = ['ad-accounts.connect', 'ad-audiences.activity.create', 'ad-audiences.list'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.activity-audiences.ac1': [...MADE, 'ad-accounts.datasets'],
  'marketing.ads.activity-audiences.ac2': MADE,
  'marketing.ads.activity-audiences.ac3': [...MADE, ...RUN_TOOLS],
  'marketing.ads.activity-audiences.ac4': [...MADE, 'ad-leads.forms.list', 'ad-audiences.sync'],
  'marketing.ads.activity-audiences.ac5': MADE,
  'marketing.ads.activity-audiences.ac6': MADE,
  'marketing.ads.activity-audiences.ac7': MADE,
};

const heldAt = (h: Harness, ref: string, name: string, network?: string) =>
  fakeAds(h, network)
    .audiences(ref)
    .filter((a) => a.name === name || a.name.startsWith(`${name} (`));

async function listed(h: Harness, expect: Expect, adAccountId: string) {
  return (await done(expect, rest(h, SAM), A.AdAudienceList, { adAccountId }, "listing the ad account's audiences")).audiences;
}

function pageOf(account: { pages: readonly { ref: string }[] }): string {
  const page = account.pages[0];
  if (!page) throw new Error('the sign-in offered no page');
  return page.ref;
}

export default {
  'marketing.ads.activity-audiences.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const { datasets } = await done(expect, rest(h, SAM), A.AdAccountDatasets, { id: account.id }, "listing the ad account's datasets");
    const dataset = must(datasets.find((d) => d.name === 'Website visits'), "the dataset 'Website visits'");
    const name = 'Visited in the last 30 days';
    const source = { kind: 'website' as const, ref: dataset.ref, days: 30 };
    const made = await done(expect, rest(h, SAM), A.AdAudienceActivityCreate, { adAccountId: account.id, name, source }, `making the audience '${name}'`);
    expect.equal([made.name, made.source, made.smartListId], [name, source, null], 'it is made from the website visitors over 30 days, from no smart list');
    const there = heldAt(h, ref, name);
    expect.equal(there.length, 1, `the network holds that audience (${JSON.stringify(fakeAds(h).audiences(ref).map((a) => a.name))})`);
    expect.equal(there[0]?.people.length, 0, 'filled by the network itself: no Contact is sent to it');
    expect.equal(made.size, 0, 'and ours counts none sent');
    expect.ok((await listed(h, expect, account.id)).some((a) => a.id === made.id), 'it is among the ad account\'s audiences');
  },

  'marketing.ads.activity-audiences.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const name = 'Engaged with the page';
    const input = { adAccountId: account.id, name, source: { kind: 'page' as const, ref: pageOf(account), days: 90 } };
    const first = await done(expect, rest(h, SAM), A.AdAudienceActivityCreate, input, `making the audience '${name}'`);
    const again = await done(expect, rest(h, SAM), A.AdAudienceActivityCreate, input, 'making it again with the same name and source');
    expect.equal(again.id, first.id, 'it is kept: the same audience answers');
    const there = heldAt(h, ref, name);
    expect.equal(there.length, 1, `the network still holds one such audience (${JSON.stringify(fakeAds(h).audiences(ref).map((a) => a.name))})`);
    expect.equal(there[0]?.people.length, 0, 'and nothing is sent again');
    expect.equal((await listed(h, expect, account.id)).filter((a) => a.name === name).length, 1, 'the ad account lists it once');
  },

  'marketing.ads.activity-audiences.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const name = 'Engaged with the page';
    const audience = await done(expect, rest(h, SAM), A.AdAudienceActivityCreate, { adAccountId: account.id, name, source: { kind: 'page', ref: pageOf(account), days: 90 } }, `making the audience '${name}'`);
    const networkRef = must(heldAt(h, ref, name)[0], 'the audience at the network').ref;
    const b = await built(h, expect, account.id, { sets: 0 });
    const set = await done(expect, rest(h, SAM), A.AdSetCreate, { adCampaignId: b.campaign.id, name: 'People who engaged with the page', ...schedule(h), audienceId: audience.id }, 'drafting an Ad set using it');
    expect.equal(set.audienceId, audience.id, 'the Ad set holds that audience');
    const ad = await done(expect, rest(h, SAM), A.AdInSet, { adSetId: set.id, name: 'Spring offer, photo 1', creatives: CREATIVES }, 'drafting an ad in that Ad set');
    await done(expect, rest(h, SAM), A.AdPublish, { id: ad.id }, 'publishing the ad');
    const there = must(netAd(h, ref, ad.id), 'the ad at the network');
    expect.equal(there.spec.audienceRef, networkRef, `the ad reaches the network aimed at that audience (${String(there.spec.audienceRef)})`);
    expect.equal(there.budget.amountMicros, micros(20), 'with its Ad campaign\'s budget');
  },

  'marketing.ads.activity-audiences.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const { forms } = await done(expect, rest(h, SAM), A.AdLeadFormList, { adAccountId: account.id, pageRef: pageOf(account) }, "listing the page's lead forms");
    const form = must(forms.find((f) => f.name === 'Contact us'), "the page's lead form 'Contact us'");
    const name = 'Opened the form';
    const audience = await done(expect, rest(h, SAM), A.AdAudienceActivityCreate, { adAccountId: account.id, name, source: { kind: 'lead-form', ref: form.ref, days: 60 } }, `making the audience '${name}'`);
    const before = heldAt(h, ref, name);
    expect.equal(before.length, 1, 'the network holds the audience');
    await pass(h, DAY + MINUTE);
    const sent = await call(rest(h, SAM), A.AdAudienceSync, { id: audience.id });
    expect.ok(sent.ok || sent.error.code === 'invalid_input', `asking to send it again sends nothing: kept or refused as such (${JSON.stringify(sent.ok ? sent.data : sent.error)})`);
    const after = heldAt(h, ref, name);
    expect.equal(after, before, "the network's audience is left as it was");
    expect.equal(after[0]?.people.length, 0, 'with no one sent to it');
    const ours = must((await listed(h, expect, account.id)).find((a) => a.id === audience.id), 'the audience here');
    expect.equal([ours.size, ours.status, ours.source], [0, 'ready', audience.source], 'ours counts none sent and keeps its source');
  },

  'marketing.ads.activity-audiences.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect, { network: CLOSED_ADS });
    const outcome = await call(rest(h, SAM), A.AdAudienceActivityCreate, { adAccountId: account.id, name: 'Engaged with the page', source: { kind: 'page', ref: pageOf(account), days: 30 } });
    refused(expect, outcome, 'invalid_input', 'an audience of the page\'s people on a network that makes no such audiences', 'source');
    expect.equal(fakeAds(h, CLOSED_ADS).audiences(ref).length, 0, 'nothing is made at the network');
    expect.equal((await listed(h, expect, account.id)).length, 0, 'nor here');
  },

  'marketing.ads.activity-audiences.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const outcome = await call(rest(h, SAM), A.AdAudienceActivityCreate, { adAccountId: account.id, name: 'Engaged with the page', source: { kind: 'page', ref: pageOf(account), days: 400 } });
    refused(expect, outcome, 'invalid_input', "an audience of the page's people over the last 400 days", 'source.days');
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'nothing is made at the network');
    expect.equal((await listed(h, expect, account.id)).length, 0, 'nor here');
  },

  'marketing.ads.activity-audiences.ac7': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    await asLacking(h, 'marketing', ['create'], async (sam) =>
      refused(expect, await call(sam, A.AdAudienceActivityCreate, { adAccountId: account.id, name: 'Engaged with the page', source: { kind: 'page', ref: pageOf(account), days: 30 } }), 'forbidden', "making an audience of the page's people"),
    );
    expect.equal(fakeAds(h).audiences(ref).length, 0, 'nothing is made at the network');
    expect.equal((await listed(h, expect, account.id)).length, 0, 'nor here');
  },
} satisfies Bindings;
