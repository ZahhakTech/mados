// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId, type TenantContext } from '@mados/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { restDriver } from '../src/drivers.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { NEUTRAL_HOST } from '../src/seed.ts';
import { signUpInput } from '../src/sign-up.ts';
import { asRole, ok, rest, OWNER } from './attack-records.ts';

const HARBOR_DIGITAL = 'Harbor Digital';
const FAKE_PROVIDER = 'fake';
const FAKE_PROVIDER_SECRET = 'whsec_fake_provider_for_tests_only';

let h: Harness;
async function deliver(paymentAccountId: string, event: { type: string; data: Record<string, unknown> }, secret = FAKE_PROVIDER_SECRET): Promise<Outcome> {
  const payload = JSON.stringify({ id: `evt_${newId()}`, type: event.type, data: event.data });
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return h.anonymous(HARBOR_DIGITAL).driver('rest').call('payments.events.receive', { provider: FAKE_PROVIDER, paymentAccountId, payload, signature });
}

let paying: Promise<string> | null = null;
function harborPay(): Promise<string> {
  paying ??= connectHarborPay();
  return paying;
}
async function connectHarborPay(): Promise<string> {
  const { account } = ok<{ account: { id: string } }>(await rest(h, OWNER, null).call('payments.accounts.connect', { provider: FAKE_PROVIDER }), 'connecting a Payment account');
  expect((await deliver(account.id, { type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } })).ok, 'the account ready').toBe(true);
  const brandId = h.world.brand(HARBOR_DIGITAL).id;
  ok(await rest(h, OWNER, null).call('brands.payment-account.set', { brandId, paymentAccountId: account.id }), 'Harbor Digital sells through it');
  return account.id;
}

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);

