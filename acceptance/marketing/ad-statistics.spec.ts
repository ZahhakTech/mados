// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/reporting.ts';
import type { In, Out } from '../contracts/shared.ts';
import { RUN_TOOLS, campaignOf, netCampaign, nyDate } from './ad-levels-support.ts';
import { WAIT, adManager, shownNumber, spentOn } from './ad-manager-support.ts';
import { adAccount } from './ads-support.ts';
import { DAY, SAM, done, lacking, poll, rest, withRole } from './helpers.ts';

const FIGURES = [...RUN_TOOLS, 'metrics.query'] as const;

export const uses: BindingFile['uses'] = {
  'marketing.ads.statistics.ac1': ['ad-accounts.connect'],
  'marketing.ads.statistics.ac2': ['ad-accounts.connect'],
  'marketing.ads.statistics.ac3': [...FIGURES],
  'marketing.ads.statistics.ac4': [...FIGURES],
  'marketing.ads.statistics.ac5': [...FIGURES],
  'marketing.ads.statistics.ac6': ['ad-accounts.connect', 'metrics.query'],
  'marketing.ads.statistics.ac7': [...FIGURES, 'session.get'],
  'marketing.ads.statistics.ac8': ['ad-accounts.connect'],
  'marketing.ads.statistics.ac9': [...FIGURES, 'ad-campaigns.get', 'ad-campaigns.pause', 'session.get'],
};

const TILES = [
  ['spend', 'ads.spend'],
  ['impressions', 'ads.impressions'],
  ['clicks', 'ads.clicks'],
  ['results', 'ads.results'],
  ['cpc', 'ads.cpc'],
  ['cost-per-result', 'ads.cost-per-result'],
  ['cpm', 'ads.cpm'],
  ['ctr', 'ads.ctr'],
] as const;

const CHARTS = [
  ['impressions', 'ads.impressions'],
  ['clicks', 'ads.clicks'],
  ['conversions', 'ads.conversions'],
] as const;

type Result = Out<typeof R.MetricQuery>;
type Period = In<typeof R.MetricQuery>['period'];

async function zoneOf(h: Harness): Promise<string> {
  const read = await rest(h, SAM).call('settings.get', { key: 'general.time-zone' });
  const value = read.ok ? (read.data as { value?: unknown }).value : undefined;
  return typeof value === 'string' && value !== '' ? value : 'Europe/London';
}

function metricOf(h: Harness, expect: Expect, metric: string, period: Period, zone: string, adCampaignId?: string): Promise<Result> {
  return done(
    expect,
    rest(h, SAM),
    R.MetricQuery,
    { metric, period, timeZone: zone, interval: 'day', compare: 'previous-period', ...(adCampaignId === undefined ? {} : { filter: { all: [{ field: 'adCampaignId', op: 'is' as const, value: adCampaignId }] } }) },
    `reading ${metric}`,
  );
}

function asShown(value: number | null, unit: Result['unit']): number | null {
  if (value === null) return null;
  if (unit === 'money') return Math.round(value / 10_000) / 100;
  if (unit === 'ratio') return Math.round(value * 1000) / 10;
  return Math.round(value * 100) / 100;
}

const rounded = (n: number | null, unit: Result['unit']): number | null => (n === null || Number.isNaN(n) ? n : unit === 'money' ? Math.round(n * 100) / 100 : Math.round(n * 10) / 10);

async function metricsHold(h: Harness, expect: Expect, adCampaignId: string, micros: number, zone: string): Promise<void> {
  await poll(async () => ((await metricOf(h, expect, 'ads.spend', { preset: 'last-7-days' }, zone, adCampaignId)).total.value === micros ? true : null), 'the Metrics to hold the figures', WAIT).catch(() => undefined);
  expect.equal((await metricOf(h, expect, 'ads.spend', { preset: 'last-7-days' }, zone, adCampaignId)).total.value, micros, "the Metrics hold the step's figures");
}

