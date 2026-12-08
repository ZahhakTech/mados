// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { BRAND, CARD, OWNER, bootPayments, connect, contact, oneTime, ok, payAccount, product, rest, tokenOf, usd, visitor } from './attack-payments.ts';

const KESTREL = 'Owner of Kestrel';

let h: Harness;
beforeAll(async () => {
  h = await bootPayments();
  for (const place of ['Acme', 'Birch', 'Cedar']) await payAccount(h, place);
  await connect(h, { subAccount: 'Kestrel', who: KESTREL });
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: usd(50) }), 'the Owner tops up the Wallet');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const tag = () => randomUUID().slice(0, 8);

const unknownId = (): string => {
  const u = randomUUID();
  return `${u.slice(0, 14)}7${u.slice(15)}`;
};

const told = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);

async function until<T>(read: () => Promise<T | null>, what: string): Promise<T> {
  const end = Date.now() + 30_000;
  for (;;) {
    const found = await read();
    if (found !== null) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

interface Caller {
  who: string;
  driver: Driver;
}

async function strangers<T>(fn: (callers: Caller[], otherBrandVisitor: Driver) => Promise<T>): Promise<T> {
  const brand = ok<{ id: string }>(await rest(h, OWNER, null).call('brands.create', { name: `Moved ${tag()}` }), 'the Owner adds a second Brand of Harbor');
  const cedar = h.world.subAccount('Cedar');
  await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [cedar.id, brand.id]);
  try {
    const host = await until(async () => {
      const { rows } = await h.pools.admin.query<{ host: string }>(
        `SELECT x.host FROM identity.hosts x JOIN identity.clients c ON c.brand_id = x.brand_id AND c.host = x.host AND c.surface = 'web'
          WHERE x.brand_id = $1 AND x.kind = 'app' AND x.removed_at IS NULL LIMIT 1`,
        [brand.id],
      );
      return rows[0]?.host ?? null;
    }, "the second Brand's app host");
    const inCedar = rest(h, OWNER, 'Cedar');
    ok(await inCedar.call('payments.accounts.list', {}), "guard: the Owner works in Cedar on the second Brand's host");
    const otherBrandVisitor = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: cedar.id, token: () => Promise.resolve(null) });
    const callers: Caller[] = [
      { who: 'Owner of Harbor in Birch', driver: rest(h, OWNER, 'Birch') },
      { who: 'Lee in Birch', driver: rest(h, 'Lee', 'Birch') },
      { who: 'Owner of Kestrel in Kestrel', driver: rest(h, KESTREL, 'Kestrel') },
      { who: 'Owner of Harbor in Cedar, on another Brand', driver: inCedar },
      { who: 'Lee in Cedar, on another Brand', driver: rest(h, 'Lee', 'Cedar') },
    ];
    return await fn(callers, otherBrandVisitor);
  } finally {
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [cedar.id, cedar.brandId]);
  }
}

async function againstUnknown(callers: Caller[], tool: string, acme: Record<string, unknown>, unknown: Record<string, unknown>): Promise<{ seen: Record<string, string>; expected: Record<string, string> }> {
  const seen: Record<string, string> = {};
  const expected: Record<string, string> = {};
  for (const { who, driver } of callers) {
    const missing = await driver.call(tool, unknown);
    expect(missing.ok, `guard: ${who} calling ${tool} on an unknown id: ${told(missing)}`).toBe(false);
    expect(missing.ok || (missing.error.code === 'unauthenticated') === who.startsWith('a visitor'), `guard: ${who} calling ${tool} on an unknown id: ${told(missing)}`).toBe(true);
    seen[who] = told(await driver.call(tool, acme));
    expected[who] = told(missing);
  }
  return { seen, expected };
}