async function inTenant(tenant: TenantContext, text: string, values: unknown[] = []): Promise<Record<string, unknown>[] | string> {
  try {
    return (await h.db.withTenantClient(tenant, (c: pg.PoolClient) => c.query<Record<string, unknown>>(text, values))).rows;
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

interface Checkout {
  checkoutId: string;
  paymentAccountId: string;
  signupId: string;
  amountDue: { amountMicros: number; currency: string };
}

const subAccountsNamed = async (name: string) => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM sub_accounts WHERE name = $1', [name])).rows[0]?.n);

describe('the public sign-up checkout', () => {
  let planId: string;
  beforeAll(async () => {
    await harborPay();
    planId = ok<{ id: string }>(
      await rest(h, OWNER, null).call('client-plans.create', { brandId: h.world.brand(HARBOR_DIGITAL).id, name: `Open signup ${newId().slice(-6)}`, price: { amountMicros: 99_000_000, currency: 'USD' }, interval: 'month', approveSignups: false }),
      'a Client plan on Harbor Digital',
    ).id;
  });

  it("lets a visitor buy only its Brand's plans, and read nothing of the Account but that Brand", async () => {
    const tag = newId().slice(-8);
    const other = await h.anonymous('Juniper').driver('rest').call('client-plans.checkout', { clientPlanId: planId, businessName: `Elsewhere ${tag}`, email: `elsewhere-${tag}@example.com` });
    expect(say(other), "Harbor's plan on Juniper's host").toBe('not_found');
    const visitor = h.anonymous(HARBOR_DIGITAL).driver('rest');
    const reads = {
      clients: say(await visitor.call('clients.list', {})),
      contacts: say(await visitor.call('contacts.list', {})),
      billing: say(await visitor.call('billing.get', {})),
      wallet: say(await visitor.call('wallet.get', {})),
      plans: say(await visitor.call('client-plans.list', {})),
    };
    expect(Object.entries(reads).filter(([, outcome]) => outcome === 'ok').map(([what]) => what), JSON.stringify(reads)).toEqual([]);
    const brands = await visitor.call('brands.list', {});
    expect(brands.ok ? (brands.data as { brands: { name: string }[] }).brands.map((b) => b.name) : say(brands), 'the Brands it reads').toEqual(expect.not.arrayContaining(['Juniper']));
  });

  it('makes nothing before the provider reports the payment, and one Sub-account after it, however often, forged or failed the event comes', async () => {
    const tag = newId().slice(-8);
    const name = `Signup ${tag}`;
    const visitor = h.anonymous(HARBOR_DIGITAL).driver('rest');
    const checkout = ok<Checkout>(await visitor.call('client-plans.checkout', { clientPlanId: planId, businessName: name, email: `signup-${tag}@example.com` }), 'a visitor checks out');
    expect(await subAccountsNamed(name), 'before any payment').toBe(0);
    const paid = { type: 'payment.succeeded', data: { paymentId: `pay_${tag}`, amountMicros: checkout.amountDue.amountMicros, currency: checkout.amountDue.currency, checkoutId: checkout.checkoutId } };
    const forged = await deliver(checkout.paymentAccountId, paid, 'not-the-secret');
    expect(forged.ok, 'a forged signature').toBe(false);
    const failed = await deliver(checkout.paymentAccountId, { type: 'payment.failed', data: { ...paid.data, paymentId: `pay_failed_${tag}` } });
    expect(failed.ok, 'a failed payment is received').toBe(true);
    expect(await subAccountsNamed(name), 'after a forged and a failed event').toBe(0);
    expect((await deliver(checkout.paymentAccountId, paid)).ok, 'the payment').toBe(true);
    expect((await deliver(checkout.paymentAccountId, { ...paid, data: { ...paid.data, paymentId: `pay_again_${tag}` } })).ok, 'reported again').toBe(true);
    await h.clock.advance(2_000);
    expect(await subAccountsNamed(name), 'after the payment, twice').toBe(1);
  });
});

describe('reach, the trash and plan limits', () => {
  it("puts a new Sub-account in its creating transaction's reach, and no other Sub-account; a plain INSERT, and a User's call, are refused", async () => {
    const brand = h.world.subAccount('Birch').brandId;
    const lee = await h.tenant('Lee', null);
    expect(await inTenant(lee, `INSERT INTO sub_accounts (id, account_id, name, brand_id) VALUES ($1, $2, 'Plain', $3)`, [newId(), lee.accountId, brand]), 'a plain INSERT (db 0044)').toMatch(/^refused/);
    expect(await inTenant(lee, `SELECT account_create_sub_account($1, $2, 'By a User', 'UTC', NULL, 'USD')`, [newId(), brand]), "Lee's built-in User Role, which has no create in Clients (roles 0006)").toMatch(/^refused/);
    const made = newId();
    const seen = await asRole(h, 'Lee', { rights: { clients: ['view', 'create'], contacts: ['view'] } }, async () =>
      h.db.withTenantClient(await h.tenant('Lee', null), async (c: pg.PoolClient) => {
        await c.query(`SELECT account_create_sub_account($1, $2, 'Made by Lee', 'UTC', NULL, 'USD')`, [made, brand]);
        const { rows } = await c.query<{ id: string }>('SELECT id FROM sub_accounts ORDER BY id');
        const acme = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE sub_account_id = $1', [h.world.subAccount('Acme').id]);
        return { subAccounts: rows.map((r) => r.id).sort(), acmeContacts: acme.rows[0]?.n };
      }),
    );
    expect(seen).toEqual({ subAccounts: [made, h.world.subAccount('Birch').id, h.world.subAccount('Cedar').id].sort(), acmeContacts: 0 });
  });

  it('takes a Sub-account to the trash only from Account scope and in reach, at the database\'s time', async () => {
    const acme = h.world.subAccount('Acme').id;
    const tries = {
      'from Acme itself': await inTenant(await h.tenant('Acme Admin', 'Acme'), 'SELECT account_trash_sub_account($1, true)', [acme]),
      'by Lee, who does not reach Acme': await inTenant(await h.tenant('Lee', null), 'SELECT account_trash_sub_account($1, true)', [acme]),
      'by setting deleted_at': await inTenant(await h.tenant(OWNER, null), 'UPDATE sub_accounts SET deleted_at = now() WHERE id = $1', [acme]),
      'a Record dated 40 days back': await inTenant(await h.tenant(OWNER, 'Acme'), `UPDATE records SET deleted_at = now() - interval '40 days' WHERE id = (SELECT id FROM records WHERE sub_account_id = $1 AND deleted_at IS NULL LIMIT 1) RETURNING deleted_at > now() - interval '10 minutes' AS recent`, [acme]),
    };
    expect(tries['from Acme itself']).toMatch(/^refused/);
    expect(tries['by Lee, who does not reach Acme']).toMatch(/^refused/);
    expect(tries['by setting deleted_at']).toMatch(/^refused/);
    expect(tries['a Record dated 40 days back'], 'its time is the database clock').toEqual([{ recent: true }]);
  });

  it("regression: account_trash_sub_account takes a Sub-account to the trash only for a caller whose Role may delete in Clients: Lee, with a Role that may not, is refused", async () => {
    const birch = h.world.subAccount('Birch').id;
    const trashed = await asRole(h, 'Lee', { rights: { contacts: ['view', 'edit'] } }, async () => {
      expect(say(await rest(h, 'Lee', null).call('clients.delete', { id: birch, confirmName: 'Birch' })), 'Lee through clients.delete').toBe('forbidden');
      return inTenant(await h.tenant('Lee', null), 'SELECT account_trash_sub_account($1, true) AS at', [birch]);
    });
    try {
      expect(typeof trashed === 'string' ? 'refused' : 'trashed').toBe('refused');
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET deleted_at = NULL WHERE id = $1', [birch]);
      await h.pools.admin.query('UPDATE client_settings SET deleted_at = NULL WHERE sub_account_id = $1', [birch]);
    }
  });
});

describe('sign-up limits never lock out a shared email domain', () => {
  it('regression: 20 sign-ups at gmail.com from 20 addresses refuse a 21st person at gmail.com, from a new address', async () => {
    const neutral = (address: string) =>
      restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': address } }), host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });
    const stamp = newId().slice(-8);
    for (let i = 0; i < 20; i++) {
      const out = await neutral(`198.18.20.${i + 1}`).call('accounts.signup.create', signUpInput({ accountName: `Shared ${stamp} ${i}`, email: `shared.${stamp}.${i}@gmail.com` }));
      expect(say(out), `sign-up ${i + 1} at gmail.com`).toBe('ok');
    }
    const next = await neutral('198.18.30.1').call('accounts.signup.create', signUpInput({ accountName: `Shared ${stamp} next`, email: `someone.else.${stamp}@gmail.com` }));
    expect(say(next), 'a 21st person at gmail.com, from an address of their own').toBe('ok');
  });
});

describe("a Client plan's seat and Contact limits (client-plans.room.check)", () => {
  it('holds a Sub-account to its plan: no Contact past the limit by hand or by import, and no User past the seats', async () => {
    await harborPay();
    const cedar = h.world.subAccount('Cedar').id;
    const live = async () => Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM records WHERE sub_account_id = $1 AND kind = 'contact' AND deleted_at IS NULL`, [cedar])).rows[0]?.n);
    const users = Number((await h.pools.admin.query<{ n: string }>(`SELECT count(*) AS n FROM sub_account_user_roles WHERE sub_account_id = $1`, [cedar])).rows[0]?.n);
    const limit = (await live()) + 1;
    const limited = ok<{ id: string }>(
      await rest(h, OWNER, null).call('client-plans.create', { brandId: h.world.brand(HARBOR_DIGITAL).id, name: `Tight ${newId().slice(-6)}`, price: { amountMicros: 10_000_000, currency: 'USD' }, interval: 'month', seats: Math.max(1, users), limits: { contacts: limit } }),
      'a plan with one Contact to spare and every seat taken',
    );
    const { subscription } = ok<{ subscription: { id: string; paymentAccountId: string; price: { amountMicros: number; currency: string } } }>(
      await rest(h, OWNER, null).call('client-plans.assign', { subAccountId: cedar, clientPlanId: limited.id }),
      'Cedar on it',
    );
    expect((await deliver(subscription.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${newId()}`, amountMicros: subscription.price.amountMicros, currency: subscription.price.currency, subscriptionId: subscription.id } })).ok, 'paid').toBe(true);
    const cedarOwner = rest(h, OWNER, 'Cedar');
    ok(await cedarOwner.call('contacts.create', { firstName: 'Last', email: `last-${newId()}@example.com` }), 'the last Contact the plan has room for');
    const csv = ['email,first name', ...[1, 2, 3].map((i) => `over-${i}-${newId().slice(-6)}@example.com,Over`)].join('\n');
    const outcomes = {
      'one more by hand': say(await cedarOwner.call('contacts.create', { firstName: 'Over', email: `over-${newId()}@example.com` })),
      'three more by import': say(await cedarOwner.call('contacts.import.start', { fileName: 'over.csv', contentBase64: Buffer.from(csv).toString('base64'), mapping: { email: 'email', 'first name': 'firstName' } })),
      'one more User': say(await cedarOwner.call('users.invite', { email: `seat-${newId()}@example.com`, role: { builtIn: 'user' } })),
    };
    await h.clock.advance(2_000);
    expect({ 'one more by hand': outcomes['one more by hand'] !== 'ok', 'one more User': outcomes['one more User'] !== 'ok', contacts: await live() }, JSON.stringify(outcomes)).toEqual({
      'one more by hand': true,
      'one more User': true,
      contacts: limit,
    });
  });
});

