// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, AD_TOOLS, activeAd, adAccount, fakeAds, leadAd, micros } from '../marketing/ads-support.ts';
import { done, forbidden, rest, withRole } from '../_support/steps.ts';
import { attentionAbout } from '../_support/marketing.ts';
import { addDays, instant } from '../_support/calendars.ts';
import { KIM, M, stepTag, withoutReporting } from './helpers.ts';
import { NEW_YORK, newLeads, nyDay } from './ad-results.ts';

const SPEND = [...AD_TOOLS, 'ads.publish', 'ads.sync', 'metrics.query'];

export const uses: BindingFile['uses'] = {
  'reporting.ads.report.ac1': [...SPEND, 'ad-leads.mapping.update', 'ad-leads.sync', 'contacts.list'],
  'reporting.ads.report.ac2': SPEND,
  'reporting.ads.report.ac3': SPEND,
  'reporting.ads.report.ac4': [...SPEND, 'needs-attention.list'],
  'reporting.ads.report.ac6': SPEND,
};

const HOUR = 60 * 60_000;

const yesterday = (h: Harness) => new Date(h.clock.now() - 86_400_000).toISOString().slice(0, 10);

async function liveAd(h: Harness, expect: Expect, currency?: string) {
  const { account, ref } = await adAccount(h, expect, currency === undefined ? {} : { currency });
  const ad = await activeAd(h, expect, account.id);
  const there = fakeAds(h).ads(ref).find((a) => a.name === ad.name);
  if (!there) throw new Error('the ad is not at the network');
  return { account, accountRef: ref, ad, adRef: there.ref };
}

async function spentYesterday(h: Harness, expect: Expect, who: string, subAccount: string, adId?: string): Promise<number> {
  const out = await done(
    expect,
    rest(h, who, subAccount),
    M.MetricQuery,
    { metric: M.METRICS.adSpend, period: { preset: 'yesterday' }, timeZone: 'UTC', ...(adId === undefined ? {} : { filter: { all: [{ field: 'adId', op: 'is', value: adId }] } }) },
    `${who} opening yesterday's ad spend`,
  );
  return out.total.value ?? 0;
}

const WEEK = 7 * 24 * HOUR;
const DAY = 24 * HOUR;

async function onToWednesday(h: Harness): Promise<string> {
  for (let d = 0; d <= 7; d++) {
    const date = addDays(nyDay(h), d);
    const noon = Date.parse(instant(date, '12:00', NEW_YORK));
    if (new Date(`${date}T12:00:00Z`).getUTCDay() === 3 && noon > h.clock.now() + HOUR) {
      await h.clock.advance(noon - h.clock.now());
      return date;
    }
  }
  throw new Error('no Wednesday ahead');
}