describe("a Contact's saved card, from another Sub-account, another Agency and another Brand", () => {
  it("payments.cards.list, payments.cards.remove and payments.cards.save on Acme's Contact and card: refused from Birch, Kestrel and another Brand as an unknown id; it takes no name", async () => {
    const c = await contact(h);
    const card = ok<{ id: string; last4: string }>(await rest(h).call('payments.cards.save', { contactId: c.id, card: CARD, agreement: 'I agree to future charges.' }), 'the Owner saves a card on the Contact');
    const agreement = 'I agree to future charges.';
    const result = await strangers(async (callers) => ({
      list: await againstUnknown(callers, 'payments.cards.list', { contactId: c.id }, { contactId: unknownId() }),
      remove: await againstUnknown(callers, 'payments.cards.remove', { id: card.id }, { id: unknownId() }),
      save: await againstUnknown(callers, 'payments.cards.save', { contactId: c.id, card: CARD, agreement }, { contactId: unknownId(), card: CARD, agreement }),
    }));
    expect(result.list.seen, "payments.cards.list naming Acme's Contact").toEqual(result.list.expected);
    expect(result.remove.seen, "payments.cards.remove naming Acme's card").toEqual(result.remove.expected);
    expect(result.save.seen, "payments.cards.save naming Acme's Contact").toEqual(result.save.expected);
    const { rows } = await h.pools.admin.query<{ id: string; sub: string; removed: boolean }>(
      'SELECT id::text, sub_account_id::text AS sub, removed_at IS NOT NULL AS removed FROM payments.cards WHERE contact_id = $1 ORDER BY created_at',
      [c.id],
    );
    expect(rows, "the Contact's cards in the database").toEqual([{ id: card.id, sub: h.world.subAccount('Acme').id, removed: false }]);
    const listed = ok<{ cards: { id: string }[] }>(await rest(h).call('payments.cards.list', { contactId: c.id }), 'the Owner lists the cards');
    expect(listed.cards.map((x) => x.id), 'the cards the Owner reads back').toEqual([card.id]);
  }, 300_000);
});

describe('a payment link, from another Sub-account, another Agency and another Brand', () => {
  it("payments.links.update on Acme's link: refused from Birch, Kestrel and another Brand as an unknown id, and naming Birch's price from Acme as an unknown price; it takes no name", async () => {
    const p = await product(h);
    const priceId = oneTime(p).id;
    const link = ok<{ id: string; url: string; active: boolean }>(await rest(h).call('payments.links.create', { items: [{ priceId, quantity: 1 }] }), 'the Owner makes a payment link');
    const before = await h.pools.admin.query<{ active: boolean; items: unknown; version: number }>('SELECT active, items, version FROM payments.links WHERE id = $1', [link.id]);
    const result = await strangers(async (callers) => ({
      off: await againstUnknown(callers, 'payments.links.update', { id: link.id, active: false }, { id: unknownId(), active: false }),
      items: await againstUnknown(callers, 'payments.links.update', { id: link.id, items: [{ priceId, quantity: 3 }] }, { id: unknownId(), items: [{ priceId, quantity: 3 }] }),
    }));
    expect(result.off.seen, "switching Acme's link off").toEqual(result.off.expected);
    expect(result.items.seen, "changing Acme's link's items").toEqual(result.items.expected);
    const birchPrice = oneTime(await product(h, { subAccount: 'Birch' })).id;
    const acme = rest(h);
    const withBirch = told(await acme.call('payments.links.update', { id: link.id, items: [{ priceId: birchPrice, quantity: 1 }] }));
    const withUnknown = told(await acme.call('payments.links.update', { id: link.id, items: [{ priceId: unknownId(), quantity: 1 }] }));
    expect(withUnknown.startsWith('ok'), `guard: an unknown price on the link is refused: ${withUnknown}`).toBe(false);
    expect(withBirch, "Acme's link naming Birch's price").toBe(withUnknown);
    const after = await h.pools.admin.query<{ active: boolean; items: unknown; version: number }>('SELECT active, items, version FROM payments.links WHERE id = $1', [link.id]);
    expect(after.rows, 'the link in the database').toEqual(before.rows);
  }, 300_000);
});

