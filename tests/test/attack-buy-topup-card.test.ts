// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { OWNER, code, deliver, ok, rest, said, usd, type Money } from './attack-payments.ts';
import { asRole } from './attack-records.ts';

const KESTREL = 'Owner of Kestrel';
const WAIT = 30_000;
const LONG = 5 * 60_000;
const VISA = 'fake_pm_visa_4242_12_2034';
const MASTERCARD = 'fake_pm_mastercard_4444_11_2033';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let h: Harness;
let kestrelPay = '';
let harborPay = '';
const early: { sellingUnready: string; fieldsNoBrandAccount: unknown; cardNoBrandAccount: string } = { sellingUnready: '', fieldsNoBrandAccount: undefined, cardNoBrandAccount: '' };

const harbor = (): Driver => rest(h, OWNER, null);
const kestrel = (): Driver => rest(h, KESTREL, null);
const acme = (who = 'Acme Owner'): Driver => rest(h, who, 'Acme');
const sub = (name: string): string => h.world.subAccount(name).id;
const harborId = (): string => h.world.account('Harbor').id;
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await h.clock.advance(0);
};
const READY = { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } } as const;

interface Shared {
  snapshotName: string;
  accountName: string;
  price: Money | null;
  protected: boolean;
  status: string;
  purchase: string | null;
  fieldsUrl: string | null;
}
interface Bought {
  status: string;
  paymentId: string | null;
  snapshot: { id: string; name: string } | null;
  check?: { url: string };
}
interface Card {
  subAccountId: string;
  paymentAccountId: string | null;
  card: { brand: string; last4: string; expMonth: number; expYear: number } | null;
  check?: { url: string };
}

async function priced(price: Money, extra: Record<string, unknown> = {}): Promise<{ token: string; name: string }> {
  const name = `Clinic starter ${randomUUID().slice(0, 8)}`;
  const snap = ok<{ id: string }>(await kestrel().call('snapshots.create', { name, fromSubAccountId: sub('Kestrel'), items: [{ kind: 'pipeline', all: true }] }), "Kestrel's Snapshot");
  const link = ok<{ token: string }>(await kestrel().call('snapshots.share-links.create', { id: snap.id, price, ...extra }), 'selling it by link');
  return { token: link.token, name };
}

const buy = (token: string, card: string, operationId: string = randomUUID(), d: Driver = harbor()): Promise<Outcome> => d.call('snapshots.purchase', { token, card }, { operationId });
const offer = async (token: string, d: Driver = harbor()): Promise<Shared> => ok<Shared>(await d.call('snapshots.shared.get', { token }), 'reading what the link offers');

const salesSince = (mark: number): string[] =>
  h.fakes.payments.sent
    .slice(mark)
    .filter((c) => c.idempotencyKey?.includes('account-sale:'))
    .map((c) => `${c.amountMicros} ${c.currency}`);

async function owned(name: string): Promise<{ id: string; source: { kind: string; name: string | null } }[]> {
  const list = ok<{ snapshots: { id: string; name: string; deletedAt: string | null; source: { kind: string; name: string | null } }[] }>(await harbor().call('snapshots.list', {}), "Harbor's Snapshots");
  return list.snapshots.filter((s) => s.name === name && s.deletedAt === null);
}

async function purchases(token: string): Promise<{ status: string; paymentId: string | null }[]> {
  const { rows } = await h.pools.admin.query<{ status: string; payment_id: string | null }>('SELECT status, payment_id FROM snapshot_purchases WHERE link_token = $1 AND account_id = $2 ORDER BY created_at, id', [token, harborId()]);
  return rows.map((r) => ({ status: r.status, paymentId: r.payment_id }));
}

const paid = (paymentId: string, price: Money): Promise<Outcome> => deliver(h, kestrelPay, { type: 'payment.succeeded', data: { paymentId, amountMicros: price.amountMicros, currency: price.currency } });

async function ownedSoon(name: string, n: number, ms = 20_000): Promise<number> {
  const end = Date.now() + ms;
  for (;;) {
    await settle();
    const now = (await owned(name)).length;
    if (now === n || Date.now() > end) return now;
    await sleep(250);
  }
}

