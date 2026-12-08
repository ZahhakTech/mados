// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { NEUTRAL_HOST, boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { signUpWithCard } from '../src/sign-up.ts';

let h: Harness;
let n = 0;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
function ok<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  return outcome.data as T;
}

const neutral = (address: string): Driver =>
  restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-for': address } }), host: NEUTRAL_HOST, subAccountId: null, token: () => Promise.resolve(null) });

async function signedUp(kind: 'agency' | 'single-business'): Promise<{ id: string; email: string; name: string }> {
  const i = ++n;
  const email = `owner${i}.${Date.now().toString(36)}@plan-check.example`;
  const name = `Plan Check ${i} ${randomBytes(3).toString('hex')}`;
  const made = await signUpWithCard(h, neutral(`198.18.78.${i}`), { name: 'Tess', accountName: name, email, kind });
  return { id: made.id, email: made.email, name };
}

async function planOf(accountId: string): Promise<{ plan: string | null; limit: number | null; status: string | null; trialUsed: boolean | null; card: boolean }> {
  const { rows } = await h.pools.migrator.query<{ plan_id: string | null; status: string | null; trial_used: boolean | null; card_ref: string | null }>(
    'SELECT plan_id, status, trial_used, card_ref FROM billing.accounts WHERE account_id = $1',
    [accountId],
  );
  const plan = rows[0]?.plan_id ?? null;
  const limits = plan === null ? [] : (await h.pools.migrator.query<{ sub_account_limit: number | null }>('SELECT sub_account_limit FROM billing.plans WHERE id = $1', [plan])).rows;
  return { plan, limit: limits[0]?.sub_account_limit ?? null, status: rows[0]?.status ?? null, trialUsed: rows[0]?.trial_used ?? null, card: (rows[0]?.card_ref ?? null) !== null };
}

it('a business signing up for itself starts on Free with its card, its trial kept for a paid Plan', async () => {
  const at = await planOf((await signedUp('single-business')).id);
  expect(at).toEqual({ plan: 'free', limit: 1, status: 'active', trialUsed: false, card: true });
}, 5 * 60_000);

it('an agency signing up ("Clients I serve") starts on Free; moving to Studio starts its 14-day trial on the card, for 4 clients', async () => {
  const made = await signedUp('agency');
  const onFree = await planOf(made.id);
  const owner = (await h.signedIn(made.email, { subAccountId: null })).driver('rest');
  const moved = ok<{ billing: { status: string; plan: { id: string } | null; trialEndsAt: string | null }; invoice: unknown }>(
    await owner.call('billing.plan.change', { planId: 'studio' }),
    'moving to Studio with the card on file',
  );
  const trialDays = moved.billing.trialEndsAt === null ? null : Math.round((Date.parse(moved.billing.trialEndsAt) - h.clock.now()) / 86_400_000);
  expect({
    onFree,
    studio: { status: moved.billing.status, plan: moved.billing.plan?.id, trialDays, invoice: moved.invoice },
    now: await planOf(made.id),
  }).toEqual({
    onFree: { plan: 'free', limit: 1, status: 'active', trialUsed: false, card: true },
    studio: { status: 'trialing', plan: 'studio', trialDays: 14, invoice: null },
    now: { plan: 'studio', limit: 4, status: 'trialing', trialUsed: true, card: true },
  });
}, 5 * 60_000);