async function tilesMatch(h: Harness, expect: Expect, page: BrowserPage, summaryId: string, zone: string, adCampaignId?: string): Promise<void> {
  const summary = page.getByTestId(summaryId);
  await summary.waitFor({ state: 'visible', timeout: WAIT });
  for (const [id, metric] of TILES) {
    const tile = summary.getByTestId(`ads-statistics-${id}`);
    const value = tile.getByTestId('kpi-value');
    await value.waitFor({ state: 'visible', timeout: WAIT });
    const result = await metricOf(h, expect, metric, { preset: 'last-7-days' }, zone, adCampaignId);
    const shown = (await value.textContent()) ?? '';
    expect.equal(rounded(shownNumber(shown), result.unit), asShown(result.total.value, result.unit), `the ${id} tile shows ${metric} for the period ("${shown}", the Metric answers ${JSON.stringify(result.total.value)})`);
    const text = (await tile.textContent()) ?? '';
    const before = /vs (.+?) the period before/.exec(text)?.[1] ?? null;
    expect.ok(before !== null, `the ${id} tile shows the period before's figure ("${text}")`);
    expect.equal(rounded(shownNumber(before ?? ''), result.unit), asShown(result.previous?.total.value ?? null, result.unit), `the ${id} tile's period before is ${metric}'s ("${before ?? ''}", the Metric answers ${JSON.stringify(result.previous?.total.value ?? null)})`);
  }
}

const dayFromNow = (n: number): string => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

async function periodKept(expect: Expect, page: BrowserPage, boxId: string, where: string): Promise<void> {
  const box = () => page.getByTestId(boxId);
  const shownPeriod = async () => ((await box().getByTestId('report-period').textContent()) ?? '').trim();
  await box().waitFor({ state: 'visible', timeout: WAIT });
  await box().getByTestId('report-period').click({ timeout: WAIT });
  await page.getByRole('option', { name: 'Last 7 days', exact: true }).click({ timeout: WAIT });
  await page.waitForURL((url) => url.searchParams.get('period') === 'last-7-days', { timeout: WAIT }).catch(() => undefined);
  expect.equal(new URL(page.url()).searchParams.get('period'), 'last-7-days', `${where}: the address keeps period=last-7-days (${page.url()})`);
  await page.reload();
  await box().waitFor({ state: 'visible', timeout: WAIT });
  expect.equal(await shownPeriod(), 'Last 7 days', `${where}: after a reload the picker shows 'Last 7 days'`);

  await box().getByTestId('report-period').click({ timeout: WAIT });
  await page.getByRole('option', { name: 'Custom range', exact: true }).click({ timeout: WAIT });
  const [from, to] = [dayFromNow(-12), dayFromNow(-5)];
  await box().getByTestId('filter-from').fill(from, { timeout: WAIT });
  await box().getByTestId('filter-to').fill(to, { timeout: WAIT });
  await page.waitForURL((url) => url.searchParams.get('from') === from && url.searchParams.get('to') === to, { timeout: WAIT }).catch(() => undefined);
  const url = new URL(page.url());
  expect.equal([url.searchParams.get('from'), url.searchParams.get('to')], [from, to], `${where}: the address keeps the two days as from and to (${page.url()})`);
  await page.reload();
  await box().waitFor({ state: 'visible', timeout: WAIT });
  expect.equal(
    [await shownPeriod(), await box().getByTestId('filter-from').inputValue(), await box().getByTestId('filter-to').inputValue()],
    ['Custom range', from, to],
    `${where}: after a reload the picker shows the custom range`,
  );
}

async function rowOffers(page: BrowserPage, row: ReturnType<BrowserPage['locator']>): Promise<string[]> {
  const offered: string[] = [];
  const menu = row.getByTestId('ads-campaign-menu');
  if ((await menu.count()) === 0 || (await menu.isDisabled())) return offered;
  await menu.click({ timeout: WAIT });
  await page.getByRole('menu').first().waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
  for (const [item, what] of [['ads-campaign-pause', 'pause'], ['ads-campaign-resume', 'resume'], ['ads-campaign-duplicate', 'duplicate'], ['ads-campaign-template', 'save as an ad template']] as const) {
    const control = page.getByTestId(item);
    if ((await control.count()) > 0 && (await control.first().isVisible())) offered.push(what);
  }
  await page.keyboard.press('Escape');
  return offered;
}