async function newClient(): Promise<string> {
  const id = ok<{ id: string }>(await harbor().call('clients.create', { name: `Dune Dental ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' }), 'a new client of Harbor').id;
  ok(await harbor().call('rebilling.set', { target: { subAccountId: id }, item: 'texts', rebill: true, markupBps: 20_000, currency: 'USD' }), 'Harbor rebills it');
  return id;
}

const cardOf = async (subAccountId: string, d: Driver = harbor()): Promise<Card> => ok<Card>(await d.call('wallet.billing-card.get', { subAccountId }), 'reading the card on file');
const shown = (card: Card): string => (card.card ? `${card.card.brand} ${card.card.last4} ${card.card.expMonth}/${card.card.expYear}` : 'none');

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });

  kestrelPay = ok<{ account: { id: string } }>(await kestrel().call('payments.accounts.connect', { provider: 'fake' }), "connecting Kestrel's Payment account").account.id;
  const snap = ok<{ id: string }>(await kestrel().call('snapshots.create', { name: `Unready ${randomUUID().slice(0, 6)}`, fromSubAccountId: sub('Kestrel'), items: [{ kind: 'pipeline', all: true }] }), "Kestrel's first Snapshot");
  early.sellingUnready = code(await kestrel().call('snapshots.share-links.create', { id: snap.id, price: usd(5) }));
  ok(await deliver(h, kestrelPay, READY), "Kestrel's account ready");

  harborPay = ok<{ account: { id: string } }>(await harbor().call('payments.accounts.connect', { provider: 'fake' }), "connecting Harbor's Payment account").account.id;
  ok(await deliver(h, harborPay, READY), "Harbor's account ready");
  const fields = await harbor().call('payments.card-fields.get', { subAccountId: sub('Acme') });
  early.fieldsNoBrandAccount = fields.ok ? (fields.data as { url: string | null }).url : code(fields);
  early.cardNoBrandAccount = said(await harbor().call('wallet.billing-card.set', { subAccountId: sub('Acme'), token: VISA }));
  ok(await harbor().call('brands.payment-account.set', { brandId: h.world.brand('Harbor Digital').id, paymentAccountId: harborPay }), 'Harbor Digital sells through it');
  for (const item of ['texts', 'ai']) ok(await harbor().call('rebilling.set', { target: { subAccountId: sub('Acme') }, item, rebill: true, markupBps: 20_000, currency: 'USD' }), `Harbor rebills Acme for ${item}`);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe("payments.card-fields.get: whose Payment account's fields open", () => {
  it("answers a Sub-account's fields only once its Brand sells through a Payment account, and nothing but a url", async () => {
    expect(early.fieldsNoBrandAccount, "before Harbor Digital sold through an account, though Harbor had one ready: no fields, never Harbor's default account's").toBeNull();
    expect(early.cardNoBrandAccount, 'and no card is saved there').toMatch(/^\{"code":"invalid_input"/);
    const answer = ok<Record<string, unknown>>(await harbor().call('payments.card-fields.get', { subAccountId: sub('Acme') }), "Acme's card fields");
    expect(Object.keys(answer), 'the answer holds a url alone').toEqual(['url']);
    const url = String(answer['url']);
    const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM payments.accounts');
    const page = url.startsWith('data:') ? Buffer.from(url.slice(url.indexOf(',') + 1), 'base64').toString('utf8') : url;
    const told = rows.filter((r) => page.includes(r.id)).map((r) => r.id);
    expect({ accounts: rows.length > 1, url: url.length > 0, told, secret: /secret|sk_(test|live)|whsec/i.test(page) }, 'no Payment account id of ours and no secret in the page').toEqual({ accounts: true, url: true, told: [], secret: false });
  });

  it("refuses a seller Account named by the caller, whoever asks: another Account's fields open only through a share link", async () => {
    const kestrelId = h.world.account('Kestrel').id;
    const asked = {
      'Harbor naming Kestrel': code(await harbor().call('payments.card-fields.get', { sellerAccountId: kestrelId })),
      'Kestrel naming Harbor': code(await kestrel().call('payments.card-fields.get', { sellerAccountId: harborId() })),
      'Harbor naming itself': code(await harbor().call('payments.card-fields.get', { sellerAccountId: harborId() })),
      'inside Acme': code(await acme().call('payments.card-fields.get', { sellerAccountId: kestrelId })),
      both: code(await harbor().call('payments.card-fields.get', { sellerAccountId: kestrelId, subAccountId: sub('Acme') })),
      neither: code(await harbor().call('payments.card-fields.get', {})),
    };
    expect(asked).toEqual({ 'Harbor naming Kestrel': 'forbidden', 'Kestrel naming Harbor': 'forbidden', 'Harbor naming itself': 'forbidden', 'inside Acme': 'forbidden', both: 'invalid_input', neither: 'invalid_input' });
  });

  it("answers only those who reach the Sub-account and may view Payments: not another Account, not another Sub-account's staff, not a Role without the right", async () => {
    const url = (o: Outcome): string => (o.ok ? ((o.data as { url: string | null }).url === null ? 'no fields' : 'fields') : code(o));
    const asked: Record<string, string> = {
      "Harbor's Owner, for Acme": url(await harbor().call('payments.card-fields.get', { subAccountId: sub('Acme') })),
      "Acme's Owner, for Acme": url(await acme().call('payments.card-fields.get', { subAccountId: sub('Acme') })),
      "Acme's Owner, for Birch": url(await acme().call('payments.card-fields.get', { subAccountId: sub('Birch') })),
      "Kestrel's Owner, for Acme": url(await kestrel().call('payments.card-fields.get', { subAccountId: sub('Acme') })),
      'an id that never was': url(await harbor().call('payments.card-fields.get', { subAccountId: randomUUID() })),
    };
    await asRole(h, 'Lee', { rights: { payments: ['view'], billing: ['view'] } }, async () => {
      asked['Lee with Payments view, for Birch'] = url(await rest(h, 'Lee', null).call('payments.card-fields.get', { subAccountId: sub('Birch') }));
      asked['Lee with Payments view, for Acme'] = url(await rest(h, 'Lee', null).call('payments.card-fields.get', { subAccountId: sub('Acme') }));
    });
    await asRole(h, 'Lee', { rights: { contacts: ['view'] } }, async () => {
      asked['Lee without Payments, for Birch'] = url(await rest(h, 'Lee', null).call('payments.card-fields.get', { subAccountId: sub('Birch') }));
    });
    expect(asked).toEqual({
      "Harbor's Owner, for Acme": 'fields',
      "Acme's Owner, for Acme": 'fields',
      "Acme's Owner, for Birch": 'not_found',
      "Kestrel's Owner, for Acme": 'not_found',
      'an id that never was': 'not_found',
      'Lee with Payments view, for Birch': 'fields',
      'Lee with Payments view, for Acme': 'not_found',
      'Lee without Payments, for Birch': 'forbidden',
    });
  });
});

describe('buying a Snapshot sold by link: the tools', () => {
  it('a price needs a Payment account that takes payments', () => {
    expect(early.sellingUnready, 'pricing a link while the account was not ready').toBe('invalid_input');
  });

  it('charges the price the link shows, in its currency, once, and imports the copy once on the provider’s word', async () => {
    const price: Money = { amountMicros: 12_340_000, currency: 'EUR' };
    const { token, name } = await priced(price);
    const before = await offer(token);
    expect({ price: before.price, seller: before.accountName, name: before.snapshotName, status: before.status, purchase: before.purchase, fields: before.fieldsUrl !== null }, 'what the link offers').toEqual({
      price,
      seller: 'Kestrel',
      name,
      status: 'active',
      purchase: null,
      fields: true,
    });
    const mark = h.fakes.payments.sent.length;
    const operationId = randomUUID();
    const first = ok<Bought>(await buy(token, VISA, operationId), 'buying it');
    const sameOperation = await buy(token, VISA, operationId);
    const otherOperation = await buy(token, MASTERCARD);
    const imported = await ownedSoon(name, 1);
    const again = await paid(first.paymentId ?? '', price);
    const third = ok<Bought>(await buy(token, VISA), 'buying it once more');
    await settle();
    const mine = await owned(name);
    expect(
      { charged: salesSince(mark), imported, after: mine.length, source: mine[0]?.source, third: [third.status, third.snapshot?.id === mine[0]?.id], rows: await purchases(token), offer: (await offer(token)).purchase },
      `the same operation: ${said(sameOperation)} | another: ${said(otherOperation)} | the event again: ${said(again)}`,
    ).toEqual({
      charged: ['12340000 EUR'],
      imported: 1,
      after: 1,
      source: { kind: 'purchased', name: 'Kestrel' },
      third: ['paid', true],
      rows: [{ status: 'paid', paymentId: first.paymentId }],
      offer: 'paid',
    });
    expect((await offer(token)).fieldsUrl, 'no card fields once it is bought').toBeNull();
  }, LONG);

  it('a declined card charges nothing, imports nothing and says why; the same link is then bought with a card that works', async () => {
    const { token, name } = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    const declined = await buy(token, 'tok_fake_declined');
    const expired = await buy(token, 'tok_fake_expired');
    const unknown = await buy(token, '4242424242424242');
    await settle();
    const refusedAt = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code} at ${(o.error.fields ?? []).map((f) => f.path).join(',')}`);
    expect(
      { declined: refusedAt(declined), expired: refusedAt(expired), unknown: refusedAt(unknown), charged: salesSince(mark), rows: await purchases(token), owned: (await owned(name)).length, offer: (await offer(token)).purchase },
      `${said(declined)} | ${said(expired)} | ${said(unknown)}`,
    ).toEqual({ declined: 'invalid_input at card', expired: 'invalid_input at card', unknown: 'invalid_input at card', charged: [], rows: [], owned: 0, offer: null });
    expect(declined.ok ? '' : declined.error.message, 'the refusal says the card was declined').toMatch(/declined/i);
    ok(await buy(token, VISA), 'buying it with a card that works');
    expect({ imported: await ownedSoon(name, 1), charged: salesSince(mark) }).toEqual({ imported: 1, charged: ['5000000 USD'] });
  }, LONG);

  it("a card whose bank checks it first is pending with the check's page, imports nothing until the provider reports the payment, then imports once", async () => {
    const price = usd(7);
    const { token, name } = await priced(price);
    const mark = h.fakes.payments.sent.length;
    const first = ok<Bought>(await buy(token, 'tok_fake_3ds'), 'buying with a card its bank checks');
    const again = ok<Bought>(await buy(token, 'tok_fake_3ds'), 'buying again before the check is passed');
    await settle();
    const waiting = { status: [first.status, again.status], check: typeof first.check?.url === 'string' && first.check.url.length > 0, snapshot: [first.snapshot, again.snapshot], owned: (await owned(name)).length, charged: salesSince(mark), offer: (await offer(token)).purchase };
    ok(await paid(first.paymentId ?? '', price), "the provider's payment.succeeded once the buyer passed the check");
    const imported = await ownedSoon(name, 1);
    ok(await paid(first.paymentId ?? '', price), 'the same payment reported again');
    const after = ok<Bought>(await buy(token, VISA), 'buying it once more');
    await settle();
    expect({ waiting, imported, after: [after.status, (await owned(name)).length], rows: (await purchases(token)).map((p) => p.status), charged: salesSince(mark) }).toEqual({
      waiting: { status: ['pending', 'pending'], check: true, snapshot: [null, null], owned: 0, charged: [], offer: 'pending' },
      imported: 1,
      after: ['paid', 1],
      rows: ['paid'],
      charged: [],
    });
  }, LONG);

  it('a payment reported for less than the price, or in another currency, imports nothing', async () => {
    const price = usd(40);
    const { token, name } = await priced(price);
    const first = ok<Bought>(await buy(token, 'tok_fake_3ds'), 'buying with a card its bank checks');
    const less = await paid(first.paymentId ?? '', usd(1));
    const other = await paid(first.paymentId ?? '', { amountMicros: price.amountMicros, currency: 'EUR' });
    await settle();
    await sleep(500);
    await settle();
    expect({ owned: (await owned(name)).length, rows: (await purchases(token)).map((p) => p.status) }, `1 USD: ${said(less)} | 40 EUR: ${said(other)}`).toEqual({ owned: 0, rows: ['pending'] });
  }, LONG);

  it("an Account does not buy its own Snapshot, and reads no card fields for it", async () => {
    const { token, name } = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    const own = await offer(token, kestrel());
    const bought = await buy(token, VISA, randomUUID(), kestrel());
    expect({ fields: own.fieldsUrl, bought: code(bought), charged: salesSince(mark) }, said(bought)).toEqual({ fields: null, bought: 'invalid_input', charged: [] });
    expect(bought.ok ? '' : bought.error.message, 'the refusal says why').toMatch(/itself|own/i);
    expect(name.length).toBeGreaterThan(0);
  });

  it('a Role without the right is refused and charged nothing; one with it buys', async () => {
    const { token, name } = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    const lee = (): Driver => rest(h, 'Lee', null);
    const asked: Record<string, string> = {};
    await asRole(h, 'Lee', { rights: { snapshots: ['view'], payments: ['view', 'create'] } }, async () => {
      asked['Snapshots view only: the offer'] = code(await lee().call('snapshots.shared.get', { token }));
      asked['Snapshots view only: buying'] = code(await buy(token, VISA, randomUUID(), lee()));
    });
    await asRole(h, 'Lee', { rights: { payments: ['view', 'create'] } }, async () => {
      asked['no Snapshots right: the offer'] = code(await lee().call('snapshots.shared.get', { token }));
      asked['no Snapshots right: buying'] = code(await buy(token, VISA, randomUUID(), lee()));
    });
    await asRole(h, 'Lee', { rights: { snapshots: ['view', 'create'], payments: ['view'] } }, async () => {
      asked['Snapshots create, Payments view only: buying'] = code(await buy(token, VISA, randomUUID(), lee()));
    });
    const refusedCharges = salesSince(mark);
    await settle();
    const ownedWhileRefused = (await owned(name)).length;
    await asRole(h, 'Lee', { rights: { snapshots: ['view', 'create'], payments: ['view', 'create'] } }, async () => {
      asked['Snapshots create and Payments create: buying'] = code(await buy(token, VISA, randomUUID(), lee()));
    });
    expect({ asked, refusedCharges, ownedWhileRefused, charged: salesSince(mark), imported: await ownedSoon(name, 1) }).toEqual({
      asked: {
        'Snapshots view only: the offer': 'ok',
        'Snapshots view only: buying': 'forbidden',
        'no Snapshots right: the offer': 'forbidden',
        'no Snapshots right: buying': 'forbidden',
        'Snapshots create, Payments view only: buying': 'invalid_input',
        'Snapshots create and Payments create: buying': 'ok',
      },
      refusedCharges: [],
      ownedWhileRefused: 0,
      charged: ['5000000 USD'],
      imported: 1,
    });
  }, LONG);

  it("a revoked link is not bought: nothing charged, said in words", async () => {
    const revoked = await priced(usd(5));
    const snapId = (await h.pools.admin.query<{ id: string }>('SELECT id::text FROM snapshot_share_links WHERE token = $1', [revoked.token])).rows[0];
    ok(await kestrel().call('snapshots.share-links.revoke', { id: snapId?.id }), 'revoking the link');
    const mark = h.fakes.payments.sent.length;
    const bought = await buy(revoked.token, VISA);
    const told = await offer(revoked.token);
    expect({ bought: code(bought), status: told.status, fields: told.fieldsUrl, charged: salesSince(mark) }, said(bought)).toEqual({ bought: 'invalid_input', status: 'revoked', fields: null, charged: [] });
    expect(bought.ok ? '' : bought.error.message).toMatch(/revoked/i);
  });

  it('a purchase is not undone, in words, and buying the link again charges nothing more', async () => {
    const { token, name } = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    const refundsBefore = h.fakes.payments.refunds.length;
    ok(await buy(token, VISA), 'buying it');
    expect(await ownedSoon(name, 1), 'imported').toBe(1);
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM activity_log WHERE account_id = $1 AND action = 'snapshots.purchase' ORDER BY at DESC, id DESC LIMIT 1", [harborId()]);
    const undone = await harbor().call('activity-log.undo', { entryId: rows[0]?.id });
    await settle();
    const rebought = await buy(token, VISA);
    await settle();
    expect(
      { undone: code(undone), says: /cannot be undone/i.test(undone.ok ? '' : undone.error.message), rebought: rebought.ok ? (rebought.data as Bought).status : code(rebought), charged: salesSince(mark), refunds: h.fakes.payments.refunds.length - refundsBefore, owned: (await owned(name)).length },
      `the undo: ${said(undone)} | buying again: ${said(rebought)}`,
    ).toEqual({ undone: 'invalid_input', says: true, rebought: 'paid', charged: ['5000000 USD'], refunds: 0, owned: 1 });
  }, LONG);

  let failedCheck: { first: string; event: string; again: string; charged: string[]; imported: number; rows: string[] } | null = null;
  it("a purchase whose bank check failed: the provider's payment.failed is taken, and nothing was charged or imported for it", async () => {
    const { token, name } = await priced(usd(9));
    const mark = h.fakes.payments.sent.length;
    const first = ok<Bought>(await buy(token, 'tok_fake_3ds'), 'buying with a card its bank checks');
    const failed = await deliver(h, kestrelPay, { type: 'payment.failed', data: { paymentId: first.paymentId ?? '', code: 'authentication_failed', message: "The bank's check failed." } });
    await settle();
    const before = { charged: salesSince(mark), owned: (await owned(name)).length };
    const again = await buy(token, VISA);
    const imported = await ownedSoon(name, 1, 8_000);
    failedCheck = { first: first.status, event: code(failed), again: said(again), charged: salesSince(mark), imported, rows: (await purchases(token)).map((p) => p.status) };
    expect({ first: failedCheck.first, event: failedCheck.event, before }, said(failed)).toEqual({ first: 'pending', event: 'ok', before: { charged: [], owned: 0 } });
  }, LONG);

  it('regression: a purchase whose bank check failed stays pending for good, so the link can never be bought with another card', () => {
    expect(failedCheck === null ? 'the setup did not run' : { charged: failedCheck.charged, imported: failedCheck.imported }, JSON.stringify(failedCheck)).toEqual({ charged: ['9000000 USD'], imported: 1 });
  });
});