it('the Free agency keeps its own business when its Owner upgrades to open the first client workspace', async () => {
  const made = await signedUp('agency');
  const owner = (await h.signedIn(made.email, { subAccountId: null })).driver('rest');
  type Business = { id: string; name: string; operatingBusiness?: true };
  const businesses = async () => ok<{ clients: Business[] }>(await owner.call('clients.list', {}), 'view the agency businesses').clients.map(({ id, name, operatingBusiness }) => ({ id, name, operatingBusiness }));
  const original = await businesses();
  expect(original).toHaveLength(1);
  const own = original[0]!;
  expect(own).toMatchObject({ name: made.name, operatingBusiness: true });
  const ownCrm = (await h.signedIn(made.email, { subAccountId: own.id })).driver('rest');
  const isa = ok<{ id: string }>(await ownCrm.call('contacts.create', { firstName: 'Isa', lastName: 'Lane' }), 'use the agency CRM while on Free');
  const clientName = 'Alder Lane Florist';
  const attempt = await owner.call('clients.create', { name: clientName });
  expect(attempt.ok).toBe(false);
  expect(said(attempt)).toMatch(/Free/i);
  expect(said(attempt)).toMatch(/Studio/i);
  expect(await businesses()).toEqual(original);
  ok(await owner.call('billing.plan.change', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' }), 'upgrade the synthetic agency');
  const firstClient = ok<{ id: string }>(await owner.call('clients.create', { name: clientName }), 'open a workspace for the first client');
  const onStudio = await businesses();
  expect(onStudio).toHaveLength(2);
  expect(onStudio.filter((business) => business.operatingBusiness)).toEqual([own]);
  expect(onStudio.find((business) => business.id === firstClient.id)?.name).toBe(clientName);
  const clientCrm = (await h.signedIn(made.email, { subAccountId: firstClient.id })).driver('rest');
  expect((await clientCrm.call('contacts.get', { id: isa.id })).ok).toBe(false);
  expect(ok<{ id: string }>(await ownCrm.call('contacts.get', { id: isa.id }), 'reread the agency’s contact after the upgrade').id).toBe(isa.id);
}, 5 * 60_000);

it('two Owner visits to an empty legacy Free agency open one operating workspace and keep the first client behind the upgrade', async () => {
  const email = 'mira@foxglove-agency.example';
  const made = ok<{ id: string; brand: { host: string } }>(await h.staffOperator().driver('internal').call('accounts.create', {
    name: 'Foxglove Agency', kind: 'agency', ownerEmail: email,
  }), 'provision the empty agency');
  const token = async () => {
    await h.clock.advance(0);
    const mail = h.fakes.email.sent.find((message) => message.to.includes(email));
    const url = /https?:\/\/[^\s"'<>]+/.exec(mail?.text ?? '')?.[0];
    return url ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
  };
  await expect.poll(token, { timeout: 30_000 }).toBeTruthy();
  const visitor = restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: made.brand.host, subAccountId: null, token: () => Promise.resolve(null) });
  ok(await visitor.call('auth.invitations.accept', { token: await token(), password: 'a long synthetic password 2026' }), 'accept the agency Owner invitation');
  const owner = (await h.signedIn(email, { subAccountId: null })).driver('rest');
  ok(await owner.call('billing.subscription.start', { planId: 'free' }), 'start the shipped Free plan');
  type Business = { id: string; name: string; operatingBusiness?: true };
  const listed = async () => ok<{ clients: Business[] }>(await owner.call('clients.list', {}), 'read the agency businesses').clients;
  const home = async () => ok<{ canOpenOperatingBusiness?: true }>(await owner.call('account.home.get', {}), 'open the agency console');
  expect(await listed()).toHaveLength(0);
  expect((await home()).canOpenOperatingBusiness).toBe(true);
  expect(said(await owner.call('clients.create', { name: 'Foxglove Agency' }))).toMatch(/Free/i);
  const [first, second] = await Promise.all([owner.call('accounts.operating-business.open', {}), owner.call('accounts.operating-business.open', {})]);
  const own = ok<{ subAccountId: string }>(first, 'first Owner visit');
  expect(ok(second, 'concurrent Owner visit')).toEqual(own);
  expect(await listed()).toMatchObject([{ id: own.subAccountId, name: 'Foxglove Agency', operatingBusiness: true }]);
  expect((await home()).canOpenOperatingBusiness).toBeUndefined();
  expect(said(await owner.call('clients.create', { name: 'Hazel Street Books' }))).toMatch(/Free/i);
  expect((await planOf(made.id)).plan).toBe('free');
}, 5 * 60_000);
