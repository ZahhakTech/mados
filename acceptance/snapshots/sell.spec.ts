// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as A from '../contracts/account.ts';
import * as B from '../contracts/brands.ts';
import * as Pay from '../contracts/payments.ts';
import { HARBOR_ADMIN, JUNIPER_OWNER, account, as, lacking, listedForApproval, waits } from '../_support/platform.ts';
import { connectAccountPayments, harborPay } from '../_support/account.ts';
import { deliver, usd } from '../_support/money.ts';
import { N, SETUP_TOOLS, dental } from '../_support/setup.ts';
import { call, done, forbidden, mentions, poll, refused, withRole } from '../_support/steps.ts';

const FORTY_NINE = usd(49);
const PAY = ['payments.accounts.connect', 'payments.events.receive', 'brands.payment-account.set'];
const SETUP = [...SETUP_TOOLS, 'snapshots.create'];

async function forSale(h: Harness, expect: Expect) {
  await harborPay(h, expect);
  const snap = await dental(h, expect);
  return done(expect, account(h), N.ShareLinkCreate, { id: snap.id, price: FORTY_NINE }, "selling 'Dental starter' for 49 US dollars");
}

const juniperHas = async (h: Harness, expect: Expect) =>
  (await done(expect, account(h, JUNIPER_OWNER), N.SnapshotList, {}, "Juniper's Snapshots")).snapshots.filter((s) => s.name === 'Dental starter').length;

export const uses: BindingFile['uses'] = {
  'snapshots.sell.ac1': [...SETUP, ...PAY, 'snapshots.list', 'revenue.get'],
  'snapshots.sell.ac2': [...SETUP, ...PAY, 'snapshots.list'],
  'snapshots.sell.ac3': SETUP,
  'snapshots.sell.ac4': [...SETUP, ...PAY, 'payments.accounts.disconnect'],
  'snapshots.sell.ac5': [...SETUP, ...PAY, 'snapshots.list'],
  'snapshots.sell.ac6': [...SETUP, ...PAY, 'approvals.list'],
};

export default {
  'snapshots.sell.ac4': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    const id = await harborPay(h, expect);
    await done(expect, account(h), Pay.AccountsDisconnect, { id }, "disconnecting Harbor's Payment account");
    try {
      const text = refused(expect, await call(account(h), N.ShareLinkCreate, { id: snap.id, price: FORTY_NINE }), 'invalid_input', 'pricing with no working Payment account', 'price');
      mentions(expect, text, ['Payment account'], 'naming the missing Payment account');
    } finally {
      const fresh = await connectAccountPayments(h, expect);
      await done(expect, account(h), B.PaymentAccountSet, { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: fresh.id }, "'Harbor Digital' sells through a new Payment account");
    }
  },

  'snapshots.sell.ac3': async ({ h, expect }) => {
    const snap = await dental(h, expect);
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['manage-settings']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.ShareLinkCreate, { id: snap.id, price: FORTY_NINE }), 'setting a price without manage settings');
    });
  },

  'snapshots.sell.ac1': async ({ h, expect }) => {
    const sale = await forSale(h, expect);
    const bought = await done(expect, account(h, JUNIPER_OWNER), N.SnapshotPurchase, { token: sale.token, card: Pay.FAKE_CARD }, 'paying with the success card');
    expect.ok(bought.status === 'paid' || bought.status === 'pending', `the payment is taken (${bought.status})`);
    expect.ok(bought.paymentId !== null, "the provider's payment is named");
    const told = await deliver(h, await harborPay(h, expect), { type: 'payment.succeeded', data: { paymentId: bought.paymentId, amountMicros: FORTY_NINE.amountMicros, currency: FORTY_NINE.currency } });
    expect.ok(told.ok, `the provider reports the payment: ${JSON.stringify(told)}`);
    await poll(async () => ((await juniperHas(h, expect)) >= 1 ? true : null), "Juniper's Snapshots listing 'Dental starter'");
    const revenue = await done(expect, account(h), A.RevenueGet, { month: new Date().toISOString().slice(0, 7) }, "Harbor's revenue");
    expect.ok(JSON.stringify(revenue).includes(String(FORTY_NINE.amountMicros)), "the sale shows in Harbor's revenue");
  },

  'snapshots.sell.ac2': async ({ h, expect }) => {
    const sale = await forSale(h, expect);
    const before = await juniperHas(h, expect);
    refused(expect, await call(account(h, JUNIPER_OWNER), N.SnapshotPurchase, { token: sale.token, card: Pay.FAKE_CARD_DECLINED }), 'invalid_input', 'paying with a declined card', 'card');
    expect.equal(await juniperHas(h, expect), before, 'nothing is imported');
    expect.done(await call(account(h, JUNIPER_OWNER), N.SnapshotPurchase, { token: sale.token, card: Pay.FAKE_CARD }), 'they can try again');
  },

  'snapshots.sell.ac5': async ({ h, expect }) => {
    const sale = await forSale(h, expect);
    const before = await juniperHas(h, expect);
    const charges = h.fakes.payments.sent.length;
    h.fakes.payments.unknownNext();
    const bought = await call(account(h, JUNIPER_OWNER), N.SnapshotPurchase, { token: sale.token, card: Pay.FAKE_CARD });
    expect.equal([...h.fakes.payments.unknown].length, 1, `the fake provider holds one payment of unknown outcome (the purchase answered ${JSON.stringify(bought)})`);
    expect.equal(await juniperHas(h, expect), before, 'nothing is imported while the outcome is unknown');
    expect.equal(await juniperHas(h, expect), before, 'nothing is imported meanwhile, however often the platform looks');
    h.fakes.payments.settleUnknown();
    await poll(async () => ((await juniperHas(h, expect)) > before ? true : null), "Juniper's Snapshots listing 'Dental starter' once the payment succeeds");
    expect.equal(await juniperHas(h, expect), before + 1, 'one copy is imported');
    expect.equal(h.fakes.payments.sent.length, charges + 1, 'and Juniper paid once');
  },

  'snapshots.sell.ac6': async ({ h, expect }) => {
    const sale = await forSale(h, expect);
    const charges = h.fakes.payments.sent.length;
    const assistant = h.assistant(JUNIPER_OWNER, { subAccount: null, spendingLeftMicros: usd(20).amountMicros });
    const id = waits(expect, await call(assistant.driver('mcp'), N.SnapshotPurchase, { token: sale.token, card: Pay.FAKE_CARD }), 'the assistant buying the Snapshot');
    await listedForApproval(h, expect, id, JUNIPER_OWNER, null);
    expect.equal(h.fakes.payments.sent.length, charges, 'no payment is taken');
  },
} satisfies Bindings;
