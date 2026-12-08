// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { boot, type BootOptions, type Harness } from '../../tests/src/boot.ts';
import { BILLING_TOOLS, BL, AGENCY, CARD_4242, DAY, invoices, makeClients, ownerOf, touchAll } from '../_support/billing.ts';
import { ACME_USER } from '../_support/money.ts';
import { call, done, forbidden, mentions, refused } from '../_support/steps.ts';

const SETUP = [...BILLING_TOOLS, 'clients.create', 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'billing.self-hosted.ac1': SETUP,
  'billing.self-hosted.ac2': SETUP,
  'billing.self-hosted.ac3': SETUP,
  'billing.self-hosted.ac4': SETUP,
};

async function selfHosted(fn: (s: Harness) => Promise<void>): Promise<void> {
  const options = { engine: true, billing: { off: true } } as BootOptions;
  const s = await boot(options);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
}

export default {
  'billing.self-hosted.ac1': async ({ expect }) => {
    await selfHosted(async (s) => {
      const b = await done(expect, ownerOf(s), BL.BillingGet, {}, 'the Owner opens billing');
      expect.equal(
        { enabled: b.enabled, status: b.status, plan: b.plan, trialEndsAt: b.trialEndsAt, card: b.card, openInvoiceId: b.openInvoiceId, suspended: b.suspended },
        { enabled: false, status: 'none', plan: null, trialEndsAt: null, card: null, openInvoiceId: null, suspended: false },
        'billing shows as off, with no Plan, trial, card or invoice',
      );
    });
  },
  'billing.self-hosted.ac2': async ({ expect }) => {
    await selfHosted(async (s) => {
      const made = await makeClients(s, expect, 4, 'Self hosted');
      expect.equal(made.length, 4, 'every Sub-account is created');
      await touchAll(s, expect, ['Acme', 'Birch', 'Cedar', ...made.map((m) => m.name)]);
      await s.clock.advance(61 * DAY);
      expect.equal(s.fakes.payments.sent.length, 0, 'nothing is charged');
      expect.equal((await invoices(s, expect)).length, 0, 'no invoice exists');
      const b = await done(expect, ownerOf(s), BL.BillingGet, {}, 'billing after two months');
      expect.equal([b.enabled, b.suspended], [false, false], 'Harbor is never suspended');
    });
  },
  'billing.self-hosted.ac3': async ({ expect }) => {
    await selfHosted(async (s) => {
      const message = refused(expect, await call(ownerOf(s), BL.SubscriptionStart, { planId: AGENCY, paymentMethodToken: CARD_4242 }), 'invalid_input', 'starting the Agency Plan');
      mentions(expect, message, ['billing', 'off'], 'the error says billing is off on this install');
      expect.equal(s.fakes.payments.sent.length, 0, 'nothing is charged');
    });
  },
  'billing.self-hosted.ac4': async ({ expect }) => {
    await selfHosted(async (s) => {
      for (const d of s.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, BL.BillingGet, {}), `over ${d.surface}`);
    });
  },
} satisfies Bindings;
