// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { A, ADS, CLOSED_ADS, activeAd, adAccount, adOf, fakeAds } from './ads-support.ts';
import { ADMIN, BIRCH_ADMIN, HOUR, asLacking, assistantOf, attentionAbout, call, done, entries, mentions, pass, refused, rest } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'marketing.ads.connect.ac1': ['ad-accounts.list'],
  'marketing.ads.connect.ac2': ['ad-accounts.list'],
  'marketing.ads.connect.ac3': ['ad-accounts.list'],
  'marketing.ads.connect.ac4': ['ads.create', 'ads.publish', 'ads.sync', 'ads.get', 'needs-attention.list'],
  'marketing.ads.connect.ac5': ['ads.list'],
  'marketing.ads.connect.ac6': ['ad-accounts.get'],
};

const accountCount = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) => (await done(expect, rest(h, ADMIN), A.AdAccountList, {}, 'listing ad accounts')).adAccounts.length;

export default {
  'marketing.ads.connect.ac1': async ({ h, expect }) => {
    const { code, refs } = fakeAds(h).code();
    const out = await done(expect, rest(h, ADMIN), A.AdAccountConnect, { network: ADS, code }, 'connecting two ad accounts');
    expect.equal(out.adAccounts.length, 2, 'two ad accounts are connected');
    const listed = (await done(expect, rest(h, ADMIN), A.AdAccountList, {}, 'listing ad accounts')).adAccounts;
    for (const a of out.adAccounts) {
      const shown = listed.find((x) => x.id === a.id);
      expect.ok(shown !== undefined, `${a.name} appears`);
      expect.equal([shown?.currency, shown?.timeZone, shown?.status], ['USD', 'America/New_York', 'connected'], `${a.name} shows its currency and time zone`);
      expect.ok((await entries(h, a.id)).length >= 1, `the Activity log records ${a.name}`);
    }
    expect.equal(refs.length, 2, 'the network gave two ad accounts');
    expect.ok(!JSON.stringify(out).includes('-tok-'), 'no answer holds the access token');
  },

  'marketing.ads.connect.ac2': async ({ h, expect }) => {
    const before = await accountCount(h, expect);
    const { code } = fakeAds(h).code({ accounts: 1 });
    await asLacking(h, 'marketing', ['manage-settings'], async (d) => refused(expect, await call(d, A.AdAccountConnect, { network: ADS, code }), 'forbidden', 'connecting an ad account'));
    expect.equal(await accountCount(h, expect), before, 'nothing is saved');
  },

  'marketing.ads.connect.ac3': async ({ h, expect }) => {
    const before = await accountCount(h, expect);
    const { code } = fakeAds(h).code({ accounts: 1, rights: ['leads'] });
    const message = refused(expect, await call(rest(h, ADMIN), A.AdAccountConnect, { network: ADS, code }), 'invalid_input', 'finishing the connection', 'code');
    mentions(expect, message, ['ads'], 'the refusal names the missing ad right');
    expect.equal(await accountCount(h, expect), before, 'nothing is saved');
  },

  'marketing.ads.connect.ac4': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const ad = await activeAd(h, expect, account.id);
    const [atNetwork] = fakeAds(h).ads(ref).filter((a) => a.name === ad.name);
    if (!atNetwork) throw new Error('the ad is not at the network');
    fakeAds(h).revoke();
    fakeAds(h).setDays(ref, atNetwork.ref, [{ day: new Date(h.clock.now()).toISOString().slice(0, 10), spendMicros: 5_000_000, impressions: 1_000, clicks: 50, results: 3 }]);
    await pass(h, HOUR + 60_000);
    const items = await attentionAbout(h, expect, [account.name]);
    expect.ok(items.some((i) => i.fix.tool === 'ad-accounts.connect'), `Needs attention lists the ad account with a reconnect link (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
    expect.equal((await done(expect, rest(h, ADMIN), A.AdAccountGet, { id: account.id }, 'reading the ad account')).status, 'needs-reconnect', 'the ad account waits to be reconnected');
    await pass(h, HOUR + 60_000);
    expect.equal((await adOf(h, expect, ad.id)).figures.impressions, 0, "its figures stop updating: the network's 1,000 impressions do not arrive");
  },

  'marketing.ads.connect.ac5': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect, { network: CLOSED_ADS });
    const { driver } = assistantOf(h, ADMIN);
    const outcome = await call(driver, A.AdList, { adAccountId: account.id });
    expect.refused(outcome, 'closed_to_surface', "the assistant listing the ad account's ads");
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['outside agents'], 'the response says the network does not allow outside agents');
  },

  'marketing.ads.connect.ac6': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, A.AdAccountGet, { id: account.id });
    refused(expect, theirs, 'not_found', "Birch's Admin fetching Acme's ad account");
    expect.equal(theirs, await call(birch, A.AdAccountGet, { id: '00000000-0000-7000-8000-00000000abcd' }), 'exactly as for an id that never existed');
  },
} satisfies Bindings;
