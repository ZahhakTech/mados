// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { AGENCY, BILLING_TOOLS, BL, DAY, billing, freshPeriod, invoices, makeClients, ownerOf, passPeriod, touch } from '../_support/billing.ts';
import { subId } from '../_support/account.ts';
import { ACME_USER, OWNER } from '../_support/money.ts';
import { TEXTED_TOOLS, fresh, numberOf, textIn, channelAccount } from '../_support/messaging.ts';
import { C, call, done, forbidden, mentions, refused, ident } from '../_support/steps.ts';
import * as A from '../contracts/account.ts';
import * as P from '../contracts/phone.ts';

const SETUP = [...BILLING_TOOLS, 'contacts.create', 'contacts.list', 'clients.create', 'clients.pause', 'clients.resume', 'clients.delete', 'clients.restore'];
const PAYS_NOTHING = [...SETUP, 'phone-numbers.list'];

export const uses: BindingFile['uses'] = {
  'billing.active.count.ac1': SETUP,
  'billing.active.count.ac2': SETUP,
  'billing.active.count.ac3': PAYS_NOTHING,
  'billing.active.count.ac4': SETUP,
  'billing.active.count.ac5': [...SETUP, ...TEXTED_TOOLS],
  'billing.active.count.ac6': SETUP,
  'billing.active.count.ac7': SETUP,
  'billing.active.count.ac8': PAYS_NOTHING,
};

async function active(h: Harness, expect: Expect, at?: string) {
  return done(expect, ownerOf(h), BL.ActiveList, at === undefined ? {} : { at }, "this period's active Sub-accounts");
}

const names = (list: Awaited<ReturnType<typeof active>>) => list.subAccounts.map((s) => s.name).sort();

async function holdsNoNumber(h: Harness, expect: Expect, subName: string) {
  const held = await done(expect, h.as(OWNER, { subAccount: subName }).driver('rest'), P.NumberList, { includeReleased: true }, `${subName}'s numbers`);
  expect.equal(held.numbers.map((n) => n.number), [], `${subName} holds no number, so pays for no month through us`);
}

