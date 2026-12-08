// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { checkout, code, complete, oneTime, ok, rest, said, usd, type Money } from './attack-payments.ts';
import { bootLifecycle, person, plan } from './attack-payments-lifecycle.ts';
import { STAFF_ACTIONS, asRole } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootLifecycle();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const gbp = (units: number): Money => ({ amountMicros: Math.round(units * 1_000_000), currency: 'GBP' });
const RIGHTS = { contacts: STAFF_ACTIONS, payments: STAFF_ACTIONS };
const ONLY_ASSIGNED = { rights: RIGHTS, onlyAssigned: true };
const SEES_ALL = { rights: RIGHTS, onlyAssigned: false };

interface Card {
  id: string;
  code: string;
  balance: Money;
  contactId: string | null;
}

async function issue(amount: Money, to: { contactId?: string; email?: string } = {}): Promise<Card> {
  return ok<Card>(await owner().call('payments.gift-cards.issue', { amount, ...to }), 'issuing a gift card');
}

async function balanceOf(id: string): Promise<number | null> {
  const cards = ok<{ giftCards: { id: string; balance: Money }[] }>(await owner().call('payments.gift-cards.list', { limit: 200 }), 'listing gift cards').giftCards;
  return cards.find((c) => c.id === id)?.balance.amountMicros ?? null;
}

const madeUpCode = () => `GIFT-${(randomBytes(6).toString('hex').toUpperCase().match(/.{4}/g) ?? []).join('-')}`;

const redeem = (by: () => Driver, cardCode: string, amount: Money) => by().call('payments.gift-cards.redeem', { code: cardCode, amount });

const refusal = (outcome: Outcome) => (outcome.ok ? 'ok' : JSON.stringify(outcome.error));