export default {
  'reporting.ads.report.ac1': async ({ h, expect }) => {
    const lead = await leadAd(h, expect);
    const added = await newLeads(h, expect, lead, 5, stepTag('lead'));
    expect.equal(added, 5, 'the 5 answers make 5 new Contacts');
    fakeAds(h).setDays(lead.ref, lead.adRef, [{ day: nyDay(h), spendMicros: micros(100), impressions: 1_000, clicks: 40, results: 5 }]);
    await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: lead.accountId }, 'syncing the ad account');
    await h.clock.advance(WEEK);
    const read = async (metric: string) =>
      (await done(expect, rest(h, 'Sam'), M.MetricQuery, { metric, period: { preset: 'last-week' }, timeZone: NEW_YORK, filter: { all: [{ field: 'adId', op: 'is', value: lead.ad.id }] } }, `opening last week's ${metric}`)).total.value ?? 0;
    expect.equal(
      [await read(M.METRICS.adSpend), await read(M.METRICS.adNewContacts), await read(M.METRICS.costPerNewContact)],
      [micros(100), 5, micros(20)],
      'the ad shows 100 spent, 5 new Contacts and 20 per new Contact',
    );
  },
  'reporting.ads.report.ac2': async ({ h, expect }) => {
    const toMidnight = 86_400_000 - (h.clock.now() % 86_400_000);
    if (toMidnight < 2 * HOUR) await h.clock.advance(toMidnight + 60_000);
    const { account, accountRef, ad, adRef } = await liveAd(h, expect);
    const day = { day: yesterday(h), impressions: 1_000, clicks: 40, results: 2 };
    fakeAds(h).setDays(accountRef, adRef, [{ ...day, spendMicros: micros(100) }]);
    await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, 'syncing the ad account');
    expect.equal(await spentYesterday(h, expect, 'Sam', 'Acme', ad.id), micros(100), 'the report shows 100 for yesterday');
    fakeAds(h).setDays(accountRef, adRef, [{ ...day, spendMicros: micros(110) }]);
    await h.clock.advance(HOUR + 60_000);
    expect.equal(await spentYesterday(h, expect, 'Sam', 'Acme', ad.id), micros(110), 'after the next sync the report shows 110 for yesterday');
  },
  'reporting.ads.report.ac3': async ({ h, expect }) => {
    const dollars = await liveAd(h, expect);
    const euros = await liveAd(h, expect, 'EUR');
    expect.equal([dollars.account.currency, euros.account.currency], ['USD', 'EUR'], 'one ad account spends in dollars and the other in euros');
    const day = { day: yesterday(h), impressions: 1_000, clicks: 40, results: 2 };
    fakeAds(h).setDays(dollars.accountRef, dollars.adRef, [{ ...day, spendMicros: micros(100) }]);
    fakeAds(h).setDays(euros.accountRef, euros.adRef, [{ ...day, spendMicros: micros(80) }]);
    for (const { account } of [dollars, euros]) await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, `syncing the ${account.currency} ad account`);
    const both = { any: [dollars, euros].map(({ account }) => ({ field: 'adAccountId', op: 'is' as const, value: account.id })) };
    const out = await done(expect, rest(h, 'Sam'), M.MetricQuery, { metric: M.METRICS.adSpend, period: { preset: 'yesterday' }, timeZone: 'UTC', filter: both }, "opening yesterday's total ad spend");
    const byCurrency = [...out.total.byCurrency].sort((a, b) => a.currency.localeCompare(b.currency));
    expect.equal(byCurrency, [{ amountMicros: micros(80), currency: 'EUR' }, { amountMicros: micros(100), currency: 'USD' }], 'one total per currency: 80 euros and 100 dollars');
    expect.equal([out.total.value, out.total.currency], [null, null], 'and no figure that adds them together');
  },
  'reporting.ads.report.ac4': async ({ h, expect }) => {
    const { account, accountRef, ad, adRef } = await liveAd(h, expect);
    const wednesday = await onToWednesday(h);
    const [monday, tuesday, , thursday, friday] = [-2, -1, 0, 1, 2].map((n) => addDays(wednesday, n));
    if (!monday || !tuesday || !thursday || !friday) throw new Error('no week');
    const days = [monday, tuesday, wednesday, thursday, friday].map((day) => ({ day, spendMicros: micros(100), impressions: 1_000, clicks: 40, results: 2 }));
    fakeAds(h).setDays(accountRef, adRef, days.slice(0, 3));
    await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, 'syncing Monday to Wednesday');
    fakeAds(h).revoke(accountRef);
    fakeAds(h).setDays(accountRef, adRef, days);
    await h.clock.advance(2 * DAY);
    const week = { from: instant(monday, '00:00', NEW_YORK), to: instant(addDays(monday, 7), '00:00', NEW_YORK) };
    const out = await done(
      expect,
      rest(h, 'Sam'),
      M.MetricQuery,
      { metric: M.METRICS.adSpend, period: week, timeZone: NEW_YORK, interval: 'day', filter: { all: [{ field: 'adId', op: 'is', value: ad.id }] } },
      "opening this week's ad report on Friday",
    );
    const on = (day: string) => out.series.find((s) => s.date === day)?.value ?? 0;
    expect.equal([monday, tuesday, wednesday, thursday, friday].map(on), [micros(100), micros(100), micros(100), 0, 0], 'it shows the figures up to Wednesday and none after');
    const gap = out.gaps.find((g) => g.from <= thursday && g.to >= friday && g.from >= wednesday);
    expect.ok(gap !== undefined, `it says Thursday and Friday are missing (gaps ${JSON.stringify(out.gaps)})`);
    const why = gap?.reason ?? '';
    expect.ok(why.includes(account.name) || /disconnect|reconnect|access/i.test(why), `and why: the ad account was disconnected (reason "${why}")`);
    const items = await attentionAbout(h, expect, [account.name]);
    expect.ok(items.some((i) => i.fix.tool === 'ad-accounts.connect'), `Needs attention lists the ad account (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
  },
  'reporting.ads.report.ac5': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.adSpend, period: { preset: 'last-week' } }), 'opening the ad report without view in Reporting');
    });
  },
  'reporting.ads.report.ac6': async ({ h, expect }) => {
    const before = await spentYesterday(h, expect, 'Birch Admin', 'Birch');
    const { account, accountRef, ad, adRef } = await liveAd(h, expect);
    fakeAds(h).setDays(accountRef, adRef, [{ day: yesterday(h), spendMicros: micros(250), impressions: 2_000, clicks: 80, results: 4 }]);
    await done(expect, rest(h, 'Sam'), A.AdSync, { adAccountId: account.id }, "syncing Acme's ad account");
    expect.ok((await spentYesterday(h, expect, 'Sam', 'Acme', ad.id)) === micros(250), "Acme's report counts the 250");
    expect.equal(await spentYesterday(h, expect, 'Birch Admin', 'Birch'), before, "Birch's report counts none of Acme's spend");
  },
} satisfies Bindings;