async function agencyPage(who = OWNER): Promise<Page> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: null });
  await page.setViewportSize({ width: 1440, height: 900 });
  return page;
}
const pathOf = (tool: string) => `/api/${tool.split('.').join('/')}`;
const answered = (page: Page, tool: string) => page.waitForResponse((r) => new URL(r.url()).pathname === pathOf(tool) && r.request().method() === 'POST', { timeout: WAIT });

async function importDialog(page: Page, token: string) {
  await page.goto(`/agency/snapshots?import=${token}`);
  const dialog = page.getByTestId('snapshot-import');
  await dialog.waitFor({ state: 'visible', timeout: WAIT });
  const tried = answered(page, 'snapshots.import');
  await dialog.getByTestId('snapshot-import-submit').click();
  await tried;
  return dialog;
}

async function typeCard(page: Page, number: string, expiry: string): Promise<void> {
  const frame = page.frameLocator('[data-testid="billing-card-fields"]');
  await frame.locator('#n').fill(number, { timeout: WAIT });
  await frame.locator('#e').fill(expiry);
  await frame.locator('#c').fill('123');
}

async function withTestCard(page: Page, card: string): Promise<void> {
  await page.route(`**${pathOf('snapshots.purchase')}`, async (route) => {
    const body = route.request().postData() ?? '';
    await route.continue({ postData: body.replace(/"card":"[^"]*"/, `"card":"${card}"`) });
  });
}

describe('buying a Snapshot sold by link: the Import dialog', () => {
  let unreloaded: { notice: string; row: number } | null = null;
  let unpaid: { offered: number; shown: string } | null = null;

  it('shows the price it charges, and a double click on Buy charges once and imports once', async () => {
    const price: Money = { amountMicros: 49_500_000, currency: 'EUR' };
    const { token, name } = await priced(price);
    const page = await agencyPage();
    const dialog = await importDialog(page, token);
    const section = dialog.getByTestId('snapshot-buy');
    await section.waitFor({ state: 'visible', timeout: WAIT });
    const submit = section.getByTestId('snapshot-buy-submit');
    await submit.waitFor({ state: 'visible', timeout: WAIT });
    const words = (await section.innerText()).replace(/\s+/g, ' ');
    const button = (await submit.innerText()).replace(/\s+/g, ' ');
    await typeCard(page, '4242 4242 4242 4242', '12 / 34');
    const mark = h.fakes.payments.sent.length;
    const sent = answered(page, 'snapshots.purchase');
    await submit.dblclick({ timeout: WAIT }).catch(() => undefined);
    await sent;
    await section.locator('[data-testid="snapshot-buy-pending"], [data-testid="snapshot-buy-bought"]').first().waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
    await page.waitForTimeout(1_000);
    const imported = await ownedSoon(name, 1);
    const html = await page.content();
    await page.locator(`tr[data-snapshot="${name}"]`).first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => undefined);
    unreloaded = { notice: (await section.getByTestId('snapshot-buy-bought').count()) ? 'bought' : (await section.getByTestId('snapshot-buy-pending').count()) ? 'waiting' : 'neither', row: await page.locator(`tr[data-snapshot="${name}"]`).count() };
    await page.goto('/agency/snapshots');
    await page.locator(`tr[data-snapshot="${name}"]`).first().waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
    const rowsShown = await page.locator(`tr[data-snapshot="${name}"]`).count();
    expect(
      { names: words.includes(name) && words.includes('Kestrel'), offer: /49[.,]50/.test(words) && /€|EUR/.test(words), button: /49[.,]50/.test(button) && /€|EUR/.test(button), charged: salesSince(mark), rows: (await purchases(token)).map((p) => p.status), imported, rowsShown, numberInPage: html.includes('4242424242424242') },
      `the offer: ${words} | the button: ${button}`,
    ).toEqual({ names: true, offer: true, button: true, charged: ['49500000 EUR'], rows: ['paid'], imported: 1, rowsShown: 1, numberInPage: false });
    await page.close();
  }, LONG);

  it('regression: the bought Snapshot does not appear, and the dialog keeps waiting, until the page is loaded again', () => {
    expect(unreloaded ?? 'the setup did not run').toEqual({ notice: 'bought', row: 1 });
  });

  it('a declined card shows why, with nothing imported; a card whose bank checks it ends waiting for the payment', async () => {
    const price = usd(15);
    const { token, name } = await priced(price);
    const page = await agencyPage();
    await withTestCard(page, 'tok_fake_declined');
    const dialog = await importDialog(page, token);
    const section = dialog.getByTestId('snapshot-buy');
    const submit = section.getByTestId('snapshot-buy-submit');
    await submit.waitFor({ state: 'visible', timeout: WAIT });
    await typeCard(page, '4000 0000 0000 0002', '12 / 34');
    const mark = h.fakes.payments.sent.length;
    const refused = answered(page, 'snapshots.purchase');
    await submit.click();
    await refused;
    const problem = section.getByTestId('snapshot-buy-problem');
    await problem.waitFor({ state: 'visible', timeout: WAIT });
    const words = (await problem.innerText()).replace(/\s+/g, ' ');
    await settle();
    const declined = { says: /declined/i.test(words), charged: salesSince(mark), rows: await purchases(token), owned: (await owned(name)).length, buyStillOffered: await submit.isEnabled() };

    await page.unroute(`**${pathOf('snapshots.purchase')}`);
    await withTestCard(page, 'tok_fake_3ds');
    await typeCard(page, '4000 0000 0000 3184', '12 / 34');
    await submit.click();
    await section.getByTestId('snapshot-buy-pending').waitFor({ state: 'visible', timeout: WAIT });
    await settle();
    const rows = await purchases(token);
    const waiting = { rows: rows.map((p) => p.status), owned: (await owned(name)).length, charged: salesSince(mark) };
    ok(await paid(rows[0]?.paymentId ?? '', price), "the provider's payment.succeeded");
    const imported = await ownedSoon(name, 1);
    expect({ declined, waiting, imported }, `the refusal shown: ${words}`).toEqual({
      declined: { says: true, charged: [], rows: [], owned: 0, buyStillOffered: true },
      waiting: { rows: ['pending'], owned: 0, charged: [] },
      imported: 1,
    });
    await page.close();
  }, LONG);

  it('a Role with Snapshots view only is offered no Buy', async () => {
    const { token } = await priced(usd(5));
    await asRole(h, 'Lee', { rights: { snapshots: ['view'], clients: ['view'], payments: ['view'] } }, async () => {
      const page = await agencyPage('Lee');
      const dialog = await importDialog(page, token);
      await page.waitForTimeout(1_500);
      expect({ buy: await dialog.getByTestId('snapshot-buy-submit').count(), fields: await dialog.getByTestId('billing-card-fields').count() }).toEqual({ buy: 0, fields: 0 });
      await page.close();
    });
  }, LONG);

  it('a Role that may import but not pay is charged nothing and told why', async () => {
    const { token, name } = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    await asRole(h, 'Lee', { rights: { snapshots: ['view', 'create'], clients: ['view'], payments: ['view'] } }, async () => {
      const page = await agencyPage('Lee');
      const dialog = await importDialog(page, token);
      const submit = dialog.getByTestId('snapshot-buy-submit');
      await submit.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
      const offered = await submit.count();
      let shown = '';
      if (offered) {
        await typeCard(page, '4242 4242 4242 4242', '12 / 34');
        const sent = answered(page, 'snapshots.purchase');
        await submit.click();
        await sent;
        const problem = dialog.getByTestId('snapshot-buy-problem');
        await problem.waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
        shown = (await problem.count()) ? (await problem.innerText()).replace(/\s+/g, ' ') : '';
      }
      await settle();
      unpaid = { offered, shown };
      expect({ told: offered === 0 || shown.length > 0, charged: salesSince(mark), owned: (await owned(name)).length }, `what the page said: ${shown}`).toEqual({ told: true, charged: [], owned: 0 });
      await page.close();
    });
  }, LONG);

  it('regression: a Role that may not pay is offered Buy and the card fields, and refused only after typing a card', () => {
    expect(unpaid === null ? 'the setup did not run' : unpaid.offered, unpaid?.shown).toBe(0);
  });
});

describe("the card a client's Wallet top-ups charge", () => {
  it('is saved only from a provider token, and read back as brand, last four and expiry', async () => {
    const acmeId = await newClient();
    const before = shown(await cardOf(acmeId));
    const number = await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: '4242424242424242' });
    const made = await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: 'tok_made_up_by_the_caller' });
    const afterRefusals = shown(await cardOf(acmeId));
    const saved = ok<Card>(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: VISA }), 'saving a card from a token');
    const read = await cardOf(acmeId);
    const raw = ok<Record<string, unknown>>(await harbor().call('wallet.billing-card.get', { subAccountId: acmeId }), 'the read');
    const replaced = ok<Card>(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: MASTERCARD }), 'replacing it');
    expect(
      {
        before,
        number: code(number),
        made: code(made),
        afterRefusals,
        saved: shown(saved),
        read: shown(read),
        at: read.paymentAccountId === harborPay,
        keys: [Object.keys(raw).sort(), Object.keys(raw['card'] ?? {}).sort()],
        token: JSON.stringify(raw).includes('fake_pm') || JSON.stringify(raw).includes('saved_'),
        replaced: shown(replaced),
        readAgain: shown(await cardOf(acmeId)),
      },
      `${said(number)} | ${said(made)}`,
    ).toEqual({
      before: 'none',
      number: 'invalid_input',
      made: 'invalid_input',
      afterRefusals: 'none',
      saved: 'visa 4242 12/2034',
      read: 'visa 4242 12/2034',
      at: true,
      keys: [
        ['card', 'paymentAccountId', 'subAccountId'],
        ['brand', 'expMonth', 'expYear', 'last4'],
      ],
      token: false,
      replaced: 'mastercard 4444 11/2033',
      readAgain: 'mastercard 4444 11/2033',
    });
  }, LONG);

  it("a card whose bank checks it is not saved until the check is passed: the card on file stays", async () => {
    const acmeId = sub('Acme');
    ok(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: MASTERCARD }), 'a card on file');
    const first = ok<Card>(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: 'tok_fake_3ds' }), 'a card its bank checks');
    const between = shown(await cardOf(acmeId));
    expect({ check: typeof first.check?.url === 'string', answered: shown(first), between }).toEqual({ check: true, answered: 'mastercard 4444 11/2033', between: 'mastercard 4444 11/2033' });
  }, LONG);

  it('is set only by those who manage that Sub-account’s billing: not its Users, not another Sub-account’s staff, not another Account, not a Role with view alone', async () => {
    const acmeId = sub('Acme');
    ok(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: VISA }), 'the card on file');
    const birchBefore = shown(await cardOf(sub('Birch')));
    const set = (d: Driver, subAccountId: string) => d.call('wallet.billing-card.set', { subAccountId, token: MASTERCARD });
    const get = (d: Driver, subAccountId: string) => d.call('wallet.billing-card.get', { subAccountId });
    const asked: Record<string, string> = {
      "Acme's User sets Acme's": code(await set(acme('Acme User'), acmeId)),
      "Acme's Owner sets Birch's": code(await set(acme(), sub('Birch'))),
      "Acme's Owner reads Birch's": code(await get(acme(), sub('Birch'))),
      "Kestrel's Owner sets Acme's": code(await set(kestrel(), acmeId)),
      "Kestrel's Owner reads Acme's": code(await get(kestrel(), acmeId)),
      "Acme's Owner sets the Account's own card": code(await acme().call('billing.payment-methods.set', { token: MASTERCARD })),
    };
    await asRole(h, 'Lee', { rights: { billing: ['view'], payments: ['view'] } }, async () => {
      asked["Lee with billing view reads Birch's"] = code(await get(rest(h, 'Lee', null), sub('Birch')));
      asked["Lee with billing view sets Birch's"] = code(await set(rest(h, 'Lee', null), sub('Birch')));
      asked["Lee with billing view reads Acme's"] = code(await get(rest(h, 'Lee', null), acmeId));
      asked["Lee with billing view sets Acme's"] = code(await set(rest(h, 'Lee', null), acmeId));
    });
    await asRole(h, 'Lee', { rights: { contacts: ['view'] } }, async () => {
      asked["Lee without billing reads Birch's"] = code(await get(rest(h, 'Lee', null), sub('Birch')));
    });
    const unchanged = { acme: shown(await cardOf(acmeId)), birch: shown(await cardOf(sub('Birch'))) === birchBefore };
    asked["Acme's Owner sets Acme's"] = code(await set(acme(), acmeId));
    expect({ asked, unchanged, after: shown(await cardOf(acmeId)) }).toEqual({
      asked: {
        "Acme's User sets Acme's": 'forbidden',
        "Acme's Owner sets Birch's": 'not_found',
        "Acme's Owner reads Birch's": 'not_found',
        "Kestrel's Owner sets Acme's": 'not_found',
        "Kestrel's Owner reads Acme's": 'not_found',
        "Acme's Owner sets the Account's own card": 'forbidden',
        "Lee with billing view reads Birch's": 'ok',
        "Lee with billing view sets Birch's": 'forbidden',
        "Lee with billing view reads Acme's": 'not_found',
        "Lee with billing view sets Acme's": 'forbidden',
        "Lee without billing reads Birch's": 'forbidden',
        "Acme's Owner sets Acme's": 'ok',
      },
      unchanged: { acme: 'visa 4242 12/2034', birch: true },
      after: 'mastercard 4444 11/2033',
    });
  }, LONG);

  it('a top-up charges it once per operation, for the amount asked, and a Sub-account with no card is charged nothing', async () => {
    const acmeId = sub('Acme');
    ok(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: VISA }), 'the card on file');
    const mark = h.fakes.payments.sent.length;
    const operationId = randomUUID();
    const first = await acme().call('wallet.client-topups.create', { subAccountId: acmeId, amount: usd(10) }, { operationId });
    const again = await acme().call('wallet.client-topups.create', { subAccountId: acmeId, amount: usd(10) }, { operationId });
    const mine = h.fakes.payments.sent.slice(mark).filter((c) => c.subAccountId === acmeId).map((c) => `${c.amountMicros} ${c.currency} ${c.subAccountId === acmeId ? 'for Acme' : 'for another'}`);
    const cardless = await newClient();
    const birchMark = h.fakes.payments.sent.length;
    const noCard = await harbor().call('wallet.client-topups.create', { subAccountId: cardless, amount: usd(10) }, { operationId: randomUUID() });
    expect({ first: code(first), again: code(again), mine, noCard: code(noCard), birchCharged: h.fakes.payments.sent.slice(birchMark).filter((c) => c.subAccountId === cardless).map((c) => c.amountMicros) }, `${said(first)} | ${said(again)} | ${said(noCard)}`).toEqual({
      first: 'ok',
      again: 'ok',
      mine: ['10000000 USD for Acme'],
      noCard: 'invalid_input',
      birchCharged: [],
    });
  }, LONG);

  it('an automatic top-up charges it exactly once when the Wallet falls under its level', async () => {
    const acmeId = sub('Acme');
    ok(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: VISA }), 'the card on file');
    const balance = async (): Promise<number> => Number((await h.pools.admin.query<{ available: string }>("SELECT available::text FROM wallet.balance_row WHERE kind = 'sub_wallet' AND sub_account_id = $1", [acmeId])).rows[0]?.available ?? '0');
    if ((await balance()) < 5_000_000) ok(await harbor().call('wallet.client-topups.create', { subAccountId: acmeId, amount: usd(10) }, { operationId: randomUUID() }), 'funding the Wallet');
    const held = await balance();
    ok(await harbor().call('wallet.auto-recharge.update', { subAccountId: acmeId, on: true, threshold: { amountMicros: Math.floor((held - 1) / 10_000) * 10_000, currency: 'USD' }, amount: usd(20), monthlyLimit: usd(500) }), 'automatic top-up on');
    const runs = async (): Promise<string[]> =>
      (await h.pools.admin.query<{ run: string }>(`SELECT state || ' ' || amount::text AS run FROM wallet.topup WHERE sub_account_id::text = $1 AND op_key LIKE 'auto:%' ORDER BY created_at, op_key`, [acmeId])).rows.map((r) => r.run);
    const mark = h.fakes.payments.sent.length;
    const before = await runs();
    h.fakes.ai.script([{ text: 'A draft.', usage: { input: 2_000, output: 1_000 } }]);
    ok(await rest(h, OWNER, 'Acme').call('ai.text.draft', { action: 'draft', brief: `A welcome text ${randomUUID().slice(0, 8)}.` }), 'a draft in Acme, rebilled to its Wallet');
    for (let i = 0; i < 4; i++) await h.clock.advance(61_000);
    const after = await runs();
    const charged = h.fakes.payments.sent.slice(mark).filter((c) => c.subAccountId === acmeId).map((c) => `${c.amountMicros} ${c.currency} ${/^(fake:)?auto:/.test(c.idempotencyKey ?? '') || (c.idempotencyKey ?? '').includes('auto:') ? 'automatic' : 'by hand'}`);
    ok(await harbor().call('wallet.auto-recharge.update', { subAccountId: acmeId, on: false, threshold: usd(1), amount: usd(20), monthlyLimit: usd(500) }), 'automatic top-up off');
    expect({ before, after, charged, debited: held > (await balance()) - 20_000_000 }).toEqual({ before: [], after: ['posted 20000000'], charged: ['20000000 USD automatic'], debited: true });
  }, LONG);
});

