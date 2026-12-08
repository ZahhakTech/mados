// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/ads.ts';
import * as C from '../contracts/contacts.ts';
import * as R from '../contracts/records.ts';
import type { In, Out } from '../contracts/shared.ts';
import { ADMIN, DAY, OWNER, SAM, done, now, rest } from './helpers.ts';

export { A };

export const ADS = 'fake-ads';
export const CLOSED_ADS = 'fake-closed-ads';

export type AdAccountT = Out<typeof A.AdAccountGet>;
export type AdT = Out<typeof A.AdGet>;

export const fakeAds = (h: Harness, network: string = ADS) => (network === CLOSED_ADS ? h.fakes.marketing.closedAds : h.fakes.marketing.ads);

export const micros = (n: number): number => n * 1_000_000;

export const AD_TOOLS = ['ad-accounts.connect', 'ads.create', 'ads.get'] as const;

export const CREATIVES = {
  feed: { headline: 'Spring offer', text: '20% off all week.' },
  stories: { headline: 'Spring offer', text: '20% off, this week only.' },
};

let made = 0;

export async function adAccount(
  h: Harness,
  expect: Expect,
  options: { network?: string; ownCredentials?: boolean; who?: string; subAccount?: string; currency?: string } = {},
): Promise<{ account: AdAccountT; ref: string }> {
  const network = options.network ?? ADS;
  const { code, refs } = fakeAds(h, network).code({ accounts: 1, ...(options.currency === undefined ? {} : { currency: options.currency }) });
  const out = await done(
    expect,
    rest(h, options.who ?? ADMIN, options.subAccount ?? 'Acme'),
    A.AdAccountConnect,
    { network, code, ...(options.ownCredentials === undefined ? {} : { ownCredentials: options.ownCredentials }) },
    `connecting an ad account on ${network}`,
  );
  const account = out.adAccount;
  if (!account || !refs[0]) throw new Error('the connect answered no ad account');
  return { account, ref: refs[0] };
}

export function adInput(h: Harness, adAccountId: string, extra: Partial<In<typeof A.AdCreate>> = {}): In<typeof A.AdCreate> {
  const start = now(h) + DAY;
  return {
    adAccountId,
    name: `Spring offer ${now(h).toString(36)}${++made}`,
    objective: 'traffic',
    budget: { kind: 'daily', amountMicros: micros(20) },
    startsAt: new Date(start).toISOString(),
    endsAt: new Date(start + 7 * DAY).toISOString(),
    creatives: CREATIVES,
    ...extra,
  };
}

export async function draftAd(h: Harness, expect: Expect, adAccountId: string, extra: Partial<In<typeof A.AdCreate>> = {}, who = SAM, subAccount = 'Acme'): Promise<AdT> {
  return done(expect, rest(h, who, subAccount), A.AdCreate, adInput(h, adAccountId, extra), 'drafting an ad');
}

export async function publishedAd(h: Harness, expect: Expect, adAccountId: string, extra: Partial<In<typeof A.AdCreate>> = {}): Promise<AdT> {
  const d = await draftAd(h, expect, adAccountId, extra);
  return done(expect, rest(h, SAM), A.AdPublish, { id: d.id }, 'publishing the ad');
}

export async function activeAd(h: Harness, expect: Expect, adAccountId: string, extra: Partial<In<typeof A.AdCreate>> = {}): Promise<AdT> {
  const ad = await publishedAd(h, expect, adAccountId, extra);
  for (let i = 0; i < 3; i++) {
    await done(expect, rest(h, SAM), A.AdSync, { adAccountId }, 'syncing the ad account');
    const read = await adOf(h, expect, ad.id);
    if (read.delivery === 'active') return read;
  }
  throw new Error(`the ad never went active: ${JSON.stringify(await adOf(h, expect, ad.id))}`);
}

export async function adOf(h: Harness, expect: Expect, id: string, who = SAM, d: Driver = rest(h, who)): Promise<AdT> {
  return done(expect, d, A.AdGet, { id }, 'reading the ad');
}

export function atNetwork(h: Harness, ref: string, name: string, network: string = ADS) {
  return fakeAds(h, network)
    .ads(ref)
    .filter((a) => a.name === name);
}

export interface People {
  ids: string[];
  emails: string[];
  tag: string;
}

let sets = 0;