async function erasureCompleted(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const e = ok<{ completedAt: string | null }>(await owner().call('contacts.erasures.get', { id }), 'reading the erasure');
    if (e.completedAt !== null) return;
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the erasure of ${id} never completed`);
}

describe('a staff User redeeming a gift card at the counter', () => {
  it("regression: one whose Role does not see the card's Contact gets not found, exactly as for a code no card has, whether the amount is in the card's balance, in another currency or past its balance; the card keeps its balance and the Owner still redeems it", async () => {
    const hidden = await person(h, 'Philippa', 'Thornbury');
    const card = await issue(gbp(50), { contactId: hidden.id });
    const unknown = madeUpCode();
    const probes: [string, Money][] = [
      ['in balance', gbp(5)],
      ['another currency', usd(5)],
      ['past its balance', gbp(500)],
    ];
    const got = await asRole(h, 'Sam', ONLY_ASSIGNED, async () => {
      const out: Record<string, { real: Outcome; madeUp: Outcome }> = {};
      for (const [name, amount] of probes) out[name] = { real: await redeem(sam, card.code, amount), madeUp: await redeem(sam, unknown, amount) };
      return out;
    });
    const seen = Object.fromEntries(
      Object.entries(got).map(([name, { real, madeUp }]) => {
        const words = refusal(real);
        return [name, { code: code(real), asUnknown: words === refusal(madeUp), leaks: [card.id, hidden.id, 'GBP', '50.00', card.code.slice(-4)].filter((s) => words.includes(s)) }];
      }),
    );
    const left = await balanceOf(card.id);
    const byOwner = await redeem(owner, card.code, gbp(5));
    const words = Object.entries(got).map(([name, { real, madeUp }]) => `${name}: ${refusal(real)} / made up: ${refusal(madeUp)}`).join('\n');
    expect({ seen, left, byOwner: code(byOwner), after: await balanceOf(card.id) }, `${words}\nOwner: ${said(byOwner)}`).toEqual({
      seen: Object.fromEntries(probes.map(([name]) => [name, { code: 'not_found', asUnknown: true, leaks: [] }])),
      left: gbp(50).amountMicros,
      byOwner: 'ok',
      after: gbp(45).amountMicros,
    });
  }, 5 * 60_000);

  it("regression: one whose Role has Payments' rights alone, shown only assigned Contacts, gets not found for a card of a Contact not given them, exactly as for a code no card has, and still redeems a card of no one", async () => {
    const hidden = await person(h, 'Leopold', 'Garrick');
    const card = await issue(usd(20), { contactId: hidden.id });
    const ownerless = await issue(usd(20));
    const unknown = madeUpCode();
    const got = await asRole(h, 'Sam', { rights: { payments: STAFF_ACTIONS }, onlyAssigned: true }, async () => ({
      real: await redeem(sam, card.code, usd(5)),
      madeUp: await redeem(sam, unknown, usd(5)),
      ownerless: await redeem(sam, ownerless.code, usd(5)),
    }));
    expect(
      { real: code(got.real), asUnknown: refusal(got.real) === refusal(got.madeUp), ownerless: code(got.ownerless), left: [await balanceOf(card.id), await balanceOf(ownerless.id)] },
      `real: ${refusal(got.real)}\nmade up: ${refusal(got.madeUp)}\nno one's: ${said(got.ownerless)}`,
    ).toEqual({ real: 'not_found', asUnknown: true, ownerless: 'ok', left: [usd(20).amountMicros, usd(15).amountMicros] });
  }, 5 * 60_000);

  it("regression: one whose Role sees the card's Contact redeems it: shown only assigned Contacts, of a Contact assigned to them (beside a card of one not assigned, not found); and shown every Contact, of a Contact no one gave them", async () => {
    const given = await person(h, 'Cordelia', 'Ashdown');
    const other = await person(h, 'Barnaby', 'Quill');
    ok(await owner().call('records.owner.set', { recordId: given.id, ownerId: h.world.user('Sam').id }), 'giving Cordelia to Sam');
    const givenCard = await issue(usd(40), { contactId: given.id });
    const otherCard = await issue(usd(40), { contactId: other.id });
    const assigned = await asRole(h, 'Sam', ONLY_ASSIGNED, async () => ({ given: await redeem(sam, givenCard.code, usd(15)), other: await redeem(sam, otherCard.code, usd(15)) }));
    const everyone = await asRole(h, 'Sam', SEES_ALL, () => redeem(sam, otherCard.code, usd(10)));
    const answered = assigned.given.ok ? (assigned.given.data as Card) : null;
    expect(
      {
        assigned: { given: code(assigned.given), answers: answered === null ? null : { id: answered.id, balance: answered.balance.amountMicros, masked: answered.code !== givenCard.code }, other: code(assigned.other) },
        everyone: code(everyone),
        left: { given: await balanceOf(givenCard.id), other: await balanceOf(otherCard.id) },
      },
      `given: ${said(assigned.given)}\nother: ${said(assigned.other)}\nevery Contact: ${said(everyone)}`,
    ).toEqual({
      assigned: { given: 'ok', answers: { id: givenCard.id, balance: usd(25).amountMicros, masked: true }, other: 'not_found' },
      everyone: 'ok',
      left: { given: usd(25).amountMicros, other: usd(30).amountMicros },
    });
  }, 5 * 60_000);

  it('regression: a card issued to no Contact (to an email address, or to no one) redeems for one shown only assigned Contacts, as before', async () => {
    const toEmail = await issue(usd(30), { email: `marigold.fenwick.${randomBytes(3).toString('hex')}@example.com` });
    const toNoOne = await issue(usd(30));
    const got = await asRole(h, 'Sam', ONLY_ASSIGNED, async () => ({ toEmail: await redeem(sam, toEmail.code, usd(12)), toNoOne: await redeem(sam, toNoOne.code, usd(30)) }));
    expect(
      { contactIds: [toEmail.contactId, toNoOne.contactId], toEmail: code(got.toEmail), toNoOne: code(got.toNoOne), left: { toEmail: await balanceOf(toEmail.id), toNoOne: await balanceOf(toNoOne.id) } },
      `to an email: ${said(got.toEmail)}\nto no one: ${said(got.toNoOne)}`,
    ).toEqual({ contactIds: [null, null], toEmail: 'ok', toNoOne: 'ok', left: { toEmail: usd(18).amountMicros, toNoOne: 0 } });
  }, 5 * 60_000);

  it("regression: an erased Contact's card still redeems, for the Owner and for a User whose Role shows every Contact", async () => {
    const leaving = await person(h, 'Ambrose', 'Tremayne');
    const card = await issue(usd(60), { contactId: leaving.id });
    ok(await owner().call('contacts.erase', { id: leaving.id }), 'erasing Ambrose');
    await erasureCompleted(leaving.id);
    const byOwner = await redeem(owner, card.code, usd(20));
    const byUser = await asRole(h, 'Sam', SEES_ALL, () => redeem(sam, card.code, usd(15)));
    expect({ byOwner: code(byOwner), byUser: code(byUser), left: await balanceOf(card.id) }, `Owner: ${said(byOwner)}\nSam: ${said(byUser)}`).toEqual({ byOwner: 'ok', byUser: 'ok', left: usd(25).amountMicros });
  }, 5 * 60_000);
});

describe('a payer spending a gift card', () => {
  it("regression: a visitor paying at checkout with a card issued to a Contact (one Sam's Role does not see) spends it, as before: no Contact is asked about", async () => {
    const holder = await person(h, 'Rosamund', 'Pelham');
    const card = await issue(usd(10), { contactId: holder.id });
    const refused = await asRole(h, 'Sam', ONLY_ASSIGNED, () => redeem(sam, card.code, usd(1)));
    const soap = await plan(h, [{ amount: usd(18) }], 'Acme', 'Lavender soap bar');
    const started = await checkout(h, [{ priceId: oneTime(soap).id, quantity: 1 }]);
    const paid = await complete(h, started.id, { giftCardCode: card.code });
    expect({ sam: code(refused), payer: code(paid), left: await balanceOf(card.id) }, `Sam: ${said(refused)}\npayer: ${said(paid)}`).toEqual({ sam: 'not_found', payer: 'ok', left: 0 });
  }, 5 * 60_000);
});
