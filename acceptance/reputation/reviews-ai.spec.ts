// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { aiUsage, aiUsageUntil, charged, newSince, script, settleUsage } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { attention } from '../_support/platform.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ADMIN, BIRCH_ADMIN, DAY, M, MINUTE, SAM, after, asLacking, call, connectSite, done, fakeSite, fifteenMinutes, forbidden, pass, poll, refused, rest } from './helpers.ts';
import { RepSettingsUpdate, aiPlain, aiSettings, aiSettingsNow, chargesIn, reviewIn, reviewList, reviewNow, siteReplies } from './support-a.ts';

const SITE = ['review-sources.connect', 'reviews.list', 'reviews.get'];
const MONEY = ['wallet.topups.create', 'wallet.usage.list'];

export const uses: BindingFile['uses'] = {
  'reputation.reviews-ai.ac1': [...SITE, ...MONEY, 'reviews.reply.suggest'],
  'reputation.reviews-ai.ac2': [...SITE, ...MONEY, 'reviews.reply.suggest'],
  'reputation.reviews-ai.ac3': [...SITE, ...MONEY],
  'reputation.reviews-ai.ac4': [...SITE, ...MONEY],
  'reputation.reviews-ai.ac5': [...SITE, ...MONEY],
  'reputation.reviews-ai.ac6': [...SITE, 'needs-attention.list'],
  'reputation.reviews-ai.ac7': [],
  'reputation.reviews-ai.ac8': [],
  'reputation.reviews-ai.ac9': [],
  'reputation.reviews-ai.ac10': [...SITE, ...MONEY],
};

const REPLY = 'Thank you so much for the kind words, Nora. We are glad the visit went well and hope to see you again soon.';
const DRAFT = 'We are sorry the wait was so long, Owen. Thank you for telling us; we are adding staff at busy times.';

