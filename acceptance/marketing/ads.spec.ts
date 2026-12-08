// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { approvalOf } from '../_support/steps.ts';
import { A, AD_TOOLS, activeAd, adAccount, adInput, adOf, atNetwork, draftAd, micros } from './ads-support.ts';
import { ADMIN, BIRCH_ADMIN, DAY, M, P, SAM, ada, approve, asLacking, assistantOf, attentionAbout, call, done, entries, refused, rest, undoLast } from './helpers.ts';

const TOOLS = [...AD_TOOLS, 'ads.publish'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.create.ac1': [...TOOLS, 'ads.sync', 'campaigns.list'],
  'marketing.ads.create.ac2': TOOLS,
  'marketing.ads.create.ac3': [...TOOLS, 'needs-attention.list'],
  'marketing.ads.create.ac4': TOOLS,
  'marketing.ads.create.ac5': [...TOOLS, 'approvals.get', 'approvals.decide'],
  'marketing.ads.create.ac6': [...TOOLS, 'ads.update', 'ads.sync', 'approvals.get'],
  'marketing.ads.create.ac7': [...TOOLS, 'ads.pause', 'ads.sync', 'activity-log.undo'],
  'marketing.ads.create.ac8': TOOLS,
  'marketing.ads.create.ac9': [...TOOLS, 'ads.list'],
};

async function approvalWords(h: Harness, expect: Expect, outcome: Outcome, approvalId: string): Promise<string> {
  const read = await done(expect, rest(h, ADMIN), P.ApprovalGet, { id: approvalId }, 'reading the approval');
  return [outcome.ok ? '' : outcome.error.message, read.summary, read.reason, JSON.stringify(read.amount)].join(' ');
}

const twenty = /(^|[^\d.])20([.,]00)?(\D|$)/;