describe("the client Wallet page's Card for top-ups", () => {
  const clientPage = async (who: string): Promise<Page> => {
    const browser = await h.browser();
    const page = await browser.page({ as: who, subAccount: 'Acme' });
    await page.setViewportSize({ width: 1440, height: 900 });
    return page;
  };

  it("Acme's Owner replaces the card in the provider's own fields; the page shows brand, last four and expiry, never the number", async () => {
    const acmeId = sub('Acme');
    ok(await harbor().call('wallet.billing-card.set', { subAccountId: acmeId, token: VISA }), 'the card on file');
    const page = await clientPage('Acme Owner');
    await page.goto(`/s/${acmeId}/wallet`);
    const card = page.getByTestId('wallet-billing-card');
    await card.waitFor({ state: 'visible', timeout: WAIT });
    const number = card.getByTestId('wallet-billing-card-number');
    await number.waitFor({ state: 'visible', timeout: WAIT });
    const before = (await number.innerText()).replace(/\s+/g, ' ');
    const open = card.getByTestId('wallet-billing-card-open');
    await open.waitFor({ state: 'visible', timeout: WAIT });
    await open.click();
    const dialog = page.getByTestId('wallet-billing-card-dialog');
    await dialog.waitFor({ state: 'visible', timeout: WAIT });
    await typeCard(page, '5555 5555 5555 4444', '11 / 33');
    const mark = h.fakes.payments.sent.length;
    const saved = answered(page, 'wallet.billing-card.set');
    await dialog.getByRole('button', { name: 'Save', exact: false }).last().click();
    const status = (await saved).status();
    await page.getByTestId('wallet-billing-card-number').filter({ hasText: '4444' }).waitFor({ state: 'visible', timeout: WAIT }).catch(() => undefined);
    const after = (await page.getByTestId('wallet-billing-card-number').innerText()).replace(/\s+/g, ' ');
    const html = await page.content();
    expect(
      { before: /visa/i.test(before) && before.includes('4242') && before.includes('12/34'), status, after: /mastercard/i.test(after) && after.includes('4444') && after.includes('11/33'), read: shown(await cardOf(acmeId)), charged: h.fakes.payments.sent.slice(mark).filter((c) => c.subAccountId === acmeId).length, numberInPage: html.includes('5555555555554444') },
      `before: ${before} | after: ${after}`,
    ).toEqual({ before: true, status: 200, after: true, read: 'mastercard 4444 11/2033', charged: 0, numberInPage: false });
    await page.close();
  }, LONG);

  it("Acme's User, who may not manage billing, is offered no Add or Replace", async () => {
    const acmeId = sub('Acme');
    const page = await clientPage('Acme User');
    const may = page.waitForResponse((r) => r.url().includes('/api/session/get') && decodeURIComponent(r.url()).includes('wallet.billing-card.set'), { timeout: WAIT }).catch(() => null);
    await page.goto(`/s/${acmeId}/wallet`);
    await page.getByTestId('wallet').waitFor({ state: 'visible', timeout: WAIT });
    await may;
    await page.waitForTimeout(1_500);
    expect(await page.getByTestId('wallet-billing-card-open').count(), 'no Add or Replace').toBe(0);
    await page.close();
  }, LONG);
});