const readsNaN = async (page: BrowserPage) => /\bNaN\b/.test((await page.locator('body').textContent()) ?? '');

const bound = {
  'marketing.ads.statistics.ac1': async ({ h, expect }) => {
    await adAccount(h, expect);
    const { page } = await adManager(h, SAM);
    await page.getByTestId('ads-campaigns').waitFor({ state: 'visible', timeout: WAIT });
    await periodKept(expect, page, 'ads-campaigns-period', "the 'Campaigns' list");
    await page.getByTestId('ads-campaigns-period').getByTestId('report-period').click({ timeout: WAIT });
    await page.getByRole('option', { name: 'Last 30 days', exact: true }).click({ timeout: WAIT });
    await page.waitForURL((u) => !u.searchParams.has('period') && !u.searchParams.has('from') && !u.searchParams.has('to'), { timeout: WAIT }).catch(() => undefined);
    const url = new URL(page.url());
    expect.equal([url.searchParams.get('period'), url.searchParams.get('from'), url.searchParams.get('to')], [null, null, null], `'Last 30 days' leaves no period in the address (${page.url()})`);
  },

  'marketing.ads.statistics.ac2': async ({ h, expect }) => {
    await adAccount(h, expect);
    const { page } = await adManager(h, SAM, '?tab=statistics');
    await page.getByTestId('ads-statistics').waitFor({ state: 'visible', timeout: WAIT });
    await periodKept(expect, page, 'ads-statistics-period', "'Statistics'");
  },

  'marketing.ads.statistics.ac3': async ({ h, expect }) => {
    const zone = await zoneOf(h);
    const { campaign } = await spentOn(h, expect, [
      [nyDate(h, -2), { spend: 30, impressions: 1_500, clicks: 30, results: 3, conversions: 1 }],
      [nyDate(h, -3), { spend: 10, impressions: 500, clicks: 10, results: 1, conversions: 1 }],
      [nyDate(h, -9), { spend: 20, impressions: 1_000, clicks: 20, results: 2 }],
    ], 'Boiler service, spring');
    await metricsHold(h, expect, campaign.id, 40_000_000, zone);
    const { page } = await adManager(h, SAM, `?tab=statistics&campaign=${campaign.id}&period=last-7-days`);
    await page.getByTestId('ads-statistics-campaign').first().waitFor({ state: 'visible', timeout: WAIT });
    await tilesMatch(h, expect, page, 'ads-statistics-campaign-summary', zone, campaign.id);
    const shown: Record<string, string> = {};
    for (const [id] of TILES) shown[id] = ((await page.getByTestId('ads-statistics-campaign-summary').getByTestId(`ads-statistics-${id}`).getByTestId('kpi-value').textContent()) ?? '').trim();
    expect.equal(
      TILES.map(([id]) => shownNumber(shown[id] ?? '')),
      [40, 2000, 40, 4, 1, 10, 20, 2],
      `it shows spend 40, impressions 2,000, clicks 40, results 4, CPC 1, cost per result 10, CPM 20 and CTR 2% (${JSON.stringify(shown)})`,
    );
    await page.reload();
    await page.getByTestId('ads-statistics-campaign-period').waitFor({ state: 'visible', timeout: WAIT });
    expect.equal(
      [new URL(page.url()).searchParams.get('period'), ((await page.getByTestId('ads-statistics-campaign-period').getByTestId('report-period').textContent()) ?? '').trim()],
      ['last-7-days', 'Last 7 days'],
      'the reload keeps the period',
    );
  },

  'marketing.ads.statistics.ac4': async ({ h, expect }) => {
    const zone = await zoneOf(h);
    const { campaign } = await spentOn(h, expect, [
      [nyDate(h, -2), { spend: 25, impressions: 2_500, clicks: 50, results: 5, conversions: 2 }],
      [nyDate(h, -10), { spend: 15, impressions: 1_500, clicks: 15, results: 1 }],
    ]);
    await metricsHold(h, expect, campaign.id, 25_000_000, zone);
    const { page } = await adManager(h, SAM, '?tab=statistics&period=last-7-days');
    await page.getByTestId('ads-statistics').waitFor({ state: 'visible', timeout: WAIT });
    expect.equal(await page.getByTestId('ads-statistics-summary').locator('[data-slot="kpi"]').count(), 8, 'the summary shows eight tiles');
    await tilesMatch(h, expect, page, 'ads-statistics-summary', zone);
  },

  'marketing.ads.statistics.ac5': async ({ h, expect }) => {
    const zone = await zoneOf(h);
    const { campaign } = await spentOn(h, expect, [
      [nyDate(h, -2), { spend: 12, impressions: 1_200, clicks: 24, results: 2, conversions: 3 }],
      [nyDate(h, -4), { spend: 8, impressions: 800, clicks: 16, results: 1, conversions: 1 }],
    ]);
    await metricsHold(h, expect, campaign.id, 20_000_000, zone);
    const { page } = await adManager(h, SAM, '?tab=statistics&period=last-7-days');
    await page.getByTestId('ads-statistics').waitFor({ state: 'visible', timeout: WAIT });
    for (const [id, metric] of CHARTS) {
      const card = page.getByTestId(`ads-chart-${id}`);
      const total = card.getByTestId(`ads-chart-${id}-total`);
      const drawn = await total.waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
      expect.ok(drawn, `the ${id} chart shows a total (${(await card.textContent().catch(() => null)) ?? ''})`);
      const result = await metricOf(h, expect, metric, { preset: 'last-7-days' }, zone);
      const shown = (await total.textContent()) ?? '';
      expect.equal(rounded(shownNumber(shown), result.unit), asShown(result.total.value, result.unit), `the ${id} chart's total is ${metric} for the period ("${shown}", the Metric answers ${JSON.stringify(result.total.value)})`);
      const chart = card.getByTestId('series-chart');
      expect.equal(await chart.getAttribute('data-points'), String(result.series.length), `the ${id} chart draws one point for each of the period's ${result.series.length} days`);
      expect.equal(result.series.length, 7, 'the period is 7 days');
    }
  },

  'marketing.ads.statistics.ac6': async ({ h, expect }) => {
    await adAccount(h, expect);
    const { page } = await adManager(h, SAM, '?tab=statistics&from=2025-02-03&to=2025-02-09');
    await page.getByTestId('ads-statistics-summary').waitFor({ state: 'visible', timeout: WAIT });
    const shown: Record<string, string> = {};
    for (const [id] of TILES) {
      const value = page.getByTestId('ads-statistics-summary').getByTestId(`ads-statistics-${id}`).getByTestId('kpi-value');
      await value.waitFor({ state: 'visible', timeout: WAIT });
      shown[id] = ((await value.textContent()) ?? '').trim();
    }
    const counts = ['spend', 'impressions', 'clicks', 'results'];
    expect.equal(counts.map((id) => shownNumber(shown[id] ?? '')), [0, 0, 0, 0], `spend, impressions, clicks and results show 0, not empty (${JSON.stringify(shown)})`);
    const costs = ['cpc', 'cost-per-result', 'cpm', 'ctr'];
    expect.equal(costs.map((id) => shownNumber(shown[id] ?? '')), [null, null, null, null], `CPC, cost per result, CPM and CTR show as empty (${JSON.stringify(shown)})`);
    for (const [id] of CHARTS) {
      const empty = await page.getByTestId(`ads-chart-${id}`).getByTestId('chart-empty').waitFor({ state: 'visible', timeout: WAIT }).then(() => true, () => false);
      expect.ok(empty, `the ${id} chart says there is nothing in the period`);
    }
    expect.ok(!(await readsNaN(page)), 'nothing on the page reads NaN');
  },

  'marketing.ads.statistics.ac7': async ({ h, expect }) => {
    const zone = await zoneOf(h);
    const { campaign } = await spentOn(h, expect, [[nyDate(h, -2), { spend: 18, impressions: 900, clicks: 9, results: 1 }]], 'Gutter cleaning, autumn');
    await metricsHold(h, expect, campaign.id, 18_000_000, zone);
    await withRole(h, SAM, lacking('marketing', ['create', 'edit', 'delete', 'export', 'send', 'publish', 'manage-settings']), async () => {
      const { page } = await adManager(h, SAM, `?tab=statistics&campaign=${campaign.id}&period=last-7-days`);
      const spend = page.getByTestId('ads-statistics-campaign-summary').getByTestId('ads-statistics-spend').getByTestId('kpi-value');
      await spend.waitFor({ state: 'visible', timeout: WAIT });
      expect.equal(shownNumber((await spend.textContent()) ?? ''), 18, "they see the Ad campaign's spend, 18, in its statistics");

      const { page: list } = await adManager(h, SAM, '?period=last-7-days');
      const row = list.locator(`[data-testid="ads-campaign-row"][data-id="${campaign.id}"]`);
      await row.waitFor({ state: 'visible', timeout: WAIT });
      expect.ok(((await row.textContent()) ?? '').includes('Gutter cleaning, autumn'), 'they see the Ad campaign in the list');
      expect.equal(await rowOffers(list, row), [], 'a Role with only view in Marketing is offered no pause, resume, duplicate or save as an ad template for the Ad campaign');
    });
  },

  'marketing.ads.statistics.ac9': async ({ h, expect }) => {
    const { campaign, ref } = await spentOn(h, expect, [[nyDate(h, -2), { spend: 14, impressions: 700, clicks: 7, results: 1 }]], 'Window cleaning, winter');
    expect.equal(campaign.delivery, 'active', 'the Ad campaign runs at its network');
    await withRole(h, SAM, lacking('marketing', ['create', 'edit', 'delete', 'export', 'send', 'manage-settings']), async () => {
      const { page: list } = await adManager(h, SAM, '?period=last-7-days');
      const row = list.locator(`[data-testid="ads-campaign-row"][data-id="${campaign.id}"]`);
      await row.waitFor({ state: 'visible', timeout: WAIT });
      expect.equal(await rowOffers(list, row), ['pause'], 'a Role with publish but not create in Marketing is offered pause alone, no duplicate or save as an ad template');
      await row.getByTestId('ads-campaign-menu').click({ timeout: WAIT });
      await list.getByTestId('ads-campaign-pause').click({ timeout: WAIT });
      const paused = await poll(async () => ((await campaignOf(h, expect, campaign.id)).delivery === 'paused' ? true : null), 'the Ad campaign to be paused', WAIT).then(() => true, () => false);
      expect.ok(paused, `pausing from the row pauses the Ad campaign (${(await campaignOf(h, expect, campaign.id)).delivery})`);
      expect.equal(netCampaign(h, ref, campaign.id)?.status ?? null, 'paused', 'at its network too');
    });
  },

  'marketing.ads.statistics.ac8': async ({ h, expect }) => {
    await adAccount(h, expect);
    const [from, to] = [dayFromNow(-3), dayFromNow(-10)];
    const { page } = await adManager(h, SAM, `?tab=statistics&from=${from}&to=${to}`);
    const notice = page.locator('[data-testid="ads-statistics-error"], [data-testid="ads-statistics-summary-error"]').first();
    const said = await notice.waitFor({ state: 'visible', timeout: WAIT }).then(async () => (await notice.textContent()) ?? '', () => '');
    expect.ok(/period|before|valid/i.test(said), `it says the period is not valid, in plain words ("${said}")`);
    expect.equal(await page.locator('[data-testid="kpi-value"]').count(), 0, 'and shows no figure');
    expect.ok(!(await readsNaN(page)), 'nothing on the page reads NaN');
  },
} satisfies Bindings;

export default bound;