describe('a sign-up agrees to the terms of service and privacy policy', () => {
  it.each([
    ['left out', {}],
    ['false', { acceptTerms: false }],
    ['the text "false"', { acceptTerms: 'false' }],
    ['1', { acceptTerms: 1 }],
    ['null', { acceptTerms: null }],
  ])('regression: with acceptTerms %s, the sign-up is refused at acceptTerms and nothing is emailed', async (_, terms) => {
    const neutral = restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': '198.18.40.1' } }), host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });
    const email = `terms.${newId().slice(-8)}@terms-check.example`;
    const mark = h.fakes.email.sent.length;
    const input = signUpInput({ accountName: `Terms ${email}`, email });
    delete input['acceptTerms'];
    const out = await neutral.call('accounts.signup.create', { ...input, ...terms });
    const fields = out.ok ? [] : ((out.error as { fields?: { path: string; message: string }[] }).fields ?? []);
    expect({ code: out.ok ? 'ok' : out.error.code, field: fields.find((f) => f.path === 'acceptTerms')?.message ?? null }, JSON.stringify(out).slice(0, 300)).toEqual({
      code: 'invalid_input',
      field: 'Agree to the terms of service and privacy policy to sign up.',
    });
    await h.clock.advance(0);
    expect(h.fakes.email.sent.slice(mark).filter((m) => m.to.some((t) => t.toLowerCase() === email)), 'nothing is emailed').toEqual([]);
  });
});
