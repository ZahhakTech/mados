// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, CLOSED_ADS, adAccount, fakeAds, micros } from '../marketing/ads-support.ts';
import { RUN_TOOLS, day, must, netAd, nyDate, running } from '../marketing/ad-levels-support.ts';
import { done, forbidden, mentions, refused, rest, shaped, withRole } from '../_support/steps.ts';
import { KIM, M, withoutReporting } from './helpers.ts';

const FIGURES = [...RUN_TOOLS, 'metrics.query'] as const;

export const uses: BindingFile['uses'] = {
  'reporting.ads.network-report.ac1': [...FIGURES],
  'reporting.ads.network-report.ac2': [...FIGURES, 'reports.run'],
  'reporting.ads.network-report.ac3': [...FIGURES],
  'reporting.ads.network-report.ac4': ['ad-accounts.connect'],
  'reporting.ads.network-report.ac6': [...FIGURES, 'reports.run'],
  'reporting.ads.network-report.ac7': [...FIGURES, 'reports.run'],
  'reporting.ads.network-report.ac8': [...FIGURES],
  'reporting.ads.network-report.ac9': [...FIGURES],
  'reporting.ads.network-report.ac10': [...FIGURES],
};

const NEW_YORK = 'America/New_York';
const FAKE = 'fake-ads';
const HEADLINE = ['ads.spend', 'ads.impressions', 'ads.clicks', 'ads.ctr', 'ads.cpc', 'ads.leads', 'ads.cost-per-lead', 'ads.conversions'] as const;

type Result = Awaited<ReturnType<typeof metric>>;

function metric(h: Harness, expect: Expect, key: string, where: Record<string, string>, period: { preset: 'last-week' | 'today' | 'last-30-days' } = { preset: 'last-week' }, extra: { breakdowns?: string[]; interval?: 'day' } = {}, who = 'Sam', subAccount = 'Acme') {
  const filter = { all: Object.entries(where).map(([field, value]) => ({ field, op: 'is' as const, value })) };
  return done(expect, rest(h, who, subAccount), M.MetricQuery, { metric: key, period, timeZone: NEW_YORK, filter, ...extra }, `${who} reading ${key}`);
}

async function spent(h: Harness, expect: Expect, on: string, f: Parameters<typeof day>[1], more: [string, Parameters<typeof day>[1]][] = []) {
  const { account, ref } = await adAccount(h, expect);
  const b = await running(h, expect, account.id);
  const ad = must(b.ads[0], 'the ad');
  fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [day(on, f), ...more.map(([d, figures]) => day(d, figures))]);
  await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, 'the read of the figures');
  return { account, ref, b, ad };
}

async function libraryReport(h: Harness, expect: Expect, library: string, who = 'Sam', subAccount = 'Acme') {
  const outcome = await rest(h, who, subAccount).call(M.ReportCreate.name, { name: library === 'meta-ads' ? 'Facebook and Instagram ads, last week' : 'Google Ads, last week', library, period: { preset: 'last-week' } });
  return shaped(expect, M.ReportCreate, outcome, `${who} making the ${library} report`);
}

const run = (h: Harness, expect: Expect, id: string, who = 'Sam', subAccount = 'Acme') => done(expect, rest(h, who, subAccount), M.ReportRun, { id, timeZone: NEW_YORK }, `${who} running the report`);
type Out = Awaited<ReturnType<typeof run>>;

function countsNothing(sections: Out['sections']): boolean {
  return sections.every((s) => {
    const r = s.result;
    if (r === null) return true;
    const none = (v: number | null) => v === null || v === 0;
    return none(r.total.value) && r.total.byCurrency.every((m) => m.amountMicros === 0) && r.rows.every((row) => none(row.value)) && r.series.every((p) => none(p.value));
  });
}

const ctrOf = (r: Result) => r.total.value;