export default {
  'reputation.reviews-ai.ac2': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'suggest', aiWait: { value: 5, unit: 'minutes' } });
      const connected = await connectSite(h, expect, { name: 'Acme hardware store' });
      script(h, [{ text: DRAFT }]);
      const body = 'Waited forty minutes at the counter.';
      fakeSite(h).leave(connected.ref, { rating: 2, body, author: 'Owen' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, body);
      await pass(h, 10 * MINUTE);
      const waiting = await reviewNow(h, expect, review.id);
      expect.ok((waiting.replyDraft ?? '').length > 0, `a suggested answer waits on the review (${waiting.replyDraft ?? 'none'})`);
      expect.equal(waiting.reply, null, 'nothing is posted');
      await pass(h, DAY);
      expect.equal(siteReplies(h, connected.ref).length, 0, 'nothing reaches the site while no one posts it');
      await done(expect, rest(h, SAM), M.ReviewReply, { id: review.id, body: waiting.replyDraft ?? DRAFT }, 'Sam posting the suggestion');
      expect.equal(siteReplies(h, connected.ref).map((r) => r.reply?.body), [waiting.replyDraft], 'once a User posts it, it reaches the site');
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac3': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 1, unit: 'minutes' } });
      const old = Array.from({ length: 25 }, (_, i) => ({ rating: [5, 4, 3, 2, 1][i % 5] ?? 5, body: `Visit number ${i + 1} was fine.`, author: `Guest ${i + 1}`, leftAt: after(h, -(i + 2) * DAY) }));
      const connected = await connectSite(h, expect, { name: 'Acme bakery', reviews: old });
      expect.equal((await reviewList(h, expect, { sourceId: connected.source.id })).length, 25, 'the site brings in its 25 reviews');
      await pass(h, 20 * MINUTE);
      await fifteenMinutes(h);
      const reviews = await reviewList(h, expect, { sourceId: connected.source.id });
      expect.equal(reviews.filter((r) => r.replied || r.replyDraft !== null).length, 0, 'none of the 25 is answered or given a draft');
      expect.equal(siteReplies(h, connected.ref).length, 0, 'and the site shows no answer');
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac4': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 1, unit: 'minutes' }, spamCheck: true });
      const connected = await connectSite(h, expect, { name: 'Acme pet shop' });
      const body = 'Cheap watches at https://cheap-watches.example and www.cheap-watches.example, more at http://pills.example/offer';
      fakeSite(h).leave(connected.ref, { rating: 5, body, author: 'Deals' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, body);
      await pass(h, 30 * MINUTE);
      const now = await reviewNow(h, expect, review.id);
      expect.ok(now.spam && (now.spamReason ?? '') !== '', `it is marked as spam, with why (${now.spamReason ?? 'none'})`);
      expect.ok(!now.replied && now.replyDraft === null, 'and never answered');
      expect.equal(siteReplies(h, connected.ref).length, 0, 'the site shows no answer');
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 30, unit: 'minutes' } });
      const connected = await connectSite(h, expect, { name: 'Acme book shop' });
      script(h, [{ text: REPLY }]);
      const before = await aiUsage(h, expect);
      const body = 'Great little shop with helpful people.';
      fakeSite(h).leave(connected.ref, { rating: 4, body, author: 'Ivy' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, body);
      await pass(h, 10 * MINUTE);
      await aiSettings(h, expect, { aiMode: 'off' });
      await pass(h, 40 * MINUTE);
      const now = await reviewNow(h, expect, review.id);
      expect.ok(!now.replied && now.replyDraft === null, 'the waiting answer is never written or posted');
      expect.equal(siteReplies(h, connected.ref).length, 0, 'the site shows no answer');
      await settleUsage();
      expect.equal(charged(newSince(await aiUsage(h, expect), before)).length, 0, 'nothing is charged');
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac7': async ({ h, expect }) => {
    await aiPlain(h, expect);
    await aiSettings(h, expect, { aiWait: { value: 30, unit: 'minutes' } });
    const before = await aiSettingsNow(h, expect);
    refused(expect, await call(rest(h, ADMIN), RepSettingsUpdate, { aiWait: { value: -5, unit: 'minutes' } }), 'invalid_input', 'a wait of -5 minutes', 'aiWait');
    expect.equal(await aiSettingsNow(h, expect), before, 'the setting is unchanged');
    await aiPlain(h, expect);
  },

  'reputation.reviews-ai.ac8': async ({ h, expect }) => {
    await aiPlain(h, expect);
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => forbidden(expect, await call(d, RepSettingsUpdate, { aiMode: 'auto' }), 'switching Reviews AI to answer on its own'));
    expect.equal((await aiSettingsNow(h, expect)).aiMode, 'off', 'it stays off');
  },

  'reputation.reviews-ai.ac9': async ({ h, expect }) => {
    const fresh = await aiSettingsNow(h, expect, 'Cedar Admin', 'Cedar');
    expect.equal(fresh.aiMode, 'off', 'AI is off in a fresh Sub-account');
  },

  'reputation.reviews-ai.ac10': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    await aiPlain(h, expect, 'Birch');
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 1, unit: 'minutes' } });
      script(h, [{ text: REPLY }]);
      const connected = await connectSite(h, expect, { name: 'Birch coffee house', who: BIRCH_ADMIN, subAccount: 'Birch' });
      const acme = await connectSite(h, expect, { name: 'Acme tea shop' });
      const body = 'Good coffee, slow service.';
      fakeSite(h).leave(connected.ref, { rating: 3, body, author: 'Theo' });
      fakeSite(h).leave(acme.ref, { rating: 5, body: 'Lovely tea and cakes.', author: 'Nora' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, body, BIRCH_ADMIN, 'Birch');
      await pass(h, 30 * MINUTE);
      expect.equal(siteReplies(h, acme.ref).length, 1, "Acme's AI answers a review on Acme's own site");
      const now = await reviewNow(h, expect, review.id, BIRCH_ADMIN, 'Birch');
      expect.ok(!now.replied && now.replyDraft === null, "Birch's review is not answered");
      expect.equal(siteReplies(h, connected.ref).length, 0, "and Birch's site shows no answer");
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac1': async ({ h, expect }) => {
    await funded(h, expect);
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 30, unit: 'minutes' } });
      const connected = await connectSite(h, expect, { name: 'Acme garden centre' });
      script(h, [{ text: REPLY }]);
      const before = await aiUsage(h, expect);
      const body = 'Friendly staff and a lovely selection of plants.';
      fakeSite(h).leave(connected.ref, { rating: 5, body, author: 'Nora' });
      await fifteenMinutes(h);
      const review = await reviewIn(h, expect, connected.source.id, body);
      await pass(h, 25 * MINUTE);
      expect.equal(siteReplies(h, connected.ref).length, 0, 'nothing is posted before the 30 minutes are up');
      await pass(h, 10 * MINUTE);
      const posted = siteReplies(h, connected.ref);
      expect.equal(posted.length, 1, '30 minutes later one answer is posted to the site');
      expect.equal(posted[0]?.reply?.body, REPLY, "with the AI's words");
      await pass(h, 40 * MINUTE);
      expect.equal(siteReplies(h, connected.ref).map((r) => r.reply?.body), [REPLY], 'and only that one');
      const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, 'the AI charge'), before);
      await settleUsage();
      expect.equal(chargesIn(newSince(await aiUsage(h, expect), before)), 1, `the Wallet is charged once (${JSON.stringify(charged(events).map((u) => [u.item, u.opId]))})`);
      const answered = await reviewNow(h, expect, review.id);
      expect.ok(answered.replied && answered.reply?.body === REPLY, 'the review shows the answer');
      expect.ok(/\bai\b|reviews[ .]ai|reviews-ai/i.test(answered.reply?.by ?? ''), `the review shows it as answered by AI (reply.by: ${answered.reply?.by ?? 'none'})`);
    } finally {
      await aiPlain(h, expect);
    }
  },

  'reputation.reviews-ai.ac6': async ({ h, expect }) => {
    await aiPlain(h, expect);
    try {
      await aiSettings(h, expect, { aiMode: 'auto', aiWait: { value: 1, unit: 'minutes' } });
      const connected = await connectSite(h, expect, { name: 'Acme flower stall' });
      await withEmptyWallet(h, async () => {
        const body = 'Nice flowers, a bit pricey.';
        fakeSite(h).leave(connected.ref, { rating: 3, body, author: 'Rosa' });
        await fifteenMinutes(h);
        const review = await reviewIn(h, expect, connected.source.id, body);
        await pass(h, 10 * MINUTE);
        expect.equal(siteReplies(h, connected.ref).length, 0, 'nothing is posted');
        const now = await reviewNow(h, expect, review.id);
        expect.ok(!now.replied, 'the review stays unanswered');
        let all = await attention(h, expect, ADMIN);
        await poll(async () => {
          all = await attention(h, expect, ADMIN);
          return all.some((i) => i.kind === 'wallet-empty') ? true : null;
        }, 'a wallet-empty item in Needs attention', 20_000).catch(() => undefined);
        const items = all.filter((i) => i.kind === 'wallet-empty');
        expect.ok(items.some((i) => /fund|top up|add/i.test(`${i.fix.label} ${i.detail}`)), `Needs attention says to fund the Wallet (Acme's Admin sees: ${JSON.stringify(all.map((i) => [i.kind, i.title, i.fix.label]))})`);
      });
    } finally {
      await aiPlain(h, expect);
    }
  },
} satisfies Bindings;
