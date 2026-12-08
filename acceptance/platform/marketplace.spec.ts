// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import { brandId, harborPay } from '../_support/account.ts';
import { deliver, usd } from '../_support/money.ts';
import { ADMIN, BIRCH_ADMIN, JUNIPER_OWNER, OWNER, P, USER, account, as, attention, bearer, hookUrl, uid } from '../_support/platform.ts';
import { call, done, forbidden, mentions, refused } from '../_support/steps.ts';

const SCOPES = ['calendars.view', 'calendars.edit'];
const works = (d: Driver) => d.call('calendars.bookings.list', {});

function staff(h: Harness): Driver {
  const d = h.staffOperator().drivers[0];
  if (!d) throw new Error('the staff Operator has no driver');
  return d;
}

async function register(h: Harness, expect: Expect, who = JUNIPER_OWNER, scopes = SCOPES): Promise<{ id: string; name: string }> {
  const name = `calendar sync ${randomUUID().slice(0, 6)}`;
  const made = await done(expect, account(h, who), P.DeveloperAppCreate, { name, redirectUris: ['https://apps.example/callback'], scopes, uninstallUrl: hookUrl(h, `${name}-uninstall`) }, `registering '${name}'`);
  return { id: made.developerApp.id, name };
}

const CONTENT = { description: 'Syncs your calendars both ways.', screenshots: ['https://apps.example/calendar-sync-1.png'], price: { kind: 'free' as const }, supportContact: { email: 'help@apps.example' } };

async function submit(h: Harness, expect: Expect, who: string, developerAppId: string) {
  return done(expect, account(h, who), P.ListingSubmit, { developerAppId, ...CONTENT }, 'submitting it with a description, screenshots, a free price and a support contact');
}

async function approve(h: Harness, expect: Expect, developerAppId: string) {
  return done(expect, staff(h), P.ListingReview, { developerAppId, decision: 'approve' }, 'our Operator approving it');
}

async function listed(h: Harness, expect: Expect, who = JUNIPER_OWNER, scopes = SCOPES) {
  const app = await register(h, expect, who, scopes);
  const submitted = await submit(h, expect, who, app.id);
  await approve(h, expect, app.id);
  return { ...app, token: submitted.privateLinkToken };
}

async function installed(h: Harness, expect: Expect, developerAppId: string, who = ADMIN, subAccount = 'Acme') {
  const out = await done(expect, as(h, who, subAccount), P.AppInstall, { developerAppId }, `${who} installing it`);
  if (!out.app || !out.credential) throw new Error('the install made no App or credential');
  return { app: out.app, driver: bearer(h, out.credential.token, subAccount) };
}

async function page(h: Harness, expect: Expect, developerAppId: string, who = ADMIN, subAccount: string | null = 'Acme') {
  const [app] = (await done(expect, as(h, who, subAccount), P.MarketplaceList, { developerAppId }, "opening the app's page")).apps;
  if (!app) throw new Error("the app's page answered no app");
  return app;
}

async function buy(h: Harness, expect: Expect, developerAppId: string, paymentAccountId: string) {
  const bought = await done(expect, as(h, ADMIN), A.ResaleSubscribe, { productKey: `app:${developerAppId}` }, "Acme's Admin buying it");
  const paid = await deliver(h, paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, checkoutId: bought.checkoutId, amountMicros: bought.price.amountMicros, currency: bought.price.currency } });
  expect.ok(paid.ok, `the payment is taken: ${JSON.stringify(paid)}`);
  await h.engine?.settle();
  return bought;
}

async function resell(h: Harness, expect: Expect, developerAppId: string): Promise<string> {
  const paymentAccountId = await harborPay(h, expect);
  const out = await done(expect, account(h, OWNER), P.ResaleSet, { developerAppId, brandId: brandId(h), price: usd(10), interval: 'month' }, "Harbor reselling it at 10 USD a month");
  expect.equal(out.reselling, true, 'Harbor resells it');
  return paymentAccountId;
}

