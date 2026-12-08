// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Out } from '../contracts/shared.ts';
import { A, CLOSED_ADS, adAccount, micros } from './ads-support.ts';
import { BUILD_TOOLS, built, campaignOf, must, schedule } from './ad-levels-support.ts';
import { SAM, asLacking, assistantOf, call, done, entries, mentions, refused, rest } from './helpers.ts';

type Score = Out<typeof A.AdCampaignScore>;

const SCORED = ['ad-accounts.connect', 'ad-campaigns.create', 'ad-campaigns.score'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.score.ac1': [...BUILD_TOOLS, 'ad-campaigns.get', 'ad-campaigns.score'],
  'marketing.ads.score.ac2': SCORED,
  'marketing.ads.score.ac3': [...SCORED, 'ad-sets.create'],
  'marketing.ads.score.ac4': [...BUILD_TOOLS, 'ad-campaigns.get', 'ad-campaigns.score'],
  'marketing.ads.score.ac5': [...BUILD_TOOLS, 'ad-campaigns.get', 'ad-campaigns.score'],
  'marketing.ads.score.ac6': [...BUILD_TOOLS, 'ad-campaigns.get', 'ad-campaigns.score'],
  'marketing.ads.score.ac7': [...BUILD_TOOLS, 'ad-campaigns.get', 'ad-campaigns.score'],
};

const impactOf = (score: number) => (score < 40 ? 'high' : score < 70 ? 'medium' : 'low');

function partOf(score: Score, part: 'audience' | 'budget' | 'creative') {
  return must(
    score.parts.find((p) => p.part === part),
    `the ${part} part`,
  );
}

const scoreOf = (h: Harness, expect: Expect, id: string, d = rest(h, SAM)) => done(expect, d, A.AdCampaignScore, { id }, 'scoring the Ad campaign');

const plainCampaign = (h: Harness, expect: Expect, adAccountId: string) =>
  done(expect, rest(h, SAM), A.AdCampaignCreate, { adAccountId, name: 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: micros(20) } }, 'drafting an Ad campaign');

export default {
  'marketing.ads.score.ac1': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    const cli = h.as(SAM, { subAccount: 'Acme' }).driver('cli');
    const score = await scoreOf(h, expect, b.campaign.id, cli);
    expect.ok(Number.isInteger(score.score) && score.score >= 0 && score.score <= 100, `a total from 0 to 100 (${score.score})`);
    expect.equal(score.parts.map((p) => p.part).sort(), ['audience', 'budget', 'creative'], 'three parts: audience, budget and creative');
    for (const p of score.parts) {
      expect.ok(p.score >= 0 && p.score <= 100, `${p.part} scores from 0 to 100 (${p.score})`);
      expect.ok(p.reason.trim().length > 0, `${p.part} gives a reason`);
      expect.equal(p.impact, impactOf(p.score), `${p.part}'s impact is the one its score of ${p.score} gives`);
      if (p.score < 70) expect.ok(p.fix !== null && p.fix.tool.length > 0 && typeof p.fix.input === 'object', `${p.part}, below 70, has a fix naming a tool and its input (${JSON.stringify(p.fix)})`);
      else expect.equal(p.fix, null, `${p.part}, at ${p.score}, has no fix`);
    }
  },

  'marketing.ads.score.ac4': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const least = await built(h, expect, account.id, { name: 'Spring offer, the least', budget: 1 });
    const tenfold = await built(h, expect, account.id, { name: 'Spring offer, ten times the least', budget: 10 });
    const low = partOf(await scoreOf(h, expect, least.campaign.id), 'budget');
    expect.ok(low.score < 40 && low.impact === 'high', `at the least of 1 a day it scores low on budget, below 40 with a high impact (${low.score}, ${low.impact})`);
    const ids = [least.campaign.id, ...least.sets.map((s) => s.set.id)];
    const named = low.fix === null ? [] : Object.values(low.fix.input);
    expect.ok(
      low.fix !== null && ['ad-campaigns.update', 'ad-sets.update'].includes(low.fix.tool) && named.some((v) => typeof v === 'string' && ids.includes(v)),
      `with a fix raising its budget, naming the Ad campaign or its Ad set (${JSON.stringify(low.fix)})`,
    );
    const full = partOf(await scoreOf(h, expect, tenfold.campaign.id), 'budget');
    expect.equal([full.score, full.fix], [100, null], 'at 10 a day it scores 100 on budget, with no fix');
  },

  'marketing.ads.score.ac5': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    const before = await campaignOf(h, expect, b.campaign.id);
    const logged = (await entries(h, b.campaign.id)).length;
    await scoreOf(h, expect, b.campaign.id);
    const after = await campaignOf(h, expect, b.campaign.id);
    expect.equal(after, before, 'nothing about the Ad campaign changes');
    expect.equal((await entries(h, b.campaign.id)).length, logged, 'and the Activity log records nothing');
  },

  'marketing.ads.score.ac6': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const b = await built(h, expect, account.id);
    await asLacking(h, 'marketing', ['view'], async (sam) => refused(expect, await call(sam, A.AdCampaignScore, { id: b.campaign.id }), 'forbidden', 'scoring the Ad campaign without view in Marketing'));
  },

  'marketing.ads.score.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect, { network: CLOSED_ADS });
    const b = await built(h, expect, account.id);
    const { driver } = assistantOf(h, SAM);
    const outcome = await call(driver, A.AdCampaignScore, { id: b.campaign.id });
    expect.refused(outcome, 'closed_to_surface', 'the assistant scoring an Ad campaign on a network closed to outside agents');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['outside agents'], 'the response says the network does not allow outside agents');
  },

  'marketing.ads.score.ac2': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const campaign = await plainCampaign(h, expect, account.id);
    const score = await scoreOf(h, expect, campaign.id);
    const audience = partOf(score, 'audience');
    const creative = partOf(score, 'creative');
    expect.equal([audience.score, audience.impact, creative.score, creative.impact], [0, 'high', 0, 'high'], 'the audience and the creative each score 0 with a high impact');
    expect.equal(audience.fix?.tool, 'ad-sets.create', `the audience's fix adds an Ad set (${JSON.stringify(audience.fix)})`);
    expect.equal(audience.fix?.input['adCampaignId'], campaign.id, `to that Ad campaign, which its input names (${JSON.stringify(audience.fix)})`);
    expect.equal(creative.fix?.tool, 'ads.create', `the creative's fix adds an ad (${JSON.stringify(creative.fix)})`);
  },

  'marketing.ads.score.ac3': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const campaign = await plainCampaign(h, expect, account.id);
    const set = await done(expect, rest(h, SAM), A.AdSetCreate, { adCampaignId: campaign.id, name: 'New York, 25 to 54', ...schedule(h) }, 'drafting its one Ad set');
    const creative = partOf(await scoreOf(h, expect, campaign.id), 'creative');
    expect.equal([creative.score, creative.impact], [0, 'high'], 'the creative scores 0 with a high impact');
    expect.equal(creative.fix?.tool, 'ads.create', `its fix adds an ad (${JSON.stringify(creative.fix)})`);
    expect.equal(creative.fix?.input['adSetId'], set.id, `to that Ad set, which its input names (${JSON.stringify(creative.fix)})`);
  },
} satisfies Bindings;
