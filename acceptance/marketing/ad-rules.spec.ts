// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, adAccount, fakeAds, micros } from './ads-support.ts';
import { RUN_TOOLS, adOf, day, must, netAd, netSet, notificationsOf, nyDate, pauseRefused, running, setOf, type Built } from './ad-levels-support.ts';
import { attention } from '../_support/platform.ts';
import { ADMIN, BIRCH_ADMIN, HOUR, MINUTE, SAM, asLacking, attentionAbout, call, done, eventsAbout, pass, poll, refused, rest, undoLast } from './helpers.ts';

const RULES = [...RUN_TOOLS, 'ad-rules.create', 'ad-rules.list'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.rules.ac1': [...RULES, 'notifications.list'],
  'marketing.ads.rules.ac2': [...RULES, 'notifications.list'],
  'marketing.ads.rules.ac3': [...RULES],
  'marketing.ads.rules.ac4': [...RULES, 'ad-sets.get'],
  'marketing.ads.rules.ac5': [...RULES, 'ad-rules.update', 'notifications.list'],
  'marketing.ads.rules.ac6': [...RULES, 'needs-attention.list'],
  'marketing.ads.rules.ac7': [...RULES],
  'marketing.ads.rules.ac8': [...RULES],
  'marketing.ads.rules.ac9': [...RULES, 'activity-log.undo'],
  'marketing.ads.rules.ac10': [...RULES, 'ad-rules.update'],
  'marketing.ads.rules.ac11': [...RULES, 'ad-accounts.get', 'needs-attention.list'],
};

const COSTLY = { name: 'Pause costly leads', metric: 'cost-per-lead', op: 'above', value: micros(25), days: 3 } as const;

interface Live {
  account: { id: string; name: string };
  ref: string;
  b: Built;
  ad: Built['ads'][number];
  adRef: string;
}

async function costing(h: Harness, expect: Expect, spend: number, leads: number): Promise<Live> {
  const { account, ref } = await adAccount(h, expect);
  const b = await running(h, expect, account.id);
  const ad = must(b.ads[0], 'the ad');
  const adRef = must(netAd(h, ref, ad.id), ad.name).ref;
  fakeAds(h).setDays(ref, adRef, [day(nyDate(h), { spend, impressions: 1_000, clicks: 40, leads })]);
  await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read of the figures');
  return { account, ref, b, ad, adRef };
}

const hourly = (h: Harness) => pass(h, HOUR + MINUTE);

async function told(h: Harness, expect: Expect, ruleId: string, adName: string, wait = true) {
  const find = async () => (await notificationsOf(h, expect, SAM)).filter((n) => n.recordId === ruleId && `${n.title} ${n.body}`.includes(adName));
  if (!wait) return find();
  return poll(async () => {
    const found = await find();
    return found.length > 0 ? found : null;
  }, 'Sam to get a Notification naming the ad', 15_000).catch(find);
}