const MARKET = ['developer-apps.create', 'marketplace.listings.submit', 'marketplace.listings.review', 'marketplace.apps.list', 'apps.install', 'calendars.bookings.list'];
const RESALE = [...MARKET, 'reselling.subscribe', 'reselling.products.list', 'payments.events.receive', 'apps.get'];

export const uses: BindingFile['uses'] = {
  'platform.marketplace.install.ac1': [...MARKET, 'apps.uninstall'],
  'platform.marketplace.install.ac2': [...MARKET, 'marketplace.apps.block'],
  'platform.marketplace.install.ac3': [...MARKET, 'marketplace.listings.update', 'apps.uninstall'],
  'platform.marketplace.install.ac4': [...MARKET, 'marketplace.reviews.create', 'apps.uninstall'],
  'platform.marketplace.install.ac5': [...MARKET, 'marketplace.apps.block'],
  'platform.marketplace.publish.ac1': MARKET,
  'platform.marketplace.publish.ac2': MARKET,
  'platform.marketplace.publish.ac3': MARKET,
  'platform.marketplace.publish.ac4': MARKET,
  'platform.marketplace.publish.ac5': [...MARKET, 'developer-apps.update', 'marketplace.listings.update', 'apps.get', 'apps.scopes.approve', 'needs-attention.list', 'apps.uninstall'],
  'platform.marketplace.resell.ac1': RESALE,
  'platform.marketplace.resell.ac2': [...RESALE, 'marketplace.resale.set'],
  'platform.marketplace.resell.ac3': RESALE,
  'platform.marketplace.resell.ac4': RESALE,
};

