// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { In, Out } from '../contracts/shared.ts';
import { A, CREATIVES, fakeAds, micros } from './ads-support.ts';
import { ADMIN, DAY, M, P, SAM, done, now, rest } from './helpers.ts';

export type AdCampaignT = Out<typeof A.AdCampaignGet>;
export type AdSetT = Out<typeof A.AdSetGet>;
export type AdT = Out<typeof A.AdGet>;

export const BUILD_TOOLS = ['ad-accounts.connect', 'ad-campaigns.create', 'ad-sets.create', 'ads.create', 'ads.get'] as const;
export const RUN_TOOLS = [...BUILD_TOOLS, 'ads.publish', 'ads.sync'] as const;

export function schedule(h: Harness, days = 7): { startsAt: string; endsAt: string } {
  const start = now(h) + DAY;
  return { startsAt: new Date(start).toISOString(), endsAt: new Date(start + days * DAY).toISOString() };
}

export interface Built {
  campaign: AdCampaignT;
  sets: { set: AdSetT; ads: AdT[] }[];
  ads: AdT[];
}

export async function built(h: Harness, expect: Expect, adAccountId: string, options: { sets?: number; perSet?: number; budget?: number; name?: string; who?: string } = {}): Promise<Built> {
  const d = rest(h, options.who ?? SAM);
  const campaign = await done(
    expect,
    d,
    A.AdCampaignCreate,
    { adAccountId, name: options.name ?? 'Spring offer', objective: 'traffic', budget: { kind: 'daily', amountMicros: micros(options.budget ?? 20) } },
    'drafting an Ad campaign',
  );
  const sets: Built['sets'] = [];
  const ads: AdT[] = [];
  const setNames = ['New York, 25 to 54', 'Brooklyn, 18 to 34', 'Queens, all ages'];
  for (let s = 0; s < (options.sets ?? 1); s++) {
    const set = await done(expect, d, A.AdSetCreate, { adCampaignId: campaign.id, name: setNames[s] ?? `Ad set ${s + 1}`, ...schedule(h) }, `drafting Ad set ${s + 1}`);
    const mine: AdT[] = [];
    for (let i = 0; i < (options.perSet ?? 1); i++) {
      const ad = await done(expect, d, A.AdInSet, { adSetId: set.id, name: `Spring offer, photo ${ads.length + 1}`, creatives: CREATIVES }, `drafting ad ${ads.length + 1}`);
      mine.push(ad);
      ads.push(ad);
    }
    sets.push({ set: await setOf(h, expect, set.id), ads: mine });
  }
  return { campaign: await campaignOf(h, expect, campaign.id), sets, ads };
}

export async function running(h: Harness, expect: Expect, adAccountId: string, options: Parameters<typeof built>[3] = {}): Promise<Built> {
  const b = await built(h, expect, adAccountId, options);
  for (const ad of b.ads) await done(expect, rest(h, SAM), A.AdPublish, { id: ad.id }, `publishing ${ad.name}`);
  for (let i = 0; i < 3; i++) {
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId }, 'reading the ad account');
    const reads = await Promise.all(b.ads.map((ad) => adOf(h, expect, ad.id)));
    if (reads.every((ad) => ad.delivery === 'active')) {
      return { campaign: await campaignOf(h, expect, b.campaign.id), sets: await Promise.all(b.sets.map(async (s) => ({ set: await setOf(h, expect, s.set.id), ads: reads.filter((r) => r.adSetId === s.set.id) }))), ads: reads };
    }
  }
  throw new Error(`the ads never ran: ${JSON.stringify((await Promise.all(b.ads.map((ad) => adOf(h, expect, ad.id)))).map((a) => [a.name, a.delivery]))}`);
}

export function campaignOf(h: Harness, expect: Expect, id: string, period: { from?: string; to?: string } = {}, d: Driver = rest(h, SAM)): Promise<AdCampaignT> {
  return done(expect, d, A.AdCampaignGet, { id, ...period }, 'reading the Ad campaign');
}

export function setOf(h: Harness, expect: Expect, id: string, period: { from?: string; to?: string } = {}, d: Driver = rest(h, SAM)): Promise<AdSetT> {
  return done(expect, d, A.AdSetGet, { id, ...period }, 'reading the Ad set');
}

export function adOf(h: Harness, expect: Expect, id: string, d: Driver = rest(h, SAM)): Promise<AdT> {
  return done(expect, d, A.AdGet, { id }, 'reading the ad');
}

export async function adsOfAccount(h: Harness, expect: Expect, adAccountId: string, d: Driver = rest(h, SAM)) {
  return (await done(expect, d, A.AdList, { adAccountId, limit: 200 }, "listing the ad account's ads")).ads;
}

export async function levelsOfAccount(h: Harness, expect: Expect, adAccountId: string, d: Driver = rest(h, SAM)) {
  const campaigns = (await done(expect, d, A.AdCampaignList, { adAccountId, limit: 200 }, "listing the ad account's Ad campaigns")).adCampaigns;
  const sets = (await done(expect, d, A.AdSetList, { adAccountId, limit: 200 }, "listing the ad account's Ad sets")).adSets;
  return { campaigns, sets };
}

