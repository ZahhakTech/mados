// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { In } from '../contracts/shared.ts';
import { BIRCH_ADMIN, done, forbidden, mentions, poll, refused, rest, withRole } from '../_support/steps.ts';
import { ASSIGNED_SITES, NEW_YORK, PARIS, S, addressOf, contactOf, firstPage, form, funnelWith, placeForm, publish, publishForm, siteWith, submit, view, visitorFrom } from '../_support/sites.ts';
import { KIM, M, USER, stepTag, withoutReporting } from './helpers.ts';

const SITE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.pages.update', 'sites.projects.publish', 'sites.visits.record'];

export const uses: BindingFile['uses'] = {
  'reporting.site-analytics.ac1': [...SITE, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.get'],
  'reporting.site-analytics.ac2': SITE,
  'reporting.site-analytics.ac3': SITE,
  'reporting.site-analytics.ac4': [...SITE, 'sites.visitor.consent'],
  'reporting.site-analytics.ac6': SITE,
  'reporting.site-analytics.ac7': SITE,
  'reporting.site-analytics.ac8': SITE,
};

const DAY = 86_400_000;
const HOUR = 3_600_000;

type Query = In<typeof M.MetricQuery>;
const CRAWLER = { ...NEW_YORK, address: '66.249.66.1', userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' };

async function around<T>(h: Harness, fn: () => Promise<T>): Promise<{ period: { from: string; to: string }; value: T }> {
  const from = h.clock.now() - 1_000;
  const value = await fn();
  return { period: { from: new Date(from).toISOString(), to: new Date(h.clock.now() + 60_000).toISOString() }, value };
}

async function liveSite(h: Harness, expect: Expect, paths: readonly string[] = ['/']) {
  return publish(h, expect, await siteWith(h, expect, `Analytics ${stepTag()}`, paths));
}

function pageAt(site: Awaited<ReturnType<typeof liveSite>>, path: string): string {
  const found = site.pages.find((p) => p.path === path);
  if (!found) throw new Error(`the site has no page ${path}`);
  return found.id;
}

async function figure(h: Harness, expect: Expect, metric: string, pageId: string, period: { from: string; to: string }, until: (n: number) => boolean, who = USER): Promise<number> {
  const read = async () => (await done(expect, rest(h, who), M.MetricQuery, { metric, period, filter: { all: [{ field: 'pageId', op: 'is', value: pageId }] } }, `reading ${metric}`)).total.value ?? 0;
  let last = 0;
  return poll(async () => {
    last = await read();
    return until(last) ? last : null;
  }, `${metric} to settle`, 20_000).catch(() => last);
}

async function figureBy(h: Harness, expect: Expect, metric: string, filter: Query['filter'], period: Query['period'], until: (n: number) => boolean): Promise<number> {
  const read = async () => (await done(expect, rest(h, USER), M.MetricQuery, { metric, period, timeZone: 'UTC', ...(filter === undefined ? {} : { filter }) }, `reading ${metric}`)).total.value ?? 0;
  let last = 0;
  return poll(async () => {
    last = await read();
    return until(last) ? last : null;
  }, `${metric} to settle`, 30_000).catch(() => last);
}

async function oneDayAhead(h: Harness): Promise<void> {
  const left = DAY - (h.clock.now() % DAY);
  if (left < 2 * HOUR) await h.clock.advance(left + HOUR);
}

async function seen(expect: Expect, d: Driver, url: string, visitorToken?: string): Promise<{ counted: boolean; visitorToken: string | null }> {
  return expect.done<{ counted: boolean; visitorToken: string | null }>(await view(d, url, visitorToken === undefined ? {} : { visitorToken }), `a view of ${url}`);
}

export default {
  'reporting.site-analytics.ac1': async ({ h, expect }) => {
    const signUp = await publishForm(h, expect, await form(h, expect, 'Spring list', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }]));
    const built = await funnelWith(h, expect, `Spring funnel ${stepTag()}`, ['optin', 'thanks']);
    const funnel = await publish(h, expect, await placeForm(h, expect, built, signUp.id, firstPage(built).id));
    const step = addressOf(funnel, firstPage(funnel).path);
    await oneDayAhead(h);
    const tag = stepTag('optin');
    for (let i = 0; i < 100; i++) {
      const d = visitorFrom(h, { ...NEW_YORK, address: `72.229.${30 + Math.floor(i / 50)}.${10 + (i % 50)}` }).driver;
      const { visitorToken } = await seen(expect, d, step);
      if (i % 5 !== 0) continue;
      const out = expect.done<{ status: string; submissionId: string | null }>(
        await submit(d, signUp.id, { email: `${tag}-${i}@example.com` }, { pageUrl: step, ...(visitorToken === null ? {} : { deviceToken: visitorToken }) }),
        `visitor ${i + 1} opting in on the first step`,
      );
      expect.ok((await contactOf(h, expect, out.submissionId)) !== null, `visitor ${i + 1}'s submission names a new Contact`);
    }
    await h.clock.advance(DAY);
    const firstStep: Query['filter'] = { all: [{ field: 'funnelId', op: 'is', value: funnel.id }, { field: 'step', op: 'is', value: '1' }] };
    const yesterday: Query['period'] = { preset: 'yesterday' };
    const visitors = await figureBy(h, expect, M.METRICS.uniqueVisitors, firstStep, yesterday, (n) => n >= 100);
    const optIns = await figureBy(h, expect, M.METRICS.optIns, firstStep, yesterday, (n) => n >= 20);
    const rate = await figureBy(h, expect, M.METRICS.conversionRate, firstStep, yesterday, (n) => n > 0);
    expect.equal([visitors, optIns], [100, 20], 'the step shows 100 visitors and 20 opt-ins');
    expect.ok(Math.abs(rate - 0.2) < 1e-9, `and a 20% conversion rate (${rate})`);
  },
  'reporting.site-analytics.ac2': async ({ h, expect }) => {
    const site = await liveSite(h, expect);
    const pageId = firstPage(site).id;
    const d = visitorFrom(h, NEW_YORK).driver;
    const { period } = await around(h, async () => {
      const first = await seen(expect, d, addressOf(site));
      expect.ok(first.visitorToken !== null, 'the visitor, where no banner asks, is given a device token');
      await h.clock.advance(DAY);
      await seen(expect, d, addressOf(site), first.visitorToken ?? undefined);
    });
    expect.equal(await figure(h, expect, M.METRICS.pageViews, pageId, period, (n) => n >= 2), 2, 'two views, one each day');
    expect.equal(await figure(h, expect, M.METRICS.uniqueVisitors, pageId, period, (n) => n >= 1), 1, 'the visitor counts once among the unique visitors of the two days');
  },
  'reporting.site-analytics.ac3': async ({ h, expect }) => {
    const site = await liveSite(h, expect);
    const pageId = firstPage(site).id;
    const bot = visitorFrom(h, CRAWLER).driver;
    const { period } = await around(h, async () => {
      for (let i = 0; i < 50; i++) await seen(expect, bot, addressOf(site));
      await seen(expect, visitorFrom(h, NEW_YORK).driver, addressOf(site));
    });
    expect.equal(await figure(h, expect, M.METRICS.pageViews, pageId, period, (n) => n >= 1), 1, "the crawler's 50 views are left out; a person's one view counts");
  },
  'reporting.site-analytics.ac4': async ({ h, expect }) => {
    const site = await liveSite(h, expect, ['/', '/pricing', '/services']);
    const d = visitorFrom(h, PARIS).driver;
    await done(expect, d, S.VisitorConsent, { url: addressOf(site), choices: { necessary: true, preferences: false, analytics: false, marketing: false } }, 'the visitor from Paris declining tracking');
    const paths = ['/', '/pricing', '/services'];
    const { period, value: answers } = await around(h, async () => {
      const out: { counted: boolean; visitorToken: string | null }[] = [];
      for (const path of paths) out.push(await seen(expect, d, addressOf(site, path)));
      return out;
    });
    expect.equal(answers.map((a) => [a.counted, a.visitorToken]), paths.map(() => [true, null]), 'each view counts, and no device token (cookie) is given, so nothing ties them to a Contact');
    for (const path of paths) expect.equal(await figure(h, expect, M.METRICS.pageViews, pageAt(site, path), period, (n) => n >= 1), 1, `the view of ${path} counts in the totals`);
  },
  'reporting.site-analytics.ac5': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.pageViews, period: { preset: 'yesterday' } }), "opening the site's analytics without view in Reporting");
    });
  },
  'reporting.site-analytics.ac6': async ({ h, expect }) => {
    const funnel = await publish(h, expect, await funnelWith(h, expect, `Offer ${stepTag()}`, ['optin', 'thanks']));
    const outcome = await rest(h, USER).call(M.MetricQuery.name, { metric: M.METRICS.pageViews, period: { preset: 'last-7-days' }, filter: { all: [{ field: 'funnelId', op: 'is', value: funnel.id }, { field: 'version', op: 'is', value: 'z' }] } });
    const message = refused(expect, outcome, 'invalid_input', 'asking for a page version the funnel does not have', 'filter');
    mentions(expect, message, ['version'], 'the error says the version is not found');
  },
  'reporting.site-analytics.ac7': async ({ h, expect }) => {
    const site = await liveSite(h, expect);
    const outcome = await rest(h, BIRCH_ADMIN, 'Birch').call(M.MetricQuery.name, { metric: M.METRICS.pageViews, period: { preset: 'last-7-days' }, filter: { all: [{ field: 'pageId', op: 'is', value: firstPage(site).id }] } });
    const message = refused(expect, outcome, 'invalid_input', "the Admin of Birch asking for Acme's page analytics by id", 'filter');
    mentions(expect, message, ['not found'], 'the error says the page is not found');
  },

  'reporting.site-analytics.ac8': async ({ h, expect }) => {
    const site = await liveSite(h, expect);
    const pageId = firstPage(site).id;
    const { period } = await around(h, async () => {
      for (const address of ['72.229.61.21', '72.229.61.22']) await seen(expect, visitorFrom(h, { ...NEW_YORK, address }).driver, addressOf(site));
    });
    const sam = [await figure(h, expect, M.METRICS.pageViews, pageId, period, (n) => n >= 2), await figure(h, expect, M.METRICS.uniqueVisitors, pageId, period, (n) => n >= 2)];
    expect.equal(sam, [2, 2], 'Sam, who sees every Contact, reads 2 views by 2 visitors');
    await withRole(h, KIM, { ...ASSIGNED_SITES, rights: { ...ASSIGNED_SITES.rights, reporting: ['view'] } }, async () => {
      const read = async (metric: string) => (await done(expect, rest(h, KIM), M.MetricQuery, { metric, period, filter: { all: [{ field: 'pageId', op: 'is', value: pageId }] } }, `Kim reading ${metric}`)).total.value ?? 0;
      expect.equal([await read(M.METRICS.pageViews), await read(M.METRICS.uniqueVisitors)], [2, 2], 'Kim, who sees only her own Contacts, reads the same 2 views by 2 visitors');
    });
  },
} satisfies Bindings;
