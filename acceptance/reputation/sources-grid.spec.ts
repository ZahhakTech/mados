// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, SAM, SMS_TOOLS, ada, asLacking, call, connectSite, done, number, onlyNewSites, refused, rest, smsTo } from './helpers.ts';
import { AskWith, LinkSettingsGet, LinkSettingsSet, SitesList } from './support-b.ts';
import { reviewSitesNoneOffered } from './screens.ts';

const WAIT = 20_000;

export const uses: BindingFile['uses'] = {
  'reputation.review-sources.grid.ac1': ['review-sources.list', 'review-sources.disconnect', 'review-sources.connect'],
  'reputation.review-sources.grid.ac2': ['review-requests.settings.get', ...SMS_TOOLS, 'review-requests.send'],
  'reputation.review-sources.grid.ac3': ['review-requests.settings.get'],
  'reputation.review-sources.grid.ac4': ['review-requests.settings.get'],
  'reputation.review-sources.grid.ac5': [],
};

export const pending: BindingFile['pending'] = {};

export default {
  'reputation.review-sources.grid.ac1': async ({ h, expect }) => {
    await onlyNewSites(h, expect);
    const { source } = await connectSite(h, expect, { name: 'Acme on Fake Reviews' });
    const { sites } = await done(expect, rest(h, ADMIN), SitesList, {}, 'listing the review sites');
    const mine = sites.find((s) => s.name === source.site);
    const others = sites.filter((s) => s.name !== source.site);
    if (!mine) throw new Error(`the list has no ${source.siteLabel}`);
    expect.ok(others.length > 0, 'the list holds other sites');
    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
    await page.goto(`${browser.path('Acme', 'reputation/settings')}?section=integrations`);
    await page.getByTestId('integrations-grid').waitFor({ state: 'visible', timeout: WAIT });
    for (const other of others) {
      const card = page.getByTestId(`integration-${other.name}`);
      await card.waitFor({ state: 'visible', timeout: WAIT });
      expect.ok(((await card.textContent()) ?? '').includes('Not connected'), `${other.label} shows as not connected (${(await card.textContent()) ?? ''})`);
    }
    await page.getByTestId('integrations-search').fill(mine.label);
    const card = page.getByTestId(`integration-${mine.name}`);
    await card.waitFor({ state: 'visible', timeout: WAIT });
    const text = (await card.textContent()) ?? '';
    expect.ok(text.includes('Connected') && !text.includes('Not connected'), `the search finds ${mine.label}, shown as connected (${text})`);
    expect.ok(/(^|[^0-9])1 account(?!s)/.test(text), `with one account (${text})`);
    for (const other of others) expect.equal(await page.getByTestId(`integration-${other.name}`).count(), 0, `the search leaves ${other.label} out`);
  },

  'reputation.review-sources.grid.ac2': async ({ h, expect }) => {
    const link = 'https://town.example/acme';
    try {
      await done(expect, rest(h, ADMIN), LinkSettingsSet, { customLink: link }, 'setting the custom link');
      const settings = await done(expect, rest(h, ADMIN), LinkSettingsGet, {}, 'reading the review link choices');
      expect.equal(settings.customLink, link, 'it shows among the review link choices');
      await number(h, expect);
      const a = await ada(h, expect);
      const mark = h.fakes.sms.sent.length;
      const out = await done(expect, rest(h, SAM), AskWith, { contactId: a.id, channel: 'sms' }, 'asking Ada for a review');
      const tracked = out.request?.link ?? '';
      expect.ok(smsTo(h, mark, a.phone ?? '').some((t) => t.body.includes(tracked)), `Ada's text holds her link (${tracked})`);
      const opened = await h.fetch(tracked, { method: 'GET', headers: {} });
      expect.equal(opened.headers.get('location'), link, `it is the review link a request leads to (status ${opened.status})`);
    } finally {
      await done(expect, rest(h, ADMIN), LinkSettingsSet, { customLink: null }, 'taking the custom link off again');
    }
  },

  'reputation.review-sources.grid.ac3': async ({ h, expect }) => {
    const before = await done(expect, rest(h, ADMIN), LinkSettingsGet, {}, 'reading the review link');
    for (const address of ['town guide', 'javascript:alert(1)']) {
      refused(expect, await call(rest(h, ADMIN), LinkSettingsSet, { customLink: address }), 'invalid_input', `setting the custom link to "${address}"`, 'customLink');
      const after = await done(expect, rest(h, ADMIN), LinkSettingsGet, {}, 'reading the review link again');
      expect.equal([after.customLink, after.primarySourceId, after.balancing], [before.customLink, before.primarySourceId, before.balancing], `the review link is unchanged after "${address}"`);
    }
  },

  'reputation.review-sources.grid.ac4': async ({ h, expect }) => {
    const before = await done(expect, rest(h, ADMIN), LinkSettingsGet, {}, 'reading the review link');
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => refused(expect, await call(d, LinkSettingsSet, { customLink: 'https://town.example/acme' }), 'forbidden', 'adding a custom link'));
    const after = await done(expect, rest(h, ADMIN), LinkSettingsGet, {}, 'reading the review link again');
    expect.equal(after.customLink, before.customLink, 'nothing is added');
  },
  'reputation.review-sources.grid.ac5': reviewSitesNoneOffered,
} satisfies Bindings;

export const failing: Bindings = {};