export const netCampaign = (h: Harness, ref: string, adCampaignId: string) => fakeAds(h).campaigns(ref).find((c) => c.key === adCampaignId);
export const netSet = (h: Harness, ref: string, adSetId: string) => fakeAds(h).adSets(ref).find((s) => s.key === adSetId);
export const netAd = (h: Harness, ref: string, adId: string) => fakeAds(h).ads(ref).find((a) => a.key === adId);

export const heldAt = (h: Harness, ref: string) => ({ campaigns: fakeAds(h).campaigns(ref).length, adSets: fakeAds(h).adSets(ref).length, ads: fakeAds(h).ads(ref).length });

export function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is not at the network`);
  return value;
}

type Network = ReturnType<typeof fakeAds>['network'];
const CALLS = ['ads', 'publish', 'update', 'setStatus'] as const;

export async function counting<T>(h: Harness, ref: string, fn: () => Promise<T>): Promise<{ result: T; reached: string[] }> {
  const net: Network = fakeAds(h).network;
  const reached: string[] = [];
  const real = { ads: net.ads, publish: net.publish, update: net.update, setStatus: net.setStatus };
  const wrap = <K extends (typeof CALLS)[number]>(name: K) => {
    const original = real[name] as (...args: unknown[]) => Promise<unknown>;
    (net as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      if (args[1] === ref) reached.push(name);
      return original.apply(net, args);
    };
  };
  for (const name of CALLS) wrap(name);
  try {
    return { result: await fn(), reached };
  } finally {
    Object.assign(net, real);
  }
}

export async function heldFirstRead<T>(h: Harness, ref: string, fn: (release: () => void) => Promise<T>): Promise<T> {
  const net: Network = fakeAds(h).network;
  const real = net.ads;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(release, 20_000);
  let held = false;
  net.ads = async (token, accountRef) => {
    if (accountRef === ref && !held) {
      held = true;
      await gate;
    }
    return real.call(net, token, accountRef);
  };
  try {
    return await fn(release);
  } finally {
    clearTimeout(timer);
    release();
    net.ads = real;
  }
}

export async function answerLost<T>(h: Harness, ref: string, fn: () => Promise<T>): Promise<{ result: T; lost: boolean }> {
  const net: Network = fakeAds(h).network;
  const real = net.publish;
  let lost = false;
  net.publish = async (token, accountRef, ad) => {
    const answer = await real.call(net, token, accountRef, ad);
    if (accountRef === ref && !lost) {
      lost = true;
      throw new Error('The connection to the network closed before it answered.');
    }
    return answer;
  };
  try {
    return { result: await fn(), lost };
  } finally {
    net.publish = real;
  }
}

export async function pauseRefused<T>(h: Harness, objectRef: string, reason: string, fn: () => Promise<T>): Promise<T> {
  const net: Network = fakeAds(h).network;
  const real = net.setStatus;
  net.setStatus = async (token, accountRef, ref, status, level) => {
    if (ref === objectRef) return { ok: false, reason };
    return real.call(net, token, accountRef, ref, status, level);
  };
  try {
    return await fn();
  } finally {
    net.setStatus = real;
  }
}

export async function onCalendar(h: Harness, expect: Expect, adId: string, startsAt: string, n: number): Promise<boolean> {
  const start = Date.parse(startsAt);
  const from = new Date(start + n * DAY + 3_600_000).toISOString();
  const to = new Date(start + n * DAY + 2 * 3_600_000).toISOString();
  const cal = await done(expect, rest(h, SAM), M.CampaignList, { from, to, types: ['ad'] }, `the calendar on day ${n + 1}`);
  return cal.campaigns.some((c) => c.id === adId);
}

export async function approvalWords(h: Harness, expect: Expect, outcome: Outcome, approvalId: string): Promise<string> {
  const read = await done(expect, rest(h, ADMIN), P.ApprovalGet, { id: approvalId }, 'reading the approval');
  return [outcome.ok ? '' : outcome.error.message, read.summary, read.reason, JSON.stringify(read.amount)].join(' ');
}

export function names(words: string, amount: number): boolean {
  return new RegExp(`(^|[^\\d.])${amount}([.,]00)?(\\D|$)`).test(words) || words.includes(String(micros(amount)));
}

export interface NotificationRead {
  id: string;
  recordId: string | null;
  title: string;
  body: string;
}

export async function notificationsOf(h: Harness, expect: Expect, who: string): Promise<NotificationRead[]> {
  const data = expect.done<{ notifications?: NotificationRead[] }>(await rest(h, who).call('notifications.list', { limit: 200 }), `reading ${who}'s Notifications`);
  return data.notifications ?? [];
}

export function nyDate(h: Harness, n = 0): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(now(h) + n * DAY));
}

export function day(dayOf: string, f: { spend: number; impressions?: number; clicks?: number; leads?: number; conversions?: number; results?: number }) {
  return { day: dayOf, spendMicros: micros(f.spend), impressions: f.impressions ?? 0, clicks: f.clicks ?? 0, results: f.results ?? 0, leads: f.leads ?? 0, conversions: f.conversions ?? 0 };
}

export type { In };
