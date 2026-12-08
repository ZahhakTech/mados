// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { approvalOf } from '../_support/steps.ts';
import { A, adAccount } from './ads-support.ts';
import { RUN_TOOLS, built, campaignOf, counting, must, netAd, netCampaign, netSet, running, setOf } from './ad-levels-support.ts';
import { BIRCH_ADMIN, MINUTE, SAM, asLacking, assistantOf, call, done, mentions, pass, refused, rest, undoLast } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.ads.level-pause.ac1': [...RUN_TOOLS, 'ad-campaigns.get', 'ad-sets.get'],
  'marketing.ads.level-pause.ac2': ['ad-accounts.connect', 'ad-campaigns.create', 'ad-sets.create', 'ads.create', 'ad-campaigns.get'],
  'marketing.ads.level-pause.ac3': [...RUN_TOOLS, 'ad-sets.get'],
  'marketing.ads.level-pause.ac4': [...RUN_TOOLS, 'ad-campaigns.get'],
  'marketing.ads.level-pause.ac5': [...RUN_TOOLS, 'ad-sets.get', 'activity-log.undo'],
  'marketing.ads.level-pause.ac6': [...RUN_TOOLS, 'ad-campaigns.get'],
};

export default {
  'marketing.ads.level-pause.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const set = must(b.sets[0], 'the Ad set').set;
    const ad = must(b.ads[0], 'the ad');
    const states = () => [must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').status, must(netSet(h, ref, set.id), 'the Ad set').status, must(netAd(h, ref, ad.id), 'the ad').status];
    expect.equal(states(), ['active', 'active', 'active'], 'each runs at the network');
    expect.equal((await done(expect, rest(h, SAM), A.AdCampaignPause, { id: b.campaign.id }, 'pausing the Ad campaign')).delivery, 'paused', 'the Ad campaign shows paused');
    expect.equal(states(), ['paused', 'active', 'active'], 'the network shows the campaign paused at its own level');
    expect.equal((await done(expect, rest(h, SAM), A.AdSetPause, { id: set.id }, 'pausing the Ad set')).delivery, 'paused', 'the Ad set shows paused');
    expect.equal(states(), ['paused', 'paused', 'active'], 'then the ad set at its own level');
    expect.equal((await done(expect, rest(h, SAM), A.AdPause, { id: ad.id }, 'pausing the ad')).delivery, 'paused', 'the ad shows paused');
    expect.equal(states(), ['paused', 'paused', 'paused'], 'then the ad at its own level');
  },

  'marketing.ads.level-pause.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    const { result: outcome, reached } = await counting(h, ref, () => call(rest(h, SAM), A.AdCampaignPause, { id: b.campaign.id }));
    const words = refused(expect, outcome, 'invalid_input', 'pausing a draft Ad campaign');
    mentions(expect, words, ['only', 'at its network'], 'it says only what is at its network can pause');
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).delivery, 'draft', 'it stays a draft');
  },

  'marketing.ads.level-pause.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const set = must(b.sets[0], 'the Ad set').set;
    await done(expect, rest(h, SAM), A.AdSetPause, { id: set.id }, 'pausing the Ad set');
    const { driver } = assistantOf(h, SAM);
    const { result: outcome, reached } = await counting(h, ref, () => call(driver, A.AdSetPause, { id: set.id, paused: false }));
    approvalOf(expect, outcome, 'the assistant resuming the Ad set');
    expect.equal(reached, [], 'nothing reaches the network until a person approves');
    expect.equal(must(netSet(h, ref, set.id), 'the Ad set').status, 'paused', 'the network keeps it paused');
    expect.equal((await setOf(h, expect, set.id)).delivery, 'paused', 'and so does the Ad set here');
  },

  'marketing.ads.level-pause.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    await asLacking(h, 'marketing', ['publish'], async (sam) => refused(expect, await call(sam, A.AdCampaignPause, { id: b.campaign.id }), 'forbidden', 'pausing the Ad campaign with edit but not publish in Marketing'));
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').status, 'active', 'it keeps running at the network');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).delivery, 'active', 'and here');
  },

  'marketing.ads.level-pause.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const set = must(b.sets[0], 'the Ad set').set;
    await done(expect, rest(h, SAM), A.AdSetPause, { id: set.id }, 'pausing the Ad set');
    expect.equal(must(netSet(h, ref, set.id), 'the Ad set').status, 'paused', 'the network has the ad set paused');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), set.id, 'undoing the pause');
    expect.equal(must(netSet(h, ref, set.id), 'the Ad set').status, 'active', 'the network shows the ad set running again');
    expect.equal((await setOf(h, expect, set.id)).delivery, 'active', 'and so does the Ad set here');
  },

  'marketing.ads.level-pause.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id);
    const { result: outcome, reached } = await counting(h, ref, () => call(rest(h, BIRCH_ADMIN, 'Birch'), A.AdCampaignPause, { id: b.campaign.id }));
    refused(expect, outcome, 'not_found', "Birch's Admin pausing Acme's Ad campaign");
    expect.equal(reached, [], 'nothing reaches the network');
    expect.equal(must(netCampaign(h, ref, b.campaign.id), 'the Ad campaign').status, 'active', 'it keeps running');
    expect.equal((await campaignOf(h, expect, b.campaign.id)).delivery, 'active', 'and here');
  },
} satisfies Bindings;
