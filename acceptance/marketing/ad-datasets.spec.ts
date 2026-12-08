// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { A, adAccount, emailSha, fakeAds } from './ads-support.ts';
import { ADMIN, OWNER, SAM, asLacking, call, done, now, refused, rest } from './helpers.ts';

const PICKED = ['ad-accounts.connect', 'ad-accounts.datasets', 'ad-accounts.update', 'ad-accounts.get', 'ad-conversions.send', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.datasets.ac1': ['ad-accounts.connect', 'ad-accounts.datasets'],
  'marketing.ads.datasets.ac2': PICKED,
  'marketing.ads.datasets.ac3': PICKED,
  'marketing.ads.datasets.ac4': PICKED,
  'marketing.ads.datasets.ac5': PICKED,
};

let made = 0;

async function websiteVisits(h: Harness, expect: Expect, adAccountId: string) {
  const { datasets } = await done(expect, rest(h, SAM), A.AdAccountDatasets, { id: adAccountId }, "listing the ad account's datasets");
  const found = datasets.find((d) => d.name === 'Website visits');
  if (!found) throw new Error(`the network lists no dataset "Website visits": ${JSON.stringify(datasets)}`);
  return found;
}

async function conversionFor(h: Harness, expect: Expect, connected: { account: { id: string }; ref: string }, firstName: string) {
  const email = `${firstName.toLowerCase()}.${now(h).toString(36)}${++made}@example.com`;
  const contact = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName, email }, `adding ${firstName}`);
  await done(expect, rest(h, ADMIN), A.ConversionSend, { adAccountId: connected.account.id, contactId: contact.id, name: 'Booked a visit', valueMicros: 80_000_000, currency: 'USD' }, `sending a conversion for ${firstName}`);
  const got = fakeAds(h)
    .conversions(connected.ref)
    .filter((c) => c.person.emailSha256 === emailSha(email));
  expect.equal(got.length, 1, `the network receives one conversion for ${firstName}`);
  const one = got[0];
  if (!one) throw new Error(`no conversion for ${firstName} reached the network`);
  return one;
}

const pick = (h: Harness, expect: Expect, adAccountId: string, datasetRef: string | null, what: string) => done(expect, rest(h, ADMIN), A.AdAccountUpdate, { id: adAccountId, datasetRef }, what);

export default {
  'marketing.ads.datasets.ac1': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const cli = h.as(SAM, { subAccount: 'Acme' }).driver('cli');
    const { datasets } = await done(expect, cli, A.AdAccountDatasets, { id: account.id }, "listing the ad account's datasets through the CLI");
    const shown = datasets.find((d) => d.name === 'Website visits');
    expect.ok(shown !== undefined, `the network's dataset 'Website visits' shows (${JSON.stringify(datasets)})`);
    expect.ok(typeof shown?.ref === 'string' && shown.ref.length > 0, `with its ref (${String(shown?.ref)})`);
    expect.equal(shown?.kind, 'pixel', "and its kind, 'pixel'");
  },

  'marketing.ads.datasets.ac2': async ({ h, expect }) => {
    const connected = await adAccount(h, expect);
    const ada = await conversionFor(h, expect, connected, 'Ada');
    expect.equal(ada.datasetRef, undefined, "Ada's conversion names no dataset, so it went to the network's first");
    const dataset = await websiteVisits(h, expect, connected.account.id);
    const set = await pick(h, expect, connected.account.id, dataset.ref, "picking the dataset 'Website visits'");
    expect.equal(set.datasetRef, dataset.ref, "the ad account's conversions go to 'Website visits'");
    const bob = await conversionFor(h, expect, connected, 'Bob');
    expect.equal(bob.datasetRef, dataset.ref, "the network receives Bob's conversion for 'Website visits'");
  },

  'marketing.ads.datasets.ac3': async ({ h, expect }) => {
    const connected = await adAccount(h, expect);
    const dataset = await websiteVisits(h, expect, connected.account.id);
    await pick(h, expect, connected.account.id, dataset.ref, "picking the dataset 'Website visits'");
    const cleared = await pick(h, expect, connected.account.id, null, 'picking none again');
    expect.equal(cleared.datasetRef, null, 'no dataset is picked');
    const cy = await conversionFor(h, expect, connected, 'Cy');
    expect.equal(cy.datasetRef, undefined, "Cy's conversion names no dataset, so the network takes its first");
  },

  'marketing.ads.datasets.ac4': async ({ h, expect }) => {
    const connected = await adAccount(h, expect);
    const dataset = await websiteVisits(h, expect, connected.account.id);
    await asLacking(h, 'marketing', ['manage-settings'], async (sam) =>
      refused(expect, await call(sam, A.AdAccountUpdate, { id: connected.account.id, datasetRef: dataset.ref }), 'forbidden', "picking the dataset 'Website visits'"),
    );
    const read = await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: connected.account.id }, 'reading the ad account');
    expect.equal(read.datasetRef, null, 'no dataset is picked');
    const next = await conversionFor(h, expect, connected, 'Bob');
    expect.equal(next.datasetRef, undefined, 'the next conversion still names no dataset');
  },

  'marketing.ads.datasets.ac5': async ({ h, expect }) => {
    const connected = await adAccount(h, expect);
    const held = (await done(expect, rest(h, SAM), A.AdAccountDatasets, { id: connected.account.id }, "listing the ad account's datasets")).datasets;
    expect.equal(held.map((d) => d.name), ['Website visits'], "the network holds only the dataset 'Website visits'");
    const outcome = await call(rest(h, ADMIN), A.AdAccountUpdate, { id: connected.account.id, datasetRef: 'old-shop-pixel' });
    refused(expect, outcome, 'invalid_input', "picking a dataset 'Old shop pixel' the network does not hold", 'datasetRef');
    const read = await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: connected.account.id }, 'reading the ad account');
    expect.equal(read.datasetRef, null, 'no dataset is picked');
    const next = await conversionFor(h, expect, connected, 'Cy');
    expect.equal(next.datasetRef, undefined, "conversions still go to the network's first");
  },
} satisfies Bindings;