describe('a seller whose Payment account no longer takes payments', () => {
  it('is not paid: no card fields, the purchase refused in words, nothing charged or imported', async () => {
    const unfinished = await priced(usd(5));
    const disconnected = await priced(usd(5));
    const mark = h.fakes.payments.sent.length;
    ok(await deliver(h, kestrelPay, { type: 'account.updated', data: { requirements: ['identity_document'], ready: false, lossesCarriedBy: 'provider' } }), "Kestrel's account not ready");
    const offerUnfinished = await offer(unfinished.token);
    const boughtUnfinished = await buy(unfinished.token, VISA);
    ok(await deliver(h, kestrelPay, READY), "Kestrel's account ready again");
    ok(await kestrel().call('payments.accounts.disconnect', { id: kestrelPay }), "disconnecting Kestrel's Payment account");
    const offerDisconnected = await offer(disconnected.token);
    const boughtDisconnected = await buy(disconnected.token, VISA);
    await settle();
    expect(
      {
        unfinished: { fields: offerUnfinished.fieldsUrl, bought: code(boughtUnfinished) },
        disconnected: { fields: offerDisconnected.fieldsUrl, bought: code(boughtDisconnected) },
        charged: salesSince(mark),
        rows: [...(await purchases(unfinished.token)), ...(await purchases(disconnected.token))],
        owned: (await owned(unfinished.name)).length + (await owned(disconnected.name)).length,
      },
      `${said(boughtUnfinished)} | ${said(boughtDisconnected)}`,
    ).toEqual({ unfinished: { fields: null, bought: 'invalid_input' }, disconnected: { fields: null, bought: 'invalid_input' }, charged: [], rows: [], owned: 0 });
    const words = [boughtUnfinished, boughtDisconnected].map((o) => (o.ok ? '' : o.error.message));
    expect(words.every((w) => /Payment account|payment/i.test(w)), words.join(' | ')).toBe(true);
  }, LONG);
});
