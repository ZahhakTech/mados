// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ACME_USER, usd } from '../_support/money.ts';
import { CARD_TOOLS, P, TYPED_CARD, addCardOnPage, holds, issuedInvoices, passDays, paymentAccount, readInvoice, rowsHolding, savedCard, weeklySchedule, withPayLink, withPaymentsRights } from '../_support/payments.ts';
import { R, ada, approvalOf, call, done, forbidden, loggedBy, poll, refused, rest, ident } from '../_support/steps.ts';

const CARD_LINK = 'payments.card-links.create';

async function saveCardLink(h: Harness, expect: Expect, contactId: string): Promise<string> {
  const made = expect.done<{ url: string }>(await rest(h, ACME_USER).call(CARD_LINK, { contactId }), `Acme's staff make Ada a link to save her card (${CARD_LINK})`);
  return made.url;
}

const CARDS_READ = 'payments.cards.list';

async function savedThroughLink(h: Harness, expect: Expect, what: string) {
  const a = await ada(h, expect);
  await paymentAccount(h, expect);
  return { contactId: a.id, ...(await addCardOnPage(h, expect, await saveCardLink(h, expect, a.id), what)) };
}

export const uses: BindingFile['uses'] = {
  'payments.charge.saved-method.ac2': [...CARD_TOOLS, 'conversations.send'],
  'payments.charge.saved-method.ac3': CARD_TOOLS,
  'payments.charge.saved-method.ac4': CARD_TOOLS,
  'payments.charge.saved-method.ac5': [...CARD_TOOLS, 'approvals.get'],
  'payments.charge.saved-method.ac1': [...CARD_TOOLS, CARD_LINK],
  'payments.charge.saved-method.ac6': [...CARD_TOOLS, CARD_LINK],
  'payments.charge.saved-method.ac7': [...CARD_TOOLS, 'payments.cards.remove', 'payments.products.create', 'payments.invoices.schedules.create', 'payments.invoices.schedules.update', 'payments.invoices.pdf'],
};


export default {
  'payments.charge.saved-method.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const schedule = await weeklySchedule(h, expect, a.id, { paymentMethodId: card.id });
    await done(expect, rest(h, ACME_USER), P.CardRemove, { id: card.id }, 'removing her card');
    const charges = h.fakes.payments.sent.length;
    const mails = h.fakes.email.sent.length;
    await passDays(h, 2);
    const [id] = await issuedInvoices(h, expect, schedule.id, 1, 'the next invoice to be issued');
    const invoice = await readInvoice(h, expect, id ?? '');
    expect.equal(h.fakes.payments.sent.length, charges, 'nothing is charged');
    const to = a.email ?? '';
    await poll(async () => (withPayLink(h, mails, to, invoice).length > 0 ? true : null), 'the link to pay, sent to Ada', 15_000).catch(() => undefined);
    expect.ok(withPayLink(h, mails, to, invoice).length > 0, 'and Ada is sent the link to pay');
  },
  'payments.charge.saved-method.ac1': async ({ h, expect }) => {
    const started = h.clock.now();
    const { contactId, agreement } = await savedThroughLink(h, expect, 'Ada saves a test card and agrees to future charges');
    const read = await rest(h, ACME_USER).call(CARDS_READ, { contactId });
    const cards = expect.done<{ cards: { brand: string; last4: string; expMonth: number; expYear: number; agreement: { text: string; at: string } }[] }>(read, `Ada's record shows her saved cards (${CARDS_READ})`).cards;
    const card = cards.at(-1);
    expect.ok(card !== undefined && card.brand.length > 0 && card.last4 === TYPED_CARD.number.slice(-4) && card.expYear === 2034, `Ada's record shows the card's brand, last four digits and expiry: ${JSON.stringify(card)}`);
    expect.equal(card?.agreement.text, agreement, 'and her agreement with its wording');
    expect.ok(Date.parse(card?.agreement.at ?? '') >= started - 60_000, 'and its time');
  },
  'payments.charge.saved-method.ac6': async ({ h, expect }) => {
    const { sent } = await savedThroughLink(h, expect, 'Ada saves a card');
    for (const r of sent) {
      expect.ok(!r.body.includes(TYPED_CARD.number) && !holds(r.body, TYPED_CARD.code), `no request to our servers holds the card number or security code: ${r.url}`);
    }
    expect.equal(await rowsHolding(h, TYPED_CARD.number), [], 'no row of ours holds the card number');
    expect.ok(!JSON.stringify(h.unexpectedErrors).includes(TYPED_CARD.number) && !JSON.stringify(h.refusals).includes(TYPED_CARD.number), 'and no log of ours');
  },
  'payments.charge.saved-method.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    expect.ok(/^\d{4}$/.test(card.last4) && card.brand.length > 0 && card.expYear > 2000, 'staff see only the brand, last four digits and expiry');
    expect.ok(card.agreement.text.length > 0, 'with the agreement to future charges');
    const before = h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length;
    const payment = await done(expect, rest(h, ACME_USER), P.CardCharge, { paymentMethodId: card.id, amount: usd(25), description: 'Agreed monthly service' }, 'charging the card');
    expect.equal([payment.status, payment.paymentAccountId, payment.amount.amountMicros], ['succeeded', card.paymentAccountId, 25_000_000], 'the payment succeeds on the account holding the card');
    expect.ok(h.fakes.email.sent.filter((m) => m.to.includes(ident(h, 'ada@example.com'))).length > before, 'Ada gets a receipt');
    await loggedBy(h, expect, payment.id, ACME_USER, 'the charge');
  },
  'payments.charge.saved-method.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const before = h.fakes.payments.sent.length;
    await withPaymentsRights(h, ['view'], async () => {
      for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, P.CardCharge, { paymentMethodId: card.id, amount: usd(25), description: 'Agreed' }), `over ${d.surface}`);
    });
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged');
  },
  'payments.charge.saved-method.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const before = h.fakes.payments.sent.length;
    h.fakes.payments.failNext({ code: 'expired_card', message: 'Your card has expired.' });
    const message = refused(expect, await call(rest(h, ACME_USER), P.CardCharge, { paymentMethodId: card.id, amount: usd(25), description: 'Agreed' }), 'invalid_input', 'charging the expired card', 'paymentMethodId');
    expect.ok(message.toLowerCase().includes('expired'), `refused with the provider's reason: ${message}`);
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged');
  },
  'payments.charge.saved-method.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const before = h.fakes.payments.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1_000_000 }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, P.CardCharge, { paymentMethodId: card.id, amount: usd(25), description: 'Agreed' }), 'the assistant charges 25 USD on a 1 USD cap');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged until someone approves');
  },
} satisfies Bindings;
