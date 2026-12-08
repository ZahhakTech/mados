// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { CARD, ok, payAccount, rest, usd } from './attack-payments.ts';

const ADMIN = 'Acme Admin';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function settle(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
  }
}

describe('a receipt', () => {
  it("regression: a saved card's charge still processing emails its receipt before the provider says it succeeded", async () => {
    await payAccount(h);
    const admin = rest(h, ADMIN);
    const email = `ada-${randomUUID().slice(0, 8)}@example.com`;
    const contact = ok<{ id: string }>(await admin.call('contacts.create', { firstName: 'Ada', email }), 'adding Ada');
    const card = ok<{ id: string }>(await admin.call('payments.cards.save', { contactId: contact.id, card: CARD, agreement: 'I agree to future charges.' }), 'saving her card');
    const to = () => h.fakes.email.sent.filter((m) => m.to.map((t) => t.toLowerCase()).includes(email)).length;
    h.fakes.payments.unknownNext();
    const charged = ok<{ status: string }>(await admin.call('payments.cards.charge', { paymentMethodId: card.id, amount: usd(30) }, { operationId: randomUUID() }), 'charging 30 USD');
    await settle();
    const atCall = to();
    h.fakes.payments.settleUnknown();
    await admin.call('payments.cards.list', { contactId: contact.id });
    await settle();
    await admin.call('payments.cards.list', { contactId: contact.id });
    await settle();
    expect({ status: charged.status, atCall, afterSettle: to() }).toEqual({ status: 'processing', atCall: 0, afterSettle: 1 });
  }, 5 * 60_000);
});
