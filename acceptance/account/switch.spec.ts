// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { mcpDriver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { A, listed, owner, revive, subId } from '../_support/account.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { C, call, done, refused, rest } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'account.client.switch.ac1': ['contacts.create', 'contacts.list'],
  'account.client.switch.ac3': ['contacts.list'],
  'account.client.switch.ac5': ['clients.delete', 'clients.restore', 'clients.resume', 'contacts.list'],
  'account.client.switch.ac7': ['contacts.create', 'contacts.list'],
  'account.client.switch.ac2': ['contacts.create', 'contacts.list'],
  'account.client.switch.ac6': ['contacts.create', 'contacts.get', 'contacts.list'],
};

const SWITCH_MS = 300;

export default {
  'account.client.switch.ac1': async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const inBirch = await done(expect, rest(h, 'Lee', 'Birch'), C.ContactCreate, { firstName: `Birchy${tag}`, email: `birch-${tag}@example.com` }, "a Contact of Birch's");
    const inCedar = await done(expect, rest(h, 'Lee', 'Cedar'), C.ContactCreate, { firstName: `Cedary${tag}`, email: `cedar-${tag}@example.com` }, "a Contact of Cedar's");
    await done(expect, rest(h, 'Lee', 'Birch'), C.ContactList, { limit: 50 }, "Birch's Contacts list is open");
    const started = Date.now();
    const cedar = await done(expect, rest(h, 'Lee', 'Cedar'), C.ContactList, { limit: 500 }, 'switching to Cedar');
    const ms = Date.now() - started;
    const ids = cedar.contacts.map((c) => c.id);
    expect.ok(ids.includes(inCedar.id) && !ids.includes(inBirch.id), "Cedar's list shows only Cedar's Contacts");
    expect.ok(ms <= SWITCH_MS, `within the ${SWITCH_MS} ms budget (took ${ms} ms)`);
  },
  'account.client.switch.ac2': async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const secret = await done(expect, rest(h, OWNER, 'Acme'), C.ContactCreate, { firstName: `Acmeonly${tag}`, email: `acme-${tag}@example.com` }, "a Contact of Acme's");
    const browser = await h.browser();
    const page = await browser.page({ as: 'Lee', subAccount: 'Birch' });
    const acmeCalls: string[] = [];
    const leaks: Promise<void>[] = [];
    page.on('response', (response) => {
      const type = response.request().resourceType();
      if (type !== 'fetch' && type !== 'xhr') return;
      if (response.url().includes(subId(h, 'Acme')) && response.ok()) acmeCalls.push(response.url());
      leaks.push(
        response.text().then(
          (body) => {
            if (body.includes(secret.id) || body.includes(`Acmeonly${tag}`)) acmeCalls.push(`${response.url()} (answers Acme's Contact)`);
          },
          () => undefined,
        ),
      );
    });
    await page.goto(browser.path('Acme', 'contacts'));
    const notFoundShown = await page.getByText(/not found/i).first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
    expect.ok(notFoundShown, `a not-found page shows at ${page.url()}`);
    const switcher = await page.getByTestId('sub-account-switcher').first().waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false);
    expect.ok(switcher, 'it offers the switcher');
    expect.ok(!(await page.content()).includes(secret.firstName ?? tag), 'nothing from Acme shows');
    await Promise.all(leaks);
    expect.equal(acmeCalls, [], 'no call fetches anything from Acme');
  },
  'account.client.switch.ac6': async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const inBirch = await done(expect, rest(h, 'Lee', 'Birch'), C.ContactCreate, { firstName: `Birchtab${tag}`, email: `birchtab-${tag}@example.com` }, "a Birch Contact");
    const browser = await h.browser();
    const first = await browser.page({ as: 'Lee', subAccount: 'Birch' });
    await first.goto(browser.path('Birch', `contacts/${inBirch.id}`));
    const shown = await first.getByText(`Birchtab${tag}`).first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
    expect.ok(shown, "the Birch Contact's page is open in one tab");
    const second = await first.context().newPage();
    await second.goto(browser.path('Birch', 'contacts'));
    await second.getByTestId('sub-account-switcher').first().click();
    await second.getByRole('menuitem', { name: 'Cedar' }).first().click();
    await second.waitForURL((url) => url.pathname.includes(subId(h, 'Cedar')), { timeout: 10_000 }).catch(() => undefined);
    expect.ok(new URL(second.url()).pathname.includes(subId(h, 'Cedar')), `the other tab switches to Cedar: ${second.url()}`);
    await second.waitForLoadState('networkidle');
    expect.ok(!(await second.content()).includes(`Birchtab${tag}`), "nothing from Birch shows in Cedar's tab");
    await first.reload();
    const kept = await first.getByText(`Birchtab${tag}`).first().waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
    expect.ok(kept && new URL(first.url()).pathname.includes(subId(h, 'Birch')), 'the first tab keeps Birch');
  },
  'account.client.switch.ac3': async ({ h, expect }) => {
    refused(expect, await call(rest(h, 'Lee', 'Acme'), C.ContactList, {}), 'not_found', "Lee lists Acme's Contacts through REST");
  },
  'account.client.switch.ac4': async ({ h, expect }) => {
    expect.equal((await listed(expect, accountScope(h, 'Sam'))).names, ['Acme'], 'the switcher lists only Acme');
  },
  'account.client.switch.ac5': async ({ h, expect }) => {
    const id = subId(h, 'Cedar');
    await done(expect, rest(h, 'Lee', 'Cedar'), C.ContactList, { limit: 1 }, 'Lee opened Cedar');
    await done(expect, owner(h), A.ClientsDelete, { id, confirmName: 'Cedar' }, 'Cedar is deleted to the trash');
    try {
      refused(expect, await call(rest(h, 'Lee', 'Cedar'), C.ContactList, {}), 'not_found', 'Lee picks Cedar');
      expect.equal((await listed(expect, accountScope(h, 'Lee'))).names, ['Birch'], 'Cedar leaves the list Lee picks from');
    } finally {
      await revive(h, expect, id);
    }
  },
  'account.client.switch.ac7': async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 8);
    const inBirch = await done(expect, rest(h, 'Lee', 'Birch'), C.ContactCreate, { firstName: `Birchy${tag}`, email: `birch-${tag}@example.com` }, "a Contact of Birch's");
    const inCedar = await done(expect, rest(h, 'Lee', 'Cedar'), C.ContactCreate, { firstName: `Cedary${tag}`, email: `cedar-${tag}@example.com` }, "a Contact of Cedar's");
    const birch = h.assistant('Lee', { subAccount: 'Birch' });
    const asIfCedar = mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: birch.host, subAccountId: subId(h, 'Cedar'), token: () => birch.token('mcp') });
    const outcome = await call(asIfCedar, C.ContactList, { filter: { field: 'email', op: 'contains', value: tag }, limit: 50 });
    const ids = outcome.ok ? (outcome.data as { contacts: { id: string }[] }).contacts.map((c) => c.id) : [];
    expect.ok(!ids.includes(inCedar.id), `no Cedar Contact reaches it, since its Grant names only Birch: ${JSON.stringify(outcome)}`);
    expect.ok(outcome.ok && ids.includes(inBirch.id), "the list holds Birch's Contacts only");
  },
} satisfies Bindings;