export default {

  'reporting.ads.network-report.ac2': async ({ h, expect }) => {
    const { account } = await spent(h, expect, nyDate(h, -7), { spend: 40, impressions: 2_000, clicks: 50, leads: 2 });
    expect.equal((await metric(h, expect, 'ads.spend', { network: FAKE, adAccountId: account.id })).total.value, micros(40), "the fake network's ad has figures last week");
    for (const library of ['meta-ads', 'google-ads']) {
      const report = await libraryReport(h, expect, library);
      const out = await run(h, expect, report.id);
      expect.ok(out.sections.some((s) => s.result !== null), `the ${library} report has figures to show`);
      expect.ok(countsNothing(out.sections), `the ${library} report counts none of the fake network's ad (${JSON.stringify(out.sections.map((s) => [s.title, s.result?.total.value ?? null]))})`);
    }
  },

  'reporting.ads.network-report.ac3': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const b = await running(h, expect, account.id, { sets: 2, perSet: 1 });
    const [first, second] = b.sets;
    if (!first || !second) throw new Error('two Ad sets run');
    const today = nyDate(h);
    const figures = [
      { set: first, spend: 30, leads: 3 },
      { set: second, spend: 40, leads: 2 },
    ];
    for (const f of figures) {
      const ad = must(f.set.ads[0], 'the ad');
      fakeAds(h).setDays(ref, must(netAd(h, ref, ad.id), ad.name).ref, [day(today, { spend: f.spend, impressions: 1_000, clicks: 20, leads: f.leads })]);
    }
    await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, 'the read of the figures');
    const where = { adAccountId: account.id };
    const leads = await metric(h, expect, 'ads.leads', where, { preset: 'today' }, { breakdowns: ['adSetId'] });
    const byBreakdown = await rest(h, 'Sam').call(M.MetricQuery.name, { metric: 'ads.cost-per-lead', period: { preset: 'today' }, timeZone: NEW_YORK, filter: { all: [{ field: 'adAccountId', op: 'is', value: account.id }] }, breakdowns: ['adSetId'] });
    for (const f of figures) {
      const id = f.set.set.id;
      expect.equal(leads.rows.find((r) => r.key['adSetId'] === id)?.value ?? null, f.leads, `${f.set.set.name} shows its own ${f.leads} leads`);
      const perLead = byBreakdown.ok
        ? (shaped(expect, M.MetricQuery, byBreakdown, 'cost per lead by Ad set').rows.find((r) => r.key['adSetId'] === id)?.value ?? null)
        : (await metric(h, expect, 'ads.cost-per-lead', { ...where, adSetId: id }, { preset: 'today' })).total.value;
      expect.equal(perLead, micros(f.spend / f.leads), `${f.set.set.name} shows its own cost per lead`);
    }
  },

  'reporting.ads.network-report.ac4': async ({ h, expect }) => {
    await adAccount(h, expect, { network: CLOSED_ADS });
    const where = { network: CLOSED_ADS };
    const spend = (await metric(h, expect, 'ads.spend', where)).total;
    expect.ok(spend.value === 0 || (spend.value === null && spend.byCurrency.every((m) => m.amountMicros === 0)), `spend is zero (${JSON.stringify(spend)})`);
    for (const key of ['ads.impressions', 'ads.clicks', 'ads.leads', 'ads.conversions']) expect.equal((await metric(h, expect, key, where)).total.value, 0, `${key} is zero`);
    for (const key of ['ads.ctr', 'ads.cpc', 'ads.cost-per-lead', 'ads.cost-per-conversion']) expect.equal((await metric(h, expect, key, where)).total.value, null, `${key} is empty, none made up`);
  },

  'reporting.ads.network-report.ac5': async ({ h, expect }) => {
    const outcome = await rest(h, 'Sam').call(M.ReportCreate.name, { name: 'Ads, last week', library: 'tiktok-ads', period: { preset: 'last-week' } });
    const message = refused(expect, outcome, 'invalid_input', 'a report from a library entry that does not exist', 'library');
    mentions(expect, message, ['library'], 'the refusal names the library entry');
  },


  'reporting.ads.network-report.ac7': async ({ h, expect }) => {
    const birchFake = async () => (await metric(h, expect, 'ads.spend', { network: FAKE }, { preset: 'last-week' }, {}, 'Birch Admin', 'Birch')).total.value ?? 0;
    const before = await birchFake();
    const { account } = await spent(h, expect, nyDate(h, -7), { spend: 40, impressions: 2_000, clicks: 50, leads: 2 });
    expect.equal((await metric(h, expect, 'ads.spend', { network: FAKE, adAccountId: account.id })).total.value, micros(40), 'Acme has ad figures');
    expect.equal(await birchFake(), before, "Birch's ads Metrics count none of Acme's figures");
    const report = await libraryReport(h, expect, 'meta-ads', 'Birch Admin', 'Birch');
    const out = await run(h, expect, report.id, 'Birch Admin', 'Birch');
    expect.ok(countsNothing(out.sections), `Birch's network ads report counts none of Acme's figures (${JSON.stringify(out.sections.map((s) => [s.title, s.result?.total.value ?? null]))})`);
  },
  'reporting.ads.network-report.ac1': async ({ h, expect }) => {
    const { account } = await spent(h, expect, nyDate(h, -7), { spend: 40, impressions: 2_000, clicks: 50, leads: 2 });
    const where = { network: FAKE, adAccountId: account.id };
    const read = async (key: string) => (await metric(h, expect, key, where)).total.value;
    expect.equal(
      [await read('ads.spend'), await read('ads.impressions'), await read('ads.clicks'), await read('ads.cpc'), await read('ads.leads'), await read('ads.cost-per-lead')],
      [micros(40), 2_000, 50, 800_000, 2, micros(20)],
      'the Metrics show 40 spent, 2,000 impressions, 50 clicks, 0.80 a click, 2 leads and 20 a lead',
    );
    const ctr = ctrOf(await metric(h, expect, 'ads.ctr', where));
    expect.ok(ctr === 0.025 || ctr === 2.5, `and a click rate of 2.5% (${ctr})`);
    const report = await libraryReport(h, expect, 'meta-ads');
    const figures = report.sections.filter((s) => s.kind === 'figure' && s.widget !== null);
    const metrics = new Set(figures.map((s) => s.widget?.metric));
    for (const key of HEADLINE) expect.ok(metrics.has(key), `the report holds ${key} (${JSON.stringify([...metrics])})`);
    const tables = figures.filter((s) => s.widget?.type === 'table').flatMap((s) => s.widget?.breakdowns ?? []);
    for (const level of ['adCampaignId', 'adSetId', 'adId']) expect.ok(tables.includes(level), `a table by ${level} (${JSON.stringify(tables)})`);
    for (const s of figures) expect.ok(JSON.stringify(s.widget?.filter ?? null).includes('"meta-ads"'), `"${s.title ?? ''}" counts its own network only (${JSON.stringify(s.widget?.filter)})`);
    const byDay = figures.filter((s) => s.widget?.type === 'line').map((s) => s.widget?.metric);
    for (const key of ['ads.impressions', 'ads.clicks', 'ads.conversions']) expect.ok(byDay.includes(key), `${key} by day (the report's by-day sections: ${JSON.stringify(byDay)})`);
  },
  'reporting.ads.network-report.ac6': async ({ h, expect }) => {
    await spent(h, expect, nyDate(h, -7), { spend: 40, impressions: 2_000, clicks: 50, leads: 2 });
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      const made = await rest(h, KIM).call(M.ReportCreate.name, { name: 'Facebook and Instagram ads, last week', library: 'meta-ads', period: { preset: 'last-week' } });
      const id = made.ok ? String((made.data as { id?: unknown }).id ?? '') : '';
      expect.ok(id !== '', 'Kim, who may create reports, makes the network report to open it');
      forbidden(expect, await rest(h, KIM).call(M.ReportRun.name, { id, timeZone: NEW_YORK }), "opening the network's ads report without view in Reporting");
    });
  },
  'reporting.ads.network-report.ac8': async ({ h, expect }) => {
    const { account } = await spent(h, expect, nyDate(h, -7), { spend: 40, impressions: 2_000, clicks: 50, leads: 2, results: 4 });
    const where = { network: FAKE, adAccountId: account.id };
    const results = await metric(h, expect, 'ads.results', where);
    expect.equal(results.total.value, 4, `results show 4 (${JSON.stringify(results.total)})`);
    const perResult = await metric(h, expect, 'ads.cost-per-result', where);
    expect.equal(perResult.unit, 'money', 'cost per result is money');
    expect.equal(perResult.total.value, micros(10), `cost per result shows 10, 40 over 4 results (${JSON.stringify(perResult.total)})`);
  },
  'reporting.ads.network-report.ac9': async ({ h, expect }) => {
    const first = nyDate(h, -8);
    const second = nyDate(h, -7);
    const { account } = await spent(h, expect, first, { spend: 30, impressions: 1_000, clicks: 20 }, [[second, { spend: 10, impressions: 3_000, clicks: 20 }]]);
    const where = { network: FAKE, adAccountId: account.id };
    const cpm = await metric(h, expect, 'ads.cpm', where, { preset: 'last-30-days' }, { interval: 'day' });
    expect.equal(cpm.unit, 'money', 'CPM is money');
    expect.equal(cpm.total.value, micros(10), `CPM shows 10, the spend over the impressions times 1,000 (${JSON.stringify(cpm.total)})`);
    const on = (date: string) => cpm.series.find((p) => p.date === date)?.value ?? null;
    expect.equal(on(first), micros(30), `the first day shows 30, 30 over 1,000 impressions times 1,000 (${JSON.stringify(cpm.series.filter((p) => p.value !== null && p.value !== 0))})`);
    const later = on(second);
    expect.ok(later !== null && Math.abs(later - micros(10) / 3) < 1, `the second day shows 3.33, 10 over 3,000 impressions times 1,000 (${later})`);
  },
  'reporting.ads.network-report.ac10': async ({ h, expect }) => {
    const { account } = await spent(h, expect, nyDate(h, -7), { spend: 15, impressions: 3_000, clicks: 30 });
    const where = { network: FAKE, adAccountId: account.id };
    expect.equal((await metric(h, expect, 'ads.results', where)).total.value, 0, 'results show 0');
    const perResult = (await metric(h, expect, 'ads.cost-per-result', where)).total;
    expect.equal(perResult.value, null, `cost per result is empty, none made up (${JSON.stringify(perResult)})`);
    expect.equal((await metric(h, expect, 'ads.cpm', where)).total.value, micros(5), 'CPM shows 5, 15 over 3,000 impressions times 1,000');
  },
} satisfies Bindings;