export default {
  'marketing.ads.create.ac1': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const d = await draftAd(h, expect, account.id);
    const out = await done(expect, rest(h, SAM), A.AdPublish, { id: d.id }, 'publishing the ad');
    expect.equal(atNetwork(h, ref, d.name).length, 1, 'the fake ad network receives it once');
    expect.equal(out.delivery, 'in-review', 'it shows as in review');
    let read = out;
    for (let i = 0; i < 3 && read.delivery !== 'active'; i++) {
      await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'syncing the ad account');
      read = await adOf(h, expect, d.id);
    }
    expect.equal(read.delivery, 'active', 'and then active');
    expect.equal(atNetwork(h, ref, d.name).length, 1, 'still once at the network');
    const start = Date.parse(d.startsAt ?? '');
    for (const day of [0, 3, 6]) {
      const from = new Date(start + day * DAY + 3_600_000).toISOString();
      const to = new Date(start + day * DAY + 2 * 3_600_000).toISOString();
      const cal = await done(expect, rest(h, SAM), M.CampaignList, { from, to, types: ['ad'] }, `the calendar on day ${day + 1}`);
      expect.ok(cal.campaigns.some((c) => c.id === d.id), `it sits on the calendar on day ${day + 1} of its 7`);
    }
  },

  'marketing.ads.create.ac2': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const d = await draftAd(h, expect, account.id);
    await asLacking(h, 'marketing', ['publish'], async (sam) => refused(expect, await call(sam, A.AdPublish, { id: d.id }), 'forbidden', 'publishing the ad'));
    expect.equal(atNetwork(h, ref, d.name).length, 0, 'nothing reaches the network');
  },

  'marketing.ads.create.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const d = await draftAd(h, expect, account.id);
    h.fakes.marketing.ads.rejectNext('The text makes a health claim the policy does not allow.');
    await done(expect, rest(h, SAM), A.AdPublish, { id: d.id }, 'publishing the ad');
    const read = await adOf(h, expect, d.id);
    expect.equal(read.delivery, 'rejected', 'the ad shows as rejected');
    expect.ok((read.deliveryReason ?? '').includes('health claim'), `with the network's reason (${read.deliveryReason ?? 'none'})`);
    expect.equal(atNetwork(h, ref, d.name).length, 1, 'the network holds the one rejected ad');
    const items = await attentionAbout(h, expect, [d.name]);
    expect.ok(items.some((i) => i.fix.tool === 'ads.update'), `Needs attention lists it with a way to edit it (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
  },

  'marketing.ads.create.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const d = await draftAd(h, expect, account.id, { creatives: { feed: { headline: 'Spring offer', text: '20% off all week.' } } });
    refused(expect, await call(rest(h, SAM), A.AdPublish, { id: d.id }), 'invalid_input', 'publishing an ad with no stories creative', 'creatives.stories');
    expect.equal(atNetwork(h, ref, d.name).length, 0, 'nothing is sent');
  },

  'marketing.ads.create.ac5': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const d = await draftAd(h, expect, account.id);
    const { driver } = assistantOf(h, SAM);
    const first = await call(driver, A.AdPublish, { id: d.id });
    const approvalId = approvalOf(expect, first, 'the assistant publishing the ad');
    expect.equal(atNetwork(h, ref, d.name).length, 0, 'nothing reaches the network until a person approves');
    const words = await approvalWords(h, expect, first, approvalId);
    expect.ok(twenty.test(words) || words.includes(String(micros(20))), `the approval names the ad's budget of 20 a day (${words})`);
    expect.ok(/audience|targeting/i.test(words), `and its audience (${words})`);
    await approve(h, expect, approvalId);
    expect.done(await call(driver, A.AdPublish, { id: d.id }, { approvalId }), 'the assistant publishes again with the approval');
    expect.equal(atNetwork(h, ref, d.name).length, 1, 'then the ad reaches the network once');
  },

  'marketing.ads.create.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    const { driver } = assistantOf(h, SAM);
    const outcome = await call(driver, A.AdUpdate, { id: ad.id, budget: { kind: 'daily', amountMicros: micros(50) } });
    approvalOf(expect, outcome, 'the assistant raising the budget to 50 a day');
    expect.equal((await adOf(h, expect, ad.id)).budget.amountMicros, micros(20), 'the ad keeps 20 a day here');
    expect.equal(atNetwork(h, ref, ad.name).map((a) => a.budget.amountMicros), [micros(20)], 'and keeps running at 20 at the network');
  },

  'marketing.ads.create.ac7': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    await done(expect, rest(h, SAM), A.AdPause, { id: ad.id }, 'pausing the ad');
    expect.equal(atNetwork(h, ref, ad.name).map((a) => a.status), ['paused'], 'the network has it paused');
    await h.clock.advance(60_000);
    await undoLast(h, expect, rest(h, SAM), ad.id, 'undoing the pause');
    expect.equal(atNetwork(h, ref, ad.name).map((a) => a.status), ['active'], 'the network shows the ad active again');
    const log = await entries(h, ad.id);
    expect.ok(log.some((e) => e.undoOf === null && e.action.includes('pause')) && log.some((e) => e.undoOf !== null), `both changes are in the Activity log (${JSON.stringify(log.map((e) => [e.action, e.undoOf]))})`);
  },

  'marketing.ads.create.ac8': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, A.AdCreate, adInput(h, account.id));
    refused(expect, theirs, 'not_found', "Birch's Admin making a Birch ad on Acme's ad account");
    expect.equal(h.fakes.marketing.ads.ads(ref).length, 0, 'nothing reaches the network');
  },

  'marketing.ads.create.ac9': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const a = await ada(h, expect);
    const agent = h.liveAgent('Acme', { talkingTo: a.id, tools: ['ads.create', 'ads.publish'] });
    const outcome = await call(agent.driver('internal'), A.AdCreate, adInput(h, account.id));
    expect.ok(!outcome.ok, `it has no ad tool (${JSON.stringify(outcome).slice(0, 300)})`);
    expect.equal((await done(expect, rest(h, SAM), A.AdList, { adAccountId: account.id }, "listing the ad account's ads")).ads.length, 0, 'nothing is created');
    expect.equal(h.fakes.marketing.ads.ads(ref).length, 0, 'and nothing reaches the network');
  },
} satisfies Bindings;