export default {
  'marketing.ads.rules.ac1': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY }, 'setting the rule on ads');
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'paused', 'the ad is paused at the network');
    const read = await adOf(h, expect, live.ad.id);
    expect.equal(read.delivery, 'paused', 'and here');
    expect.ok(/rule/i.test(read.deliveryReason ?? '') && (read.deliveryReason ?? '').includes(COSTLY.name), `it shows it was paused by the rule (${read.deliveryReason ?? 'no reason'})`);
    expect.ok((await told(h, expect, rule.id, live.ad.name)).length > 0, `Sam gets a Notification naming the ad (${JSON.stringify((await notificationsOf(h, expect, SAM)).slice(0, 3))})`);
  },

  'marketing.ads.rules.ac2': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY, name: 'Tell me about costly leads', action: 'notify' }, 'setting the rule only to tell');
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'active', 'the ad keeps running at the network');
    expect.equal((await adOf(h, expect, live.ad.id)).delivery, 'active', 'and here');
    expect.ok((await told(h, expect, rule.id, live.ad.name)).length > 0, 'Sam gets a Notification naming it');
  },

  'marketing.ads.rules.ac3': async ({ h, expect }) => {
    const live = await costing(h, expect, 40, 0);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY }, 'setting the rule on ads');
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'paused', 'the ad is paused');
    const listed = (await done(expect, rest(h, SAM), A.AdRuleList, { adAccountId: live.account.id }, 'listing the rules')).rules.find((r) => r.id === rule.id);
    const matched = listed?.lastRun?.matched.find((m) => m.id === live.ad.id);
    expect.ok(matched !== undefined, `the check counted its cost per lead as above the value (${JSON.stringify(listed?.lastRun)})`);
  },

  'marketing.ads.rules.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 1, perSet: 2 });
    const [first, second] = b.ads.map((ad) => must(netAd(h, ref, ad.id), ad.name).ref);
    if (!first || !second) throw new Error('two ads run');
    fakeAds(h).setDays(ref, first, [day(nyDate(h), { spend: 60, impressions: 1_000, clicks: 30, leads: 1 })]);
    fakeAds(h).setDays(ref, second, [day(nyDate(h), { spend: 40, impressions: 1_000, clicks: 20, leads: 1 })]);
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId: account.id }, 'the read of the figures');
    const set = must(b.sets[0], 'the Ad set').set;
    expect.equal([(await setOf(h, expect, set.id)).figures.spendMicros, (await setOf(h, expect, set.id)).figures.leads], [micros(100), 2], "the Ad set's ads spent 100 with 2 leads");
    await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: account.id, level: 'ad-set', ...COSTLY, name: 'Pause costly Ad sets' }, 'setting the rule over Ad sets');
    await hourly(h);
    expect.equal(must(netSet(h, ref, set.id), 'the Ad set').status, 'paused', 'the Ad set is paused at the network');
    expect.equal((await setOf(h, expect, set.id)).delivery, 'paused', 'and here');
  },

  'marketing.ads.rules.ac5': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY }, 'setting the rule on ads');
    await done(expect, rest(h, SAM), A.AdRuleUpdate, { id: rule.id, active: false }, 'switching the rule off');
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'active', 'the ad keeps running');
    expect.equal((await adOf(h, expect, live.ad.id)).delivery, 'active', 'and here');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect.equal((await notificationsOf(h, expect, SAM)).filter((n) => n.recordId === rule.id).length, 0, 'no Notification is sent');
  },


  'marketing.ads.rules.ac7': async ({ h, expect }) => {
    const first = await adAccount(h, expect);
    const second = await adAccount(h, expect);
    const theirs = await running(h, expect, second.account.id);
    const outcome = await call(rest(h, SAM), A.AdRuleCreate, { adAccountId: first.account.id, level: 'ad', targetIds: [must(theirs.ads[0], 'the ad').id], ...COSTLY });
    refused(expect, outcome, 'invalid_input', 'a rule on the first ad account naming an ad of the second', 'targetIds.0');
    expect.equal((await done(expect, rest(h, SAM), A.AdRuleList, { adAccountId: first.account.id }, 'listing the rules')).rules.length, 0, 'no rule is made');
  },

  'marketing.ads.rules.ac8': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    await asLacking(h, 'marketing', ['publish'], async (sam) => refused(expect, await call(sam, A.AdRuleCreate, { adAccountId: account.id, level: 'ad', ...COSTLY }), 'forbidden', 'setting a rule with edit but not publish in Marketing'));
    expect.equal((await done(expect, rest(h, SAM), A.AdRuleList, { adAccountId: account.id }, 'listing the rules')).rules.length, 0, 'no rule is made');
  },

  'marketing.ads.rules.ac9': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY }, 'setting the rule on ads');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), rule.id, 'undoing the rule');
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'active', 'the ad keeps running');
    expect.equal((await adOf(h, expect, live.ad.id)).delivery, 'active', 'and here');
  },

  'marketing.ads.rules.ac10': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: account.id, level: 'ad', ...COSTLY }, 'setting the rule');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), A.AdRuleUpdate, { id: rule.id, active: false }), 'not_found', "Birch's Admin switching Acme's rule off");
    const listed = (await done(expect, rest(h, SAM), A.AdRuleList, { adAccountId: account.id }, 'listing the rules')).rules.find((r) => r.id === rule.id);
    expect.equal(listed?.active, true, 'it stays on');
  },

  'marketing.ads.rules.ac11': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY }, 'setting the rule on ads');
    fakeAds(h).revoke(live.ref);
    await hourly(h);
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'active', 'nothing is paused at the network');
    expect.equal((await adOf(h, expect, live.ad.id)).delivery, 'active', 'nor here');
    expect.equal((await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: live.account.id }, 'reading the ad account')).status, 'needs-reconnect', 'the ad account shows it needs reconnecting');
    const items = await attentionAbout(h, expect, [live.account.name], ADMIN);
    expect.ok(items.some((i) => i.fix.tool === 'ad-accounts.connect'), `Needs attention lists it (${JSON.stringify(items.map((i) => [i.kind, i.title]))})`);
  },
  'marketing.ads.rules.ac6': async ({ h, expect }) => {
    const live = await costing(h, expect, 100, 2);
    const reason = 'The ad is being reviewed and cannot be paused right now.';
    const rule = await done(expect, rest(h, SAM), A.AdRuleCreate, { adAccountId: live.account.id, level: 'ad', ...COSTLY, name: 'Pause costly leads here' }, 'setting the rule on ads');
    await pauseRefused(h, live.adRef, reason, () => hourly(h));
    expect.equal(must(netAd(h, live.ref, live.ad.id), live.ad.name).status, 'active', 'the network did not pause it');
    const listed = (await done(expect, rest(h, SAM), A.AdRuleList, { adAccountId: live.account.id }, 'listing the rules')).rules.find((r) => r.id === rule.id);
    const raised = await eventsAbout(h, rule.id, 'marketing.ad-rule.failed');
    const failedItem = async () => (await attentionAbout(h, expect, ['Pause costly leads here'], ADMIN)).find((i) => i.kind === 'ad-rule-failed') ?? null;
    const failed = await poll(failedItem, "the rule's failed pause in Needs attention", 15_000).catch(failedItem);
    const seen = (await attention(h, expect, ADMIN)).map((i) => [i.kind, i.title]);
    expect.ok(failed !== null, `Needs attention lists the rule's failed pause (its last check: ${JSON.stringify(listed?.lastRun ?? null)}; events raised: ${raised.length}; Needs attention: ${JSON.stringify(seen)})`);
    expect.ok(`${failed?.title ?? ''} ${failed?.detail ?? ''}`.includes(reason), `with the network's reason (${failed?.detail ?? ''})`);
  },
} satisfies Bindings;
