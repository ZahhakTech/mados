// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { b64, png } from '../../tests/src/images.ts';
import { aiUsage, aiUsageUntil, charged, mark, newSince, promptsSince, script, sent, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { attention } from '../_support/platform.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { library } from '../media/helpers.ts';
import { A, adAccount, fakeAds, micros } from './ads-support.ts';
import { adOf, campaignOf, counting, schedule, setOf } from './ad-levels-support.ts';
import { ADMIN, OWNER, SAM, asLacking, call, done, lacking, mentions, refused, rest, withRole } from './helpers.ts';

const DRAFT = ['ad-accounts.connect', 'ad-campaigns.draft', 'ad-campaigns.get', 'ad-sets.get', 'ad-campaigns.list', 'ai.text.draft', 'wallet.topups.create', 'wallet.usage.list'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.draft.ac1': [...DRAFT, 'ai.media.generate', 'media.files.search'],
  'marketing.ads.draft.ac2': [...DRAFT],
  'marketing.ads.draft.ac3': [...DRAFT],
  'marketing.ads.draft.ac4': [...DRAFT, 'needs-attention.list'],
  'marketing.ads.draft.ac5': [...DRAFT],
  'marketing.ads.draft.ac6': [...DRAFT],
  'marketing.ads.draft.ac7': [...DRAFT, 'ai.media.generate'],
};

const MAX_HEADLINE = 40;
const MAX_TEXT = 500;
const LINK = 'https://acme.example/boiler-service';

function words(feed: { headline: string; text: string }, stories: { headline: string; text: string }) {
  return { text: JSON.stringify({ name: 'Boiler servicing offer', picture: 'A heating engineer servicing a boiler in a bright kitchen', creatives: { feed, stories } }) };
}

const SPRING = {
  feed: { headline: 'Get 20% off your boiler service before the end of March', text: 'Book your boiler service now and get 20% off until 31 March.' },
  stories: { headline: '20% off boiler servicing', text: 'Save 20% on boiler servicing until 31 March.' },
};

function brief(adAccountId: string, h: Harness, offer: string, extra: Record<string, unknown> = {}) {
  return { adAccountId, objective: 'traffic', budget: { kind: 'daily' as const, amountMicros: micros(20) }, ...schedule(h), offer, link: LINK, ...extra };
}

async function chargedSince(h: Harness, expect: Expect, before: Awaited<ReturnType<typeof aiUsage>>, atLeast: number) {
  if (atLeast > 0) await aiUsageUntil(h, expect, (events) => charged(newSince(events, before)).length >= atLeast, 'the AI calls to be charged');
  await settleUsage();
  return charged(newSince(await aiUsage(h, expect), before));
}

async function nothingDrafted(h: Harness, expect: Expect, adAccountId: string) {
  const listed = await done(expect, rest(h, SAM), A.AdCampaignList, { adAccountId }, "listing the ad account's Ad campaigns");
  expect.equal(listed.adCampaigns.length, 0, 'nothing is drafted');
}

export default {
  'marketing.ads.draft.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    const { account, ref } = await adAccount(h, expect);
    script(h, [words(SPRING.feed, SPRING.stories), { image: b64(png(8, 6)) }]);
    const { result: ad, reached } = await counting(h, ref, () => done(expect, rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March'), 'drafting an ad with AI'));
    expect.ok(ad.adCampaignId !== null && ad.adSetId !== null, 'the ad sits in an Ad campaign and an Ad set');
    const [campaign, set] = await Promise.all([campaignOf(h, expect, ad.adCampaignId ?? ''), setOf(h, expect, ad.adSetId ?? '')]);
    expect.equal([campaign.delivery, set.delivery, ad.delivery], ['draft', 'draft', 'draft'], 'a draft Ad campaign, Ad set and ad exist');
    expect.equal([campaign.objective, campaign.budget.amountMicros], ['traffic', micros(20)], 'for traffic at 20 a day');
    const read = await adOf(h, expect, ad.id);
    const placements = Object.keys(read.creatives).sort();
    expect.equal(placements, ['feed', 'stories'], "every one of the network's placements has words");
    for (const [placement, c] of Object.entries(read.creatives)) {
      expect.ok(c.headline.length > 0 && c.headline.length <= MAX_HEADLINE, `the ${placement} headline is within ${MAX_HEADLINE} characters ("${c.headline}")`);
      expect.ok(c.text.length > 0 && c.text.length <= MAX_TEXT, `the ${placement} text is within ${MAX_TEXT} characters`);
    }
    const urls = [...new Set(Object.values(read.creatives).map((c) => c.mediaUrl))];
    expect.ok(urls.length === 1 && typeof urls[0] === 'string', `the one picture is on each creative (${JSON.stringify(urls)})`);
    const files = await library(h, expect, { who: SAM });
    expect.ok(files.some((f) => f.publicUrl === urls[0]), 'the picture is in the media library');
    expect.equal(reached, [], 'nothing reached the network');
    expect.equal(fakeAds(h).campaigns(ref).length, 0, 'the network holds no campaign');
  },

  'marketing.ads.draft.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const offer = '20% off boiler servicing';
    const written = {
      feed: { headline: '20% off boiler servicing', text: 'Book your boiler service with us and get 20% off.' },
      stories: { headline: 'Boiler servicing, 20% off', text: 'Get 20% off your boiler service.' },
    };
    const m = mark(h);
    script(h, [words(written.feed, written.stories)]);
    const ad = await done(expect, rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, offer, { picture: false }), 'drafting an ad with AI');
    const prompt = promptsSince(h, m);
    expect.ok(prompt.includes(offer), 'the model is given the offer');
    mentions(expect, prompt, ['use only these facts', 'add no prices, dates, claims'], 'the model is told to add nothing beyond the offer');
    const read = await adOf(h, expect, ad.id);
    for (const [placement, c] of Object.entries(read.creatives)) {
      const given = written[placement as keyof typeof written];
      expect.equal([c.headline, c.text], [given.headline, given.text], `the ${placement} words are the model's own, with nothing added`);
      const beyond = `${c.headline} ${c.text}`.replace(/20%/g, '');
      expect.ok(!/\d|£|\$|€|until|only|guarantee|free/i.test(beyond), `they name no price, date or claim beyond the offer ("${c.headline}" / "${c.text}")`);
    }
  },

  'marketing.ads.draft.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [words(SPRING.feed, SPRING.stories)]);
    const ad = await done(expect, rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March', { picture: false }), 'drafting an ad without a picture');
    const read = await adOf(h, expect, ad.id);
    expect.ok(Object.values(read.creatives).every((c) => c.headline !== '' && c.text !== ''), 'the ad has words');
    expect.ok(Object.values(read.creatives).every((c) => c.mediaUrl === null), 'and no picture');
    expect.equal(sent(h, m).map((c) => c.kind), ['text'], 'only the words are asked of a model');
    const charges = await chargedSince(h, expect, before, 1);
    expect.ok(charges.length >= 1 && charges.every((u) => !/image|media/i.test(u.item)), `only the words are charged (${JSON.stringify(charges.map((u) => u.item))})`);
  },

  'marketing.ads.draft.ac4': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const m = mark(h);
    script(h, [words(SPRING.feed, SPRING.stories), { image: b64(png(8, 6)) }]);
    await withEmptyWallet(h, async () => {
      const outcome = await call(rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March'));
      refused(expect, outcome, 'quota_exceeded', 'drafting an ad with an empty Wallet');
      const items = [...(await attention(h, expect, ADMIN)), ...(await attention(h, expect, OWNER, null))];
      const empty = items.filter((i) => i.kind === 'wallet-empty');
      expect.ok(empty.length > 0 && empty.some((i) => /fund|top up/i.test(`${i.title} ${i.detail} ${i.fix.label}`)), `Needs attention says to fund the Wallet (${JSON.stringify(items.map((i) => [i.kind, i.title]))})`);
    });
    expect.equal(sent(h, m).length, 0, 'no model is called');
    await nothingDrafted(h, expect, account.id);
  },

  'marketing.ads.draft.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    const outcome = await call(rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, 'Free boiler check for new customers', { objective: 'leads' }));
    const message = refused(expect, outcome, 'invalid_input', 'drafting an ad for leads', 'objective');
    mentions(expect, message, ['lead form', 'ads.create'], 'it says a lead ad needs its form and is drafted by hand');
    expect.equal(sent(h, m).length, 0, 'no model is called');
    expect.equal((await chargedSince(h, expect, before, 0)).length, 0, 'nothing is charged');
    await nothingDrafted(h, expect, account.id);
  },

  'marketing.ads.draft.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const before = await aiUsage(h, expect);
    const m = mark(h);
    script(h, [words(SPRING.feed, SPRING.stories), { image: b64(png(8, 6)) }]);
    await asLacking(h, 'marketing', ['create'], async (sam) => refused(expect, await call(sam, A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March')), 'forbidden', 'drafting an ad without create in Marketing'));
    expect.equal(sent(h, m).length, 0, 'no model is called');
    expect.equal((await chargedSince(h, expect, before, 0)).length, 0, 'nothing is charged');
    await nothingDrafted(h, expect, account.id);
  },
  'marketing.ads.draft.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    const role = lacking('marketing', []);
    role.rights = { ...role.rights, media: (role.rights['media'] ?? []).filter((a) => a !== 'create') };
    await withRole(h, SAM, role, async () => {
      script(h, [words(SPRING.feed, SPRING.stories), { image: b64(png(8, 6)) }]);
      const outcome = await call(rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March'));
      if (h.fakes.ai.pending() > 0) h.fakes.ai.reset();
      const message = refused(expect, outcome, 'forbidden', 'drafting an ad with a picture without create in Media');
      expect.ok(/media|picture|image/i.test(message), `the permission error is for the picture (${message})`);
      await nothingDrafted(h, expect, account.id);
      script(h, [words(SPRING.feed, SPRING.stories)]);
      await done(expect, rest(h, SAM), A.AdCampaignDraft, brief(account.id, h, '20% off boiler servicing until 31 March', { picture: false }), 'drafting the same ad without a picture');
    });
  },
} satisfies Bindings;