export default {
  'platform.marketplace.install.ac1': async ({ h, expect }) => {
    const app = await listed(h, expect);
    const found = (await done(expect, as(h, ADMIN), P.MarketplaceList, { query: app.name }, `searching the marketplace for '${app.name}'`)).apps.find((a) => a.developerAppId === app.id);
    expect.equal([found?.status, found?.installed, found?.scopes.map((s) => s.scope).sort()], ['listed', false, [...SCOPES].sort()], 'they find it listed, with the scopes it asks for');
    const screen = (await done(expect, as(h, ADMIN), P.AppInstall, { developerAppId: app.id, preview: true }, 'opening its install screen')).screen;
    expect.equal(screen.map((s) => s.scope).sort(), [...SCOPES].sort(), 'the scope screen shows every scope it asks for');
    const { app: made, driver } = await installed(h, expect, app.id);
    try {
      expect.equal([made.status, [...made.scopes].sort()], ['active', [...SCOPES].sort()], 'after approval it is installed with those scopes');
      expect.ok((await works(driver)).ok, 'and it works in Acme');
    } finally {
      await done(expect, as(h, ADMIN), P.AppUninstall, { id: made.id }, 'uninstalling it');
    }
  },
  'platform.marketplace.install.ac2': async ({ h, expect }) => {
    const app = await listed(h, expect);
    await done(expect, account(h, OWNER), P.MarketplaceBlock, { developerAppId: app.id, blocked: true }, "Harbor blocking it for its Sub-accounts");
    try {
      const message = refused(expect, await call(as(h, ADMIN), P.AppInstall, { developerAppId: app.id }), 'forbidden', "Acme's Admin installing it");
      mentions(expect, message, ['Account', 'block'], 'the Account does not allow it');
      expect.equal((await page(h, expect, app.id)).installed, false, 'nothing is installed');
    } finally {
      await done(expect, account(h, OWNER), P.MarketplaceBlock, { developerAppId: app.id, blocked: false }, 'unblocking it');
    }
  },
  'platform.marketplace.install.ac3': async ({ h, expect }) => {
    const app = await listed(h, expect);
    const { app: made, driver } = await installed(h, expect, app.id);
    await done(expect, account(h, JUNIPER_OWNER), P.ListingUpdate, { developerAppId: app.id, listed: false }, 'its developer taking it out of the marketplace');
    const shown = await page(h, expect, app.id);
    expect.equal([shown.status, shown.installed], ['unlisted', true], 'its page shows it unlisted, and installed here');
    mentions(expect, shown.notice ?? '', ['no longer listed'], 'it says the app is no longer listed');
    expect.ok((await works(driver)).ok, "Acme's copy keeps working");
    await done(expect, as(h, ADMIN), P.AppUninstall, { id: made.id }, 'uninstalling it');
    expect.ok(!(await works(driver)).ok, 'until it is uninstalled');
  },
  'platform.marketplace.install.ac4': async ({ h, expect }) => {
    const app = await listed(h, expect);
    const { app: made } = await installed(h, expect, app.id);
    try {
      await done(expect, as(h, ADMIN), P.MarketplaceReview, { developerAppId: app.id, stars: 3, text: 'Works, slow to sync.' }, 'a first review');
      await done(expect, as(h, ADMIN), P.MarketplaceReview, { developerAppId: app.id, stars: 5, text: 'Syncs at once now.' }, 'a second one');
      const shown = await page(h, expect, app.id);
      expect.equal(shown.reviews.filter((r) => r.mine).map((r) => [r.stars, r.text]), [[5, 'Syncs at once now.']], 'only their latest review shows');
      expect.equal(shown.rating.count, 1, 'and it counts once');
    } finally {
      await done(expect, as(h, ADMIN), P.AppUninstall, { id: made.id }, 'uninstalling it');
    }
  },
  'platform.marketplace.install.ac5': async ({ h, expect }) => {
    const app = await listed(h, expect);
    await done(expect, account(h, OWNER), P.MarketplaceBlock, { developerAppId: app.id, blocked: true }, "Harbor's Owner blocking it for all of Harbor's Sub-accounts");
    try {
      const { rows } = await h.pools.migrator.query<{ principal_kind: string; principal_id: string }>(
        "SELECT principal_kind, principal_id FROM activity_log WHERE account_id = $1 AND action = 'marketplace.apps.block' ORDER BY at DESC LIMIT 1",
        [h.world.account('Harbor').id],
      );
      expect.equal([rows[0]?.principal_kind, rows[0]?.principal_id], ['user', uid(h, OWNER)], 'the Activity log names the Owner');
      for (const [who, subAccount] of [[ADMIN, 'Acme'], [BIRCH_ADMIN, 'Birch']] as const) {
        refused(expect, await call(as(h, who, subAccount), P.AppInstall, { developerAppId: app.id }), 'forbidden', `${subAccount} installing it`);
      }
      expect.equal((await page(h, expect, app.id, BIRCH_ADMIN, 'Birch')).blocked, true, 'and the marketplace shows it blocked there');
    } finally {
      await done(expect, account(h, OWNER), P.MarketplaceBlock, { developerAppId: app.id, blocked: false }, 'unblocking it');
    }
  },
  'platform.marketplace.publish.ac1': async ({ h, expect }) => {
    const app = await register(h, expect, OWNER);
    const out = await submit(h, expect, OWNER, app.id);
    expect.equal([out.listing.status, out.listing.pendingState], ['in-review', 'in-review'], 'it shows as in review');
    expect.ok(out.privateLinkToken !== null, 'with a private install link');
    const juniper = as(h, 'Juniper Admin', 'Juniper');
    const seen = (await done(expect, juniper, P.MarketplaceList, { query: app.name }, 'Juniper searching the marketplace')).apps;
    expect.ok(!seen.some((a) => a.developerAppId === app.id), 'it is not public');
    expect.ok(!(await call(juniper, P.AppInstall, { developerAppId: app.id, preview: true })).ok, 'Juniper cannot install it');
    expect.ok((await call(juniper, P.AppInstall, { developerAppId: app.id, preview: true, link: out.privateLinkToken ?? '' })).ok, 'a holder of its private link can');
    expect.ok((await call(account(h, OWNER), P.AppInstall, { developerAppId: app.id, subAccountIds: [h.world.subAccount('Acme').id], preview: true })).ok, 'and Harbor can');
  },
  'platform.marketplace.publish.ac2': async ({ h, expect }) => {
    const app = await register(h, expect, OWNER);
    const { supportContact: _, ...noContact } = CONTENT;
    refused(expect, await call(account(h, OWNER), P.ListingSubmit, { developerAppId: app.id, ...noContact } as never), 'invalid_input', 'submitting it without a support contact', 'supportContact');
    const mine = (await done(expect, account(h, OWNER), P.MarketplaceList, { mine: true }, "Harbor's listings")).apps;
    expect.ok(!mine.some((a) => a.developerAppId === app.id), 'nothing is submitted');
  },
  'platform.marketplace.publish.ac3': async ({ h, expect }) => {
    const app = await register(h, expect, OWNER);
    for (const d of h.as(USER, { subAccount: null }).drivers) forbidden(expect, await call(d, P.ListingSubmit, { developerAppId: app.id, ...CONTENT }), `Sam submitting it over ${d.surface}`);
    const mine = (await done(expect, account(h, OWNER), P.MarketplaceList, { mine: true }, "Harbor's listings")).apps;
    expect.ok(!mine.some((a) => a.developerAppId === app.id), 'nothing is submitted');
  },
  'platform.marketplace.publish.ac4': async ({ h, expect }) => {
    const app = await register(h, expect, OWNER);
    await submit(h, expect, OWNER, app.id);
    const out = await approve(h, expect, app.id);
    expect.equal(out.listing.status, 'listed', 'the listing is approved');
    const seen = (await done(expect, as(h, 'Juniper Admin', 'Juniper'), P.MarketplaceList, { query: app.name }, 'Juniper searching the marketplace')).apps.find((a) => a.developerAppId === app.id);
    expect.equal(seen?.status, 'listed', 'it is public in the marketplace');
  },
  'platform.marketplace.publish.ac5': async ({ h, expect }) => {
    const app = await listed(h, expect, OWNER, ['calendars.view']);
    const { app: made } = await installed(h, expect, app.id);
    try {
      await done(expect, account(h, OWNER), P.DeveloperAppUpdate, { id: app.id, scopes: ['calendars.view', 'calendars.edit'] }, 'the app now asking to edit calendars too');
      const out = await done(expect, account(h, OWNER), P.ListingUpdate, { developerAppId: app.id }, 'publishing that version');
      expect.equal([out.listing.pendingState, out.listing.pending?.scopes.sort(), out.listing.live?.scopes], ['in-review', ['calendars.edit', 'calendars.view'], ['calendars.view']], 'the version goes to review, the approved one staying live');
      const copy = async () => (await done(expect, as(h, ADMIN), P.AppGet, { id: made.id }, "Acme's copy")).scopes;
      expect.equal(await copy(), ['calendars.view'], "Acme's copy keeps its old scopes");
      await approve(h, expect, app.id);
      expect.equal(await copy(), ['calendars.view'], 'still, once the version is approved');
      expect.equal((await page(h, expect, app.id)).newScopes, ['calendars.edit'], "until an Admin approves the new ones, which Acme's page names");
      const items = (await attention(h, expect, ADMIN)).filter((i) => JSON.stringify(i).includes(made.id) || JSON.stringify(i).includes(app.name));
      expect.ok(items.length > 0, "Needs attention asks Acme's Admins to approve them");
      await done(expect, as(h, ADMIN), P.ScopesApprove, { id: made.id, scopes: ['calendars.view', 'calendars.edit'] }, "Acme's Admin approving the new scopes");
      expect.equal((await copy()).sort(), ['calendars.edit', 'calendars.view'], 'then the copy has them');
    } finally {
      await done(expect, as(h, ADMIN), P.AppUninstall, { id: made.id }, 'uninstalling it');
    }
  },
  'platform.marketplace.resell.ac1': async ({ h, expect }) => {
    const app = await listed(h, expect);
    const paymentAccountId = await resell(h, expect, app.id);
    const shown = await page(h, expect, app.id);
    expect.equal(shown.price, { kind: 'resold', amount: usd(10), interval: 'month' }, "Acme's Admins see it at 10 USD a month");
    const product = (await done(expect, as(h, ADMIN), A.ResaleProductsList, {}, 'what Harbor resells to Acme')).products.find((p) => p.key === `app:${app.id}`);
    expect.equal(product?.prices.map((p) => [p.brandId, p.price.amountMicros]), [[brandId(h), 10_000_000]], "in Harbor's Brand, at Harbor's price alone");
    refused(expect, await call(as(h, ADMIN), P.AppInstall, { developerAppId: app.id }), 'forbidden', 'installing it before buying it');
    await buy(h, expect, app.id, paymentAccountId);
    const { app: made, driver } = await installed(h, expect, app.id);
    expect.equal(made.status, 'active', 'buying it lets it install in Acme');
    expect.ok((await works(driver)).ok, 'and it works there');
  },
  'platform.marketplace.resell.ac2': async ({ h, expect }) => {
    const app = await listed(h, expect);
    await resell(h, expect, app.id);
    for (const d of h.as(ADMIN, { subAccount: 'Acme' }).drivers) {
      const out = await call(d, P.ResaleSet, { developerAppId: app.id, brandId: brandId(h), price: usd(5), interval: 'month' });
      expect.ok(!out.ok && (out.error.code === 'forbidden' || out.error.code === 'unknown_tool'), `Acme's Admin changing the resale price over ${d.surface} is refused: ${JSON.stringify(out.ok ? 'ok' : out.error)}`);
    }
    expect.equal((await page(h, expect, app.id)).price, { kind: 'resold', amount: usd(10), interval: 'month' }, 'the price is unchanged');
  },
  'platform.marketplace.resell.ac3': async ({ h, expect }) => {
    const app = await listed(h, expect);
    await resell(h, expect, app.id);
    refused(expect, await call(account(h, OWNER), P.ResaleSet, { developerAppId: app.id, brandId: brandId(h), price: usd(-1), interval: 'month' }), 'invalid_input', 'a resale price below zero', 'price.amountMicros');
    expect.equal((await page(h, expect, app.id)).price, { kind: 'resold', amount: usd(10), interval: 'month' }, 'nothing changes');
  },
  'platform.marketplace.resell.ac4': async ({ h, expect }) => {
    const app = await listed(h, expect);
    const paymentAccountId = await resell(h, expect, app.id);
    await buy(h, expect, app.id, paymentAccountId);
    const { app: made, driver } = await installed(h, expect, app.id);
    await done(expect, account(h, OWNER), P.ResaleSet, { developerAppId: app.id, brandId: brandId(h), price: usd(10), interval: 'month', stop: true }, 'Harbor stopping reselling it');
    const sub = (await page(h, expect, app.id)).subscription;
    expect.equal(sub?.status, 'cancelling', "Acme's subscription runs to the end of its paid month");
    expect.ok((await works(driver)).ok, 'it stays in Acme meanwhile');
    await h.clock.advance(Math.max(0, Date.parse(sub?.cancelAt ?? '') - h.clock.now()) + 3_600_000);
    await h.engine?.settle();
    const after = await call(as(h, ADMIN), P.AppGet, { id: made.id });
    const status = after.ok ? (after.data as { status: string }).status : after.error.code;
    expect.ok(status === 'uninstalled' || status === 'not_found', `then it is uninstalled (${status})`);
    expect.ok(!(await works(driver)).ok, 'and its credential no longer works');
  },
} satisfies Bindings;