describe('a checkout, from another Sub-account, another Agency and another Brand, and from their public hosts', () => {
  async function acmeCheckout(): Promise<{ id: string; linkId: string }> {
    const p = await product(h);
    const link = ok<{ id: string; url: string }>(await rest(h).call('payments.links.create', { items: [{ priceId: oneTime(p).id, quantity: 1 }] }), 'the Owner makes a payment link');
    const co = ok<{ id: string; status: string }>(
      await visitor(h).call('payments.checkouts.create', { linkToken: tokenOf(link.url), customer: { email: `buyer-${tag()}@example.com` } }),
      'a visitor starts a checkout on the link',
    );
    return { id: co.id, linkId: link.id };
  }

  const state = async (id: string) =>
    (
      await h.pools.admin.query<{ status: string; sub: string; orders: number }>(
        `SELECT c.status, c.sub_account_id::text AS sub, (SELECT count(*)::int FROM payments.orders o WHERE o.checkout_id = c.id) AS orders FROM payments.checkouts c WHERE c.id = $1`,
        [id],
      )
    ).rows[0] ?? null;

  it("payments.checkouts.complete on Acme's checkout: refused from Birch, Kestrel and another Brand, as staff and as a visitor on Kestrel's and the other Brand's hosts, as an unknown id; it takes no name", async () => {
    const co = await acmeCheckout();
    const charges = h.fakes.payments.sent.length;
    const result = await strangers(async (callers, otherBrandVisitor) => {
      const all: Caller[] = [
        ...callers,
        { who: "a visitor on Kestrel's host", driver: h.anonymous('Kestrel', 'Kestrel').driver('rest') },
        { who: "a visitor on the other Brand's host", driver: otherBrandVisitor },
      ];
      return againstUnknown(all, 'payments.checkouts.complete', { id: co.id, card: CARD }, { id: unknownId(), card: CARD });
    });
    expect(result.seen, "paying Acme's checkout").toEqual(result.expected);
    expect({ charges: h.fakes.payments.sent.length - charges, checkout: await state(co.id) }, 'what changed').toEqual({
      charges: 0,
      checkout: { status: 'open', sub: h.world.subAccount('Acme').id, orders: 0 },
    });
  }, 300_000);

  it("payments.checkouts.complete on Harbor Digital's host naming Birch: Acme's checkout is paid in Acme, on Acme's Payment account, and nothing lands in Birch", async () => {
    const co = await acmeCheckout();
    const birch = h.world.subAccount('Birch').id;
    const birchPayments = async () => (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM payments.payments WHERE sub_account_id = $1', [birch])).rows[0]?.n ?? 0;
    const before = await birchPayments();
    const paid = await h.anonymous(BRAND, 'Birch').driver('rest').call('payments.checkouts.complete', { id: co.id, card: CARD });
    const acmeAccount = (await payAccount(h, 'Acme')).id;
    const payment = paid.ok ? (paid.data as { payment: { paymentAccountId: string | null } | null }).payment : null;
    expect(
      { paid: paid.ok, on: payment?.paymentAccountId ?? null, checkout: await state(co.id), birch: (await birchPayments()) - before },
      `paying from Birch's page: ${told(paid)}`,
    ).toEqual({ paid: true, on: acmeAccount, checkout: { status: 'paid', sub: h.world.subAccount('Acme').id, orders: 1 }, birch: 0 });
  }, 300_000);
});

describe('a Wallet reservation, from another Sub-account, another Agency and another Brand', () => {
  it("wallet.reservations.get on the reservation of an email Acme sent: refused from Birch, Kestrel and another Brand, in a Sub-account and at Account scope, as an unknown id; it takes no name", async () => {
    const acme = h.world.subAccount('Acme').id;
    const held = async () => (await h.pools.admin.query<{ id: string }>("SELECT id::text FROM wallet.reservation WHERE sub_account_id = $1 AND item = 'email.out'", [acme])).rows.map((r) => r.id);
    const before = new Set(await held());
    ok(await rest(h).call('email.send', { to: `reader-${tag()}@example.com`, subject: 'Your receipt', text: 'Thank you.', purpose: 'informational:receipts' }), 'the Owner emails from Acme');
    const id = (await held()).find((x) => !before.has(x));
    expect(id, "guard: the email's reservation").toBeDefined();
    const reservationId = id ?? '';
    ok(await rest(h).call('wallet.reservations.get', { id: reservationId }), 'the Owner reads the reservation in Acme');
    ok(await rest(h, OWNER, null).call('wallet.reservations.get', { id: reservationId }), 'the Owner reads the reservation at Account scope');
    const result = await strangers((callers) =>
      againstUnknown(
        [...callers, { who: 'Lee at Account scope (Birch and Cedar)', driver: rest(h, 'Lee', null) }, { who: 'Owner of Kestrel at Account scope', driver: rest(h, KESTREL, null) }],
        'wallet.reservations.get',
        { id: reservationId },
        { id: unknownId() },
      ),
    );
    expect(result.seen, "reading Acme's reservation").toEqual(result.expected);
  }, 300_000);
});
