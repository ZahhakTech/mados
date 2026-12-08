// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as RP from '../contracts/reporting.ts';
import { BIRCH_ADMIN, DAY, HOUR, M, PHOTOS, SAM, after, asLacking, assistantOf, call, done, draft, entries, fakeNetwork, fifteenMinutes, mentions, now, page, pass, poll, refused, rest, sentTo } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.social.analytics.ac1': ['social-accounts.connect', 'social.posts.create', 'social.posts.publish', 'social.insights.get'],
  'marketing.social.analytics.ac2': ['social-accounts.connect', 'social.insights.get'],
  'marketing.social.analytics.ac3': ['social.insights.competitors.list'],
  'marketing.social.analytics.ac4': ['social-accounts.connect', 'social.posts.create', 'social.posts.publish', 'social.insights.get'],
  'marketing.social.analytics.ac5': ['social-accounts.connect', 'social.insights.best-time'],
  'marketing.social.analytics.ac6': ['social-accounts.connect', 'social.insights.get'],
  'marketing.social.analytics.ac7': ['social-accounts.connect', 'social.posts.create', 'social.posts.publish'],
};

async function threePosts(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], network = 'fake-social', figures: (i: number) => Record<string, number> = (i) => ({ impressions: 100 * (i + 1), reach: 50 * (i + 1), engagement: 7 * (i + 1) })) {
  const { account, ref } = await page(h, expect, network);
  const from = after(h, -HOUR);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const p = await draft(h, expect, { accountIds: [account.id], text: `Figures post ${i + 1} ${now(h)}` });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, `publishing post ${i + 1}`);
    ids.push(p.id);
  }
  await pass(h, 60_000);
  const onNetwork = sentTo(h, ref, network);
  onNetwork.forEach((p, i) => fakeNetwork(h, network).setFigures(ref, p.id, figures(i)));
  await fifteenMinutes(h);
  return { account, ref, ids, period: { from, to: after(h, HOUR) } };
}

function localAt(zone: string, weekday: number, hour: number, weeksAgo: number, nowMs: number): string {
  const offset = (at: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
    return Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second'])) - at;
  };
  const today = new Date(nowMs + offset(nowMs));
  const back = (today.getUTCDay() - weekday + 7) % 7 + 7 * weeksAgo;
  const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back, hour);
  return new Date(wall - offset(wall)).toISOString();
}

export default {
  'marketing.social.analytics.ac1': async ({ h, expect }) => {
    const { account, ids, period } = await threePosts(h, expect);
    const figures = await done(expect, rest(h, SAM), M.InsightsGet, { accountId: account.id, ...period }, "opening the page's figures");
    const byPost = ids.map((id) => figures.posts.find((p) => p.postId === id)?.figures['impressions'] ?? null);
    expect.equal(byPost, [100, 200, 300], "each post's impressions match the fake network's");
    expect.equal(figures.totals['impressions'], 600, "and the page's weekly impressions are their total");
  },

  'marketing.social.analytics.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    await asLacking(h, 'marketing', ['view'], async (d) => refused(expect, await call(d, M.InsightsGet, { accountId: account.id, from: after(h, -7 * DAY), to: after(h, 0) }), 'forbidden', "opening the page's figures"));
  },

  'marketing.social.analytics.ac3': async ({ h, expect }) => {
    await page(h, expect, PHOTOS);
    const message = refused(expect, await call(rest(h, SAM), M.CompetitorsUpdate, { network: PHOTOS, handles: ['@rivalbakery'] }), 'invalid_input', 'adding a public account to compare with');
    mentions(expect, message, ['Fake Photos'], "naming the network's rule");
    const listed = await done(expect, rest(h, SAM), M.CompetitorsList, { network: PHOTOS }, 'listing competitors');
    expect.equal(listed.competitors.length, 0, 'nothing is saved');
  },

  'marketing.social.analytics.ac4': async ({ h, expect }) => {
    const { account, ids, period } = await threePosts(h, expect, PHOTOS, (i) => ({ reach: 40 + i, engagement: 3 + i }));
    const figures = await done(expect, rest(h, SAM), M.InsightsGet, { accountId: account.id, ...period }, "opening a post's figures");
    const first = figures.posts.find((p) => p.postId === ids[0]);
    expect.ok(first !== undefined && (first.figures['impressions'] ?? null) === null, `impressions show as not available, not as zero (${JSON.stringify(first?.figures)})`);
    expect.ok(!figures.available.includes('impressions'), 'the network gives none');
  },

  'marketing.social.analytics.ac5': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const zone = (await done(expect, rest(h, SAM), M.CampaignList, { from: after(h, -DAY), to: after(h, DAY) }, 'reading the time zone')).timeZone;
    for (let week = 1; week <= 8; week++) {
      fakeNetwork(h).postDirectly(ref, { text: `Tuesday evening ${week}`, publishedAt: localAt(zone, 2, 18, week, now(h)), figures: { impressions: 900, engagement: 90 } });
      fakeNetwork(h).postDirectly(ref, { text: `Friday morning ${week}`, publishedAt: localAt(zone, 5, 9, week, now(h)), figures: { impressions: 300, engagement: 10 } });
      fakeNetwork(h).postDirectly(ref, { text: `Sunday noon ${week}`, publishedAt: localAt(zone, 0, 12, week, now(h)), figures: { impressions: 200, engagement: 5 } });
    }
    await fifteenMinutes(h);
    const best = await done(expect, rest(h, SAM), M.BestTime, { accountId: account.id, days: 60 }, 'asking for the best time to post');
    expect.equal([best.best?.weekday, best.best?.hour], [2, 18], `Tuesday at 18:00 is suggested (${best.best?.label ?? 'none'})`);
  },

  'marketing.social.analytics.ac6': async ({ h, expect }) => {
    const { account, period } = await threePosts(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.InsightsGet, { accountId: account.id, ...period }), 'not_found', "Birch's Admin asking for them with Acme's page id");
  },

  'marketing.social.analytics.ac7': async ({ h, expect }) => {
    const { account, ids, period } = await threePosts(h, expect);
    const query = { metric: 'social.impressions', period, filter: { field: 'accountId', op: 'is', value: account.id } } as const;
    const web = await poll(async () => {
      const out = await done(expect, rest(h, SAM), RP.MetricQuery, query, "reading the page's impressions");
      return out.total.value === 600 ? out : null;
    }, "the page's impressions in Metrics", 30_000);
    const marks = await Promise.all(ids.map(async (id) => (await entries(h, id)).length));
    const mcp = await done(expect, assistantOf(h).driver, RP.MetricQuery, query, "the assistant reading last week's impressions");
    expect.equal(mcp.total.value, web.total.value, 'it gets the same figures as the web');
    expect.equal(await Promise.all(ids.map(async (id) => (await entries(h, id)).length)), marks, 'nothing changes');
  },
} satisfies Bindings;
