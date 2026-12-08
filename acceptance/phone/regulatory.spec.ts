// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { USER, without } from '../_support/messaging.ts';
import { P, fund } from '../_support/phone.ts';
import { ADMIN, BIRCH_ADMIN, PDF, call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';

const UK_ADDRESS = { lines: ['10 Fleet Street'], city: 'London', region: null, postalCode: 'EC4Y 1AA', country: 'GB' };
const DOCS = [{ kind: 'proof-of-address', fileName: 'utility-bill.pdf', contentType: 'application/pdf', contentBase64: PDF }];

async function submit(h: Harness, expect: Expect, subAccount = 'Acme') {
  const who = subAccount === 'Acme' ? ADMIN : `${subAccount} Admin`;
  return done(expect, rest(h, who, subAccount), P.BundleCreate, { country: 'GB', numberType: 'local', businessName: `${subAccount} Ltd`, address: UK_ADDRESS, documents: DOCS }, `submitting ${subAccount}'s UK bundle`);
}

function ukNumber(h: Harness, n: string): string {
  fake(h, 'carrier').offer([{ number: n, country: 'GB', type: 'local', abilities: ['sms', 'voice'] }]);
  return n;
}

export const uses: BindingFile['uses'] = {
  'phone.number.regulatory.ac1': ['wallet.topups.create', 'phone-numbers.buy'],
  'phone.number.regulatory.ac5': ['wallet.topups.create', 'phone-numbers.buy'],
};

export default {
  'phone.number.regulatory.ac1': async ({ h, expect }) => {
    const bundle = await submit(h, expect);
    expect.equal(bundle.status, 'in-review', 'it shows as in review');
    await fake(h, 'carrier').decide('regulatory-bundle', 'approved', { subject: 'Acme Ltd' });
    expect.equal((await done(expect, rest(h, ADMIN), P.BundleGet, { id: bundle.id }, 'reading the bundle')).status, 'approved', 'then approved when the fake carrier approves it');
    await fund(h, expect);
    const n = ukNumber(h, '+442079460002');
    const bought = await done(expect, rest(h, ADMIN), P.NumberBuy, { number: n, bundleId: bundle.id }, 'buying a UK local number with the bundle');
    expect.equal(bought.country, 'GB', 'UK local numbers can be bought');
  },
  'phone.number.regulatory.ac2': async ({ h, expect }) => {
    const message = refused(
      expect,
      await call(rest(h, ADMIN), P.BundleCreate, { country: 'GB', numberType: 'local', businessName: 'Acme Ltd', documents: DOCS }),
      'invalid_input',
      'a UK bundle without an address',
      'address',
    );
    mentions(expect, message, ['address'], 'the error names the missing address');
  },
  'phone.number.regulatory.ac3': async ({ h, expect }) => {
    const bundle = await submit(h, expect);
    await fake(h, 'carrier').decide('regulatory-bundle', 'rejected', { reason: 'The proof of address is unreadable.', field: 'documents', subject: 'Acme Ltd' });
    const opened = await done(expect, rest(h, ADMIN), P.BundleGet, { id: bundle.id }, 'opening the bundle');
    expect.ok(opened.status === 'rejected' && /unreadable/i.test(opened.rejectionReason ?? ''), 'it shows as rejected with the reason');
    const again = await done(expect, rest(h, ADMIN), P.BundleUpdate, { id: bundle.id, documents: [{ ...DOCS[0], fileName: 'clear-bill.pdf' } as (typeof DOCS)[number]] }, 'replacing the document and resubmitting');
    expect.equal(again.status, 'in-review', 'the bundle is back in review');
  },
  'phone.number.regulatory.ac4': async ({ h, expect }) => {
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.BundleCreate, { country: 'GB', numberType: 'local', businessName: 'Acme Ltd', address: UK_ADDRESS, documents: DOCS }), 'submitting a bundle without manage settings');
    });
  },
  'phone.number.regulatory.ac5': async ({ h, expect }) => {
    const bundle = await submit(h, expect);
    await fake(h, 'carrier').decide('regulatory-bundle', 'approved', { subject: 'Acme Ltd' });
    await fund(h, expect);
    const n = ukNumber(h, '+442079460003');
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), P.NumberBuy, { number: n, bundleId: bundle.id }), 'not_found', "the Admin of Birch buys a UK number with Acme's bundle");
  },
} satisfies Bindings;
