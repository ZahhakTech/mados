// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { AGENCY, BAD_CARD, BILLING_TOOLS, BL, CARD_0005, CARD_1881, CARD_4242, billing, invoices, onPlan, ownerOf, passPeriod } from '../_support/billing.ts';
import { ACME_USER, OWNER } from '../_support/money.ts';
import { R, approvalOf, call, done, forbidden, loggedBy, refused } from '../_support/steps.ts';

export const uses: BindingFile['uses'] = {
  'billing.payment-method.ac1': BILLING_TOOLS,
  'billing.payment-method.ac2': BILLING_TOOLS,
  'billing.payment-method.ac3': BILLING_TOOLS,
  'billing.payment-method.ac4': [...BILLING_TOOLS, 'approvals.get'],
};

async function cardEnding(h: Parameters<typeof onPlan>[0], expect: Parameters<typeof onPlan>[1], token: string, last4: string): Promise<void> {
  await onPlan(h, expect, AGENCY);
  if ((await billing(h, expect)).card?.last4 !== last4) await done(expect, ownerOf(h), BL.PaymentMethodsSet, { token }, `the card ending ${last4} on file`);
}

export default {
  'billing.payment-method.ac1': async ({ h, expect }) => {
    await cardEnding(h, expect, CARD_4242, '4242');
    const out = await done(expect, ownerOf(h), BL.PaymentMethodsSet, { token: CARD_1881 }, 'the Owner adds a card ending 1881');
    expect.equal(out.invoice, null, 'no invoice was open');
    const card = out.billing.card;
    expect.equal([card?.last4, Object.keys(card ?? {}).sort()], ['1881', ['brand', 'expMonth', 'expYear', 'last4']], "billing shows only the new card's brand, last four digits and expiry");
    expect.ok(!JSON.stringify(await billing(h, expect)).includes(CARD_1881), 'the provider token is never shown');
    await loggedBy(h, expect, out.billing.subscriptionId ?? '', OWNER, 'the new card');
    await passPeriod(h, expect);
    const [renewal] = await invoices(h, expect);
    expect.equal([renewal?.status, renewal?.paidWith?.last4], ['paid', '1881'], 'the next renewal is charged to it');
  },
  'billing.payment-method.ac2': async ({ h, expect }) => {
    await cardEnding(h, expect, CARD_4242, '4242');
    const message = refused(expect, await call(ownerOf(h), BL.PaymentMethodsSet, { token: BAD_CARD }), 'invalid_input', 'a card the provider refuses', 'token');
    expect.ok(message.trim().length > 0, `they see the provider's reason: ${message}`);
    expect.equal((await billing(h, expect)).card?.last4, '4242', 'the card ending 4242 stays on file');
  },
  'billing.payment-method.ac3': async ({ h, expect }) => {
    await onPlan(h, expect, AGENCY);
    const before = (await billing(h, expect)).card;
    for (const d of h.as(ACME_USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, BL.PaymentMethodsSet, { token: CARD_0005 }), `over ${d.surface}`);
    expect.equal((await billing(h, expect)).card, before, 'the card is unchanged');
  },
  'billing.payment-method.ac4': async ({ h, expect }) => {
    await cardEnding(h, expect, CARD_4242, '4242');
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, BL.PaymentMethodsSet, { token: CARD_1881 }), 'the assistant replaces the card');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await billing(h, expect)).card?.last4, '4242', 'the card ending 4242 stays until someone approves');
  },
} satisfies Bindings;
