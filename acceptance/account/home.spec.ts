// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, owner, twoAttentionItems } from '../_support/account.ts';
import { RECONNECT_TOOLS } from '../_support/channels.ts';
import { O, micros, opportunity, pipeline } from '../_support/crm.ts';
import { ACME_ADMIN, BIRCH_USER, OWNER, accountScope } from '../_support/money.ts';
import { C, loadIn, call, done, mentions, poll, refused, rest } from '../_support/steps.ts';
import type { Out } from '../contracts/shared.ts';

type Home = Out<typeof A.HomeGet>;
type Figures = Home['totals'];

function sum(home: Home): Figures {
  const won = new Map<string, number>();
  for (const c of home.clients) for (const m of c.figures.wonRevenue) won.set(m.currency, (won.get(m.currency) ?? 0) + m.amountMicros);
  return {
    newContacts: home.clients.reduce((n, c) => n + c.figures.newContacts, 0),
    bookedAppointments: home.clients.reduce((n, c) => n + c.figures.bookedAppointments, 0),
    wonRevenue: [...won].map(([currency, amountMicros]) => ({ amountMicros, currency })).sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

const byCurrency = (f: Figures): Figures => ({ ...f, wonRevenue: [...f.wonRevenue].filter((m) => m.amountMicros !== 0).sort((a, b) => a.currency.localeCompare(b.currency)) });

async function newContacts(h: Harness, expect: Expect, subs: readonly string[]): Promise<void> {
  for (const sub of subs) {
    const tag = randomUUID().slice(0, 8);
    await done(expect, rest(h, OWNER, sub), C.ContactCreate, { firstName: `Home${tag}`, email: `home-${tag}@example.com` }, `a new Contact in ${sub}`);
  }
}

export const uses: BindingFile['uses'] = {
  'account.home.ac2': ['contacts.create'],
  'account.home.ac1': ['contacts.create', ...RECONNECT_TOOLS],
  'account.home.ac5': ['contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.status.set'],
};

export const pending: BindingFile['pending'] = {
  'account.home.ac6': loadIn('agency.test.ts'),
};

const won = (home: Home, currency: string) => home.totals.wonRevenue.filter((m) => m.currency === currency).reduce((n, m) => n + m.amountMicros, 0);

export default {
  'account.home.ac1': async ({ h, expect }) => {
    await newContacts(h, expect, ['Acme', 'Birch', 'Cedar']);
    await twoAttentionItems(h, expect, async () => {
      const home = await poll(async () => {
        const now = await done(expect, owner(h), A.HomeGet, {}, "opening the Account's home page");
        return now.clients.find((c) => c.name === 'Acme')?.needsAttention === 2 ? now : null;
      }, "Acme's 2 items on the home page", 10_000);
      const count = (name: string) => home.clients.find((c) => c.name === name)?.needsAttention;
      expect.equal([count('Acme'), count('Birch')], [2, 0], 'Acme shows 2 and Birch 0');
      expect.equal(home.totals.newContacts, sum(home).newContacts, "the new-Contact total equals the sum of Acme's, Birch's and Cedar's own figures");
      expect.equal(home.clients.map((c) => c.name).sort(), ['Acme', 'Birch', 'Cedar'], 'over Acme, Birch and Cedar');
      expect.ok(!/promot|upgrade|offer|badge|health/i.test(JSON.stringify(Object.keys(home))), 'and no promotion appears');
    });
  },
  'account.home.ac5': async ({ h, expect }) => {
    const p = await pipeline(h, expect, 'Sales', undefined, 'Birch');
    const buyer = await done(expect, rest(h, OWNER, 'Birch'), C.ContactCreate, { firstName: 'Birch', lastName: 'Buyer' }, 'a Contact in Birch');
    const deal = await opportunity(h, expect, p, 'New', { name: 'Birch deal', units: 500, contactId: buyer.id }, OWNER, 'Birch');
    const sold = await done(expect, rest(h, BIRCH_USER, 'Birch'), O.StatusSet, { id: deal.id, status: 'won' }, 'marking it won this month');
    const currency = sold.value.currency;
    const before = await poll(async () => {
      const home = await done(expect, owner(h), A.HomeGet, {}, 'the home page');
      return won(home, currency) >= micros(500) ? home : null;
    }, 'the won 500 on the home page', 10_000);
    await done(expect, rest(h, BIRCH_USER, 'Birch'), O.StatusSet, { id: deal.id, status: 'lost' }, 'a User marks it lost');
    let after = await done(expect, owner(h), A.HomeGet, {}, 'the next load');
    after = await poll(async () => {
      after = await done(expect, owner(h), A.HomeGet, {}, 'the next load');
      return won(before, currency) - won(after, currency) >= micros(500) ? after : null;
    }, 'the lost deal to leave the total', 10_000).catch(() => after);
    expect.equal(won(before, currency) - won(after, currency), micros(500), 'the won-revenue total drops by 500 on the next load');
  },
  'account.home.ac2': async ({ h, expect }) => {
    await newContacts(h, expect, ['Acme', 'Birch', 'Cedar']);
    const home = await done(expect, accountScope(h, 'Lee'), A.HomeGet, {}, "Lee opens the Account's home page");
    expect.equal(home.clients.map((c) => c.name).sort(), ['Birch', 'Cedar'], 'only Birch and Cedar are listed');
    expect.equal(byCurrency(home.totals), byCurrency(sum(home)), 'every total equals the sum of those two');
    expect.ok(home.totals.newContacts >= 2, 'their new Contacts count');
  },
  'account.home.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(accountScope(h, ACME_ADMIN), A.HomeGet, {}), 'forbidden', "the Admin of Acme opens the Account's home page");
    mentions(expect, message, ['Acme'], "Acme's own home page is offered instead");
  },
  'account.home.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(owner(h), A.HomeGet, { from: '2026-10-31', to: '2026-10-01' }), 'invalid_input', 'a range that ends before it starts, through REST', 'to');
    mentions(expect, message, ['range'], 'the error names the range');
  },
  'account.home.ac7': async ({ h, expect }) => {
    const web = await done(expect, owner(h), A.HomeGet, {}, 'the home page');
    const assistant = await done(expect, h.assistant(OWNER, { subAccount: null }).driver('mcp'), A.HomeGet, {}, "the assistant asks for each client's count");
    const counts = (home: Home) => home.clients.map((c) => [c.name, c.needsAttention]).sort();
    expect.equal(counts(assistant), counts(web), 'it gets the same counts the home page shows');
  },
} satisfies Bindings;