export default {
  'billing.active.count.ac1': async ({ h, expect }) => {
    await freshPeriod(h, expect, AGENCY);
    const before = h.clock.now();
    await touch(h, expect, 'Acme');
    await done(expect, h.as('Birch Admin', { subAccount: 'Birch' }).driver('rest'), C.ContactList, { limit: 5 }, 'browsing Birch');
    await done(expect, h.as(OWNER, { subAccount: 'Birch' }).driver('cli'), C.ContactList, { limit: 5 }, 'browsing Birch through the CLI');
    const list = await active(h, expect);
    expect.equal(names(list), ['Acme'], 'only Acme is active');
    const acme = list.subAccounts[0];
    expect.ok(acme !== undefined && Date.parse(acme.firstActiveAt) >= before - 1_000, 'with the time it first became active');
    expect.ok(acme !== undefined && acme.firstActivity.includes('contacts.create'), `and the action that made it so: ${acme?.firstActivity}`);
    expect.equal(list.count, 1, 'the count agrees');
  },
  'billing.active.count.ac2': async ({ h, expect }) => {
    await freshPeriod(h, expect, AGENCY);
    const [made] = await makeClients(h, expect, 1, `Billing new ${Date.now()}`);
    expect.ok(made !== undefined, 'a Sub-account is created');
    expect.ok(!(await active(h, expect)).subAccounts.some((s) => s.subAccountId === made?.id), 'the new Sub-account is not active');
  },
  'billing.active.count.ac3': async ({ h, expect }) => {
    await freshPeriod(h, expect, AGENCY);
    await holdsNoNumber(h, expect, 'Cedar');
    const owner = ownerOf(h);
    await done(expect, owner, A.ClientsPause, { id: subId(h, 'Cedar') }, 'pausing Cedar');
    try {
      const last = await passPeriod(h, expect);
      const started = last.currentPeriodStart;
      expect.ok(started !== null, 'a new period began with Cedar paused');
      await call(h.as('Cedar Admin', { subAccount: 'Cedar' }).driver('rest'), C.ContactCreate, { firstName: 'Paused' });
      await passPeriod(h, expect);
      const list = await active(h, expect, new Date(Date.parse(started ?? '') + DAY).toISOString());
      expect.ok(!names(list).includes('Cedar'), `Cedar is not active in the period it was paused through: ${names(list).join(', ')}`);
    } finally {
      await done(expect, owner, A.ClientsResume, { id: subId(h, 'Cedar') }, 'resuming Cedar');
    }
  },
  'billing.active.count.ac4': async ({ h, expect }) => {
    await freshPeriod(h, expect, AGENCY);
    const owner = ownerOf(h);
    await touch(h, expect, 'Birch');
    await done(expect, owner, A.ClientsDelete, { id: subId(h, 'Birch'), confirmName: 'Birch' }, 'deleting Birch to the trash');
    try {
      expect.ok(names(await active(h, expect)).includes('Birch'), 'Birch is still active for this period');
    } finally {
      await done(expect, owner, A.ClientsRestore, { id: subId(h, 'Birch') }, 'restoring Birch');
      await done(expect, owner, A.ClientsResume, { id: subId(h, 'Birch') }, 'resuming Birch');
    }
  },
  'billing.active.count.ac5': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Acme main number');
    await freshPeriod(h, expect, AGENCY);
    const body = fresh('Hello from Ada');
    await textIn(h, expect, { from: ident(h, '+12025550143'), to: numberOf('Acme main number'), body }, 'Ada texts Acme main number');
    const list = await active(h, expect);
    const acme = list.subAccounts.find((s) => s.name === 'Acme');
    expect.ok(acme !== undefined, `Acme is active: ${names(list).join(', ')}`);
    mentions(expect, acme?.firstActivity ?? '', ['message'], 'made active by the message received');
  },
  'billing.active.count.ac6': async ({ h, expect }) => {
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, BL.ActiveList, {}), `over ${d.surface}`);
  },
  'billing.active.count.ac7': async ({ h, expect }) => {
    await freshPeriod(h, expect, AGENCY);
    const later = new Date(h.clock.now() + 31 * DAY + DAY).toISOString();
    const message = refused(expect, await call(ownerOf(h), BL.ActiveList, { at: later }), 'invalid_input', 'a period a month from now', 'at');
    mentions(expect, message, ['not'], 'the error says that period has not begun');
  },
  'billing.active.count.ac8': async ({ h, expect }) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const ending = await freshPeriod(h, expect, AGENCY);
    const end = Date.parse(ending.currentPeriodEnd ?? '');
    const within = new Date(h.clock.now()).toISOString();
    await holdsNoNumber(h, expect, 'Birch');
    expect.ok(!names(await active(h, expect)).includes('Birch'), 'nothing has made Birch active in the period that is ending');
    await h.clock.advance(end + 60_000 - h.clock.now(), { holding: ['billing'] });
    const made = (await invoices(h, expect)).length;
    await touch(h, expect, 'Birch');
    expect.equal((await invoices(h, expect)).length, made, "the Contact is added before the period's invoice is made");
    await h.clock.advance(1_000);
    expect.equal((await invoices(h, expect)).length, made + 1, "then the period's invoice is made");
    const begun = await billing(h, expect);
    expect.ok(Date.parse(begun.currentPeriodStart ?? '') >= end, `and the new period has begun (${begun.currentPeriodStart ?? ''})`);
    const birch = (await active(h, expect)).subAccounts.find((s) => s.name === 'Birch');
    expect.ok(birch !== undefined, 'Birch is listed in the new period');
    expect.ok(birch !== undefined && Date.parse(birch.firstActiveAt) >= end && birch.firstActivity.includes('contacts.create'), `made active by that Contact, after the old period ended: ${JSON.stringify(birch)}`);
    const ended = (await active(h, expect, within)).subAccounts.filter((s) => s.name === 'Birch');
    expect.equal(ended, [], 'and it is not listed for the period that ended');
  },
} satisfies Bindings;