export async function people(h: Harness, expect: Expect, n: number, ownerOf: (i: number) => string | undefined = () => undefined): Promise<People> {
  const stamp = `${now(h).toString(36)}${++sets}${Math.random().toString(36).slice(2, 6)}`;
  const tag = `ads-${stamp}`;
  const owner = rest(h, OWNER);
  const ids: string[] = [];
  const emails: string[] = [];
  for (let i = 0; i < n; i++) {
    const email = `ads.${stamp}.${i}@example.com`;
    const ownerId = ownerOf(i);
    ids.push((await done(expect, owner, C.ContactCreate, { firstName: i === 0 ? 'Ada' : `Person${i}`, email, tags: [tag], ...(ownerId === undefined ? {} : { ownerId }) }, `adding Contact ${i + 1} of ${n}`)).id);
    emails.push(email);
  }
  return { ids, emails, tag };
}

export async function tagList(h: Harness, expect: Expect, tag: string, who = SAM): Promise<string> {
  return (await done(expect, rest(h, who), R.SmartListSave, { name: `Audience ${tag} ${who}`, filter: { field: 'tags', op: 'is', value: tag } }, `${who} saving a smart list`)).id;
}

export const emailSha = (email: string): string => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export const LEAD_MAPPING = { full_name: 'name', email: 'email', phone_number: 'phone' };

let leads = 0;

export interface LeadAd {
  ad: AdT;
  ref: string;
  adRef: string;
  accountId: string;
  accountName: string;
}

export async function leadAd(h: Harness, expect: Expect, consentWording?: string): Promise<LeadAd> {
  const { account, ref } = await adAccount(h, expect);
  const ad = await activeAd(h, expect, account.id, {
    objective: 'leads',
    leadForm: { name: `Spring leads ${now(h).toString(36)}${++leads}`, questions: Object.keys(LEAD_MAPPING), ...(consentWording === undefined ? {} : { consentWording }) },
  });
  const [there] = atNetwork(h, ref, ad.name);
  if (!there) throw new Error('the lead form ad is not at the network');
  await done(expect, rest(h, ADMIN), A.LeadMappingUpdate, { adId: ad.id, mapping: LEAD_MAPPING }, 'mapping the form to name, email and phone');
  return { ad, ref, adRef: there.ref, accountId: account.id, accountName: account.name };
}

export const META_LEAD_TOOLS = ['ad-accounts.connect', 'ads.sync', 'ads.list', 'ad-leads.mapping.update'] as const;

export async function metaLeadAd(h: Harness, expect: Expect, consentWording?: string) {
  const graph = h.fakes.metaAds.graph;
  const login = graph.pagesSignIn({ pages: [{ name: 'Spring offers' }] });
  const page = login.pages[0];
  if (!page) throw new Error('Meta sign-in offered no Page');
  const { adId } = graph.leadAd(page.id, consentWording);
  const admin = rest(h, ADMIN);
  const network = 'meta-ads';
  const signIn = await done(expect, admin, A.AdAccountConnect, { network }, 'starting Meta sign-in');
  const state = signIn.signInUrl && new URL(signIn.signInUrl).searchParams.get('state');
  if (!state) throw new Error('Meta sign-in returned no state');
  const { adAccount } = expect.done<{ adAccount: { id: string } | null }>(await admin.call('ad-accounts.connect', { network, code: login.code, state }), 'connecting the Meta ad account');
  if (!adAccount) throw new Error('Meta sign-in connected no ad account');
  const accountId = adAccount.id;
  await done(expect, admin, A.AdSync, { adAccountId: accountId }, 'reading the lead ad from Meta');
  const { ads } = await done(expect, admin, A.AdList, { adAccountId: accountId, delivery: 'active' }, 'finding the active lead ad');
  const [ad] = ads;
  if (ads.length !== 1 || !ad) throw new Error(`expected one active ad in the Meta ad account, found ${ads.length}`);
  await done(expect, admin, A.LeadMappingUpdate, { adId: ad.id, mapping: LEAD_MAPPING }, 'mapping the form to name, email and phone');
  return {
    ad, accountId,
    async answer(answers: Record<string, string>, consent?: boolean) {
      const post = graph.submitLead(adId, answers, { at: now(h), ...(consent === undefined ? {} : { consent }) });
      async function deliver() {
        const response = await h.api.fetch(new Request('https://hooks.mados.test/meta/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': post.signature },
          body: post.body,
        }));
        expect.equal(response.status, 200, 'Meta lead webhook accepted');
      }
      await deliver();
      return { leadId: post.leadId, redeliver: deliver };
    },
  };
}
