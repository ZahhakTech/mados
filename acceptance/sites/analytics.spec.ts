// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, LEE, LYON, MISSING, NEW_YORK, OFFICE, PARIS, S, USER, addressOf, asKim, assistant, call, data, done, forbiddenEach, mentions, publish, refused,
  rest, sameRefusal, siteWith, view, visitorFrom, without, type Live, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish', 'sites.visits.record'];

export const uses: BindingFile['uses'] = {
  'sites.analytics.audience.ac1': BASE,
  'sites.analytics.audience.ac2': BASE,
  'sites.analytics.audience.ac3': BASE,
  'sites.analytics.audience.ac4': [...BASE, 'sites.visitor.consent'],
  'sites.analytics.audience.ac5': BASE,
  'sites.analytics.audience.ac6': [...BASE, 'sites.analytics.settings.update'],
  'sites.analytics.audience.ac7': [...BASE, 'grants.create'],
  'sites.analytics.audience.ac8': BASE,
};

type Visit = { counted: boolean; visitorToken: string | null };
const SOURCES = [
  { referrer: 'https://www.google.com/', utm: '' },
  { referrer: 'https://ads.example/click', utm: '?utm_source=ads&utm_campaign=spring' },
  { referrer: '', utm: '?utm_source=newsletter&utm_medium=email' },
];
const PLACES = [PARIS, LYON, NEW_YORK];

async function liveSale(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]): Promise<Project & { live: Live }> {
  return publish(h, expect, await siteWith(h, expect, 'Spring sale', ['/', '/offer', '/thank-you']));
}

const week = (h: Parameters<typeof rest>[0]) => ({ from: new Date(h.clock.now() - 7 * 24 * 3600_000).toISOString(), to: new Date(h.clock.now() + 3600_000).toISOString() });

async function figures(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], p: Project, by: ('source' | 'device' | 'browser' | 'country' | 'region' | 'city' | 'page')[], d = rest(h, USER), format?: 'csv') {
  return done(expect, d, S.AnalyticsQuery, { projectId: p.id, ...week(h), by, ...(format ? { format } : {}) }, 'reading the audience figures');
}

export default {
  'sites.analytics.audience.ac1': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    for (let i = 0; i < 1000; i++) {
      const source = SOURCES[i % 3] ?? SOURCES[0];
      const place = PLACES[i % 3] ?? PARIS;
      const who = visitorFrom(h, { ...place, address: place.address.replace(/\d+$/, String((i % 250) + 1)) });
      const url = `${addressOf(sale, i % 2 ? '/offer' : '/')}${source?.utm ?? ''}`;
      data<Visit>(await view(who.driver, url, { ...(source?.referrer ? { referrer: source.referrer } : {}), secondsOnPage: 30 + (i % 60) }), `visit ${i + 1}`);
    }
    const bySource = await figures(h, expect, sale, ['source']);
    expect.equal(bySource.totals['visits'], 1000, 'all 1,000 visits count');
    for (const source of ['ads', 'search', 'email']) expect.ok(bySource.rows.some((r) => (r.key['source'] ?? '').toLowerCase().includes(source)), `they see visits from ${source}`);
    for (const by of ['device', 'browser', 'country', 'city'] as const) expect.ok((await figures(h, expect, sale, [by])).rows.length > 1, `they see the visits by ${by}`);
    const byPage = await figures(h, expect, sale, ['page']);
    expect.ok(byPage.rows.every((r) => typeof r.values['avgSecondsOnPage'] === 'number'), 'and the average time on each page');
  },
  'sites.analytics.audience.ac2': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, S.AnalyticsQuery, { projectId: sale.id, ...week(h) }), 'opening the audience figures'));
  },
  'sites.analytics.audience.ac3': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    const message = refused(expect, await call(rest(h, USER), S.AnalyticsQuery, { projectId: sale.id, from: new Date(h.clock.now()).toISOString(), to: new Date(h.clock.now() - 86_400_000).toISOString() }), 'invalid_input', 'a range that ends before it starts', 'to');
    mentions(expect, message, ['range'], 'with the reason');
  },
  'sites.analytics.audience.ac4': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    const paris = visitorFrom(h, PARIS);
    expect.done(await call(paris.driver, S.VisitorConsent, { url: addressOf(sale), choices: { necessary: true, preferences: false, analytics: false, marketing: false } }), 'the visitor declining tracking');
    for (const path of ['/', '/offer', '/thank-you']) {
      const page = await paris.fetch(addressOf(sale, path));
      expect.equal(page.headers.get('set-cookie'), null, `${path} sets no cookie`);
      const visit = data<Visit>(await view(paris.driver, addressOf(sale, path)), `viewing ${path}`);
      expect.equal(visit.visitorToken, null, 'no stored identifier is kept');
    }
    const byCity = await figures(h, expect, sale, ['country', 'city']);
    const paris_ = byCity.rows.find((r) => r.key['country'] === 'FR' && r.key['city'] === 'Paris');
    expect.equal(paris_?.values['views'], 3, 'the visit counts in the totals by country and city');
  },
  'sites.analytics.audience.ac5': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    for (const place of PLACES) data<Visit>(await view(visitorFrom(h, place).driver, addressOf(sale)), 'a visit');
    const rows = await figures(h, expect, sale, ['country', 'region', 'city']);
    const csv = await figures(h, expect, sale, ['country', 'region', 'city'], rest(h, USER), 'csv');
    const seen = JSON.stringify(rows) + (csv.csv ?? '');
    for (const place of PLACES) expect.ok(!seen.includes(place.address), `no full IP address (${place.address}) is shown or exported`);
    expect.ok(rows.rows.every((r) => Object.keys(r.key).every((k) => ['country', 'region', 'city'].includes(k))), 'only the country, region and city are offered');
    expect.ok((csv.csv ?? '').length > 0, 'the export exists');
  },
  'sites.analytics.audience.ac6': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    await done(expect, rest(h, ADMIN), S.AnalyticsSettingsUpdate, { ownNetworks: ['203.0.113.0/24'] }, "listing the office network as Acme's own team");
    const before = (await figures(h, expect, sale, [])).totals['views'] ?? 0;
    const office = visitorFrom(h, OFFICE);
    for (let i = 0; i < 20; i++) await view(office.driver, addressOf(sale));
    expect.equal((await figures(h, expect, sale, [])).totals['views'] ?? 0, before, "none of Kim's views from the office count");
  },
  'sites.analytics.audience.ac7': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    for (let i = 0; i < 30; i++) await view(visitorFrom(h, PLACES[i % 3] ?? PARIS).driver, addressOf(sale));
    const { driver } = await assistant(h, expect);
    const theirs = await figures(h, expect, sale, ['country'], driver);
    const screen = await figures(h, expect, sale, ['country']);
    expect.equal(theirs.rows, screen.rows, 'it gets the same figures the screen shows');
    expect.equal(theirs.totals, screen.totals, 'and the same totals');
  },
  'sites.analytics.audience.ac8': async ({ h, expect }) => {
    const sale = await liveSale(h, expect);
    const lee = rest(h, LEE, 'Birch');
    sameRefusal(expect, await call(lee, S.AnalyticsQuery, { projectId: sale.id, ...week(h) }), await call(lee, S.AnalyticsQuery, { projectId: MISSING, ...week(h) }), "Lee asking for 'Spring sale''s audience figures");
  },
} satisfies Bindings;
