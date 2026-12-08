// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { stripeProvider } from '@mados/payment-providers/stripe';

function synthetic(accounts: Record<string, Record<string, unknown>>) {
  let clock = Date.parse('2026-11-29T12:00:00Z');
  const reads: string[] = [];
  const state = { down: false };
  const adapter = stripeProvider({
    apiBase: 'https://stripe-provider.example',
    secretKey: 'sk_test_profile',
    publishableKey: 'pk_test_profile',
    hookBase: 'https://profile-hooks.example',
    eventSecret: 'local-event-fixture',
    linkKey: new Uint8Array(32),
    now: () => clock,
    fetch: async (address, init) => {
      if (state.down) throw new Error('connect ECONNREFUSED');
      const url = new URL(address);
      expect(init.method).toBe('GET');
      const account = /^\/v1\/accounts\/([^/]+)$/.exec(url.pathname)?.[1];
      if (account !== undefined) {
        reads.push(account);
        await Promise.resolve();
        const found = accounts[account];
        return found ? Response.json(found) : Response.json({ error: { type: 'invalid_request_error', message: 'No such account' } }, { status: 404 });
      }
      if (url.pathname === '/v1/country_specs/GB') return Response.json({ supported_payment_currencies: ['gbp', 'eur', 'usd'] });
      throw new Error(`the synthetic Stripe API has no ${url.pathname}`);
    },
  });
  const profile = (providerAccountId: string) => {
    if (!adapter.profile) throw new Error('the Stripe adapter has no profile');
    return adapter.profile(providerAccountId);
  };
  return { adapter, profile, reads, state, advance: (ms: number) => (clock += ms) };
}

it('names a connected account by its business, in its country, from the one read its currencies share', async () => {
  const stripe = synthetic({
    acct_bayside: { id: 'acct_bayside', country: 'GB', details_submitted: true, business_profile: { name: 'Bayside Dental Ltd' }, settings: { dashboard: { display_name: 'Bayside' } } },
  });
  const profile = stripe.profile;
  const [currencies, held] = await Promise.all([stripe.adapter.currencies('acct_bayside'), profile('acct_bayside')]);
  expect(held).toEqual({ name: 'Bayside Dental Ltd', country: 'GB' });
  expect(currencies).toEqual(['GBP', 'EUR', 'USD']);
  expect(stripe.reads, 'one read of the account for both').toEqual(['acct_bayside']);
  stripe.advance(59 * 60_000);
  expect(await profile('acct_bayside')).toEqual({ name: 'Bayside Dental Ltd', country: 'GB' });
  expect(stripe.reads, 'kept within the hour').toEqual(['acct_bayside']);
  stripe.advance(2 * 60_000);
  await profile('acct_bayside');
  expect(stripe.reads, 'read again after the hour').toEqual(['acct_bayside', 'acct_bayside']);
});

it('falls back to the dashboard name, and reads an account still onboarding again after a minute', async () => {
  const stripe = synthetic({ acct_harbour: { id: 'acct_harbour', country: 'GB', details_submitted: false, business_profile: { name: null }, settings: { dashboard: { display_name: 'Harbour Clinic' } } } });
  const profile = stripe.profile;
  expect(await profile('acct_harbour')).toEqual({ name: 'Harbour Clinic', country: 'GB' });
  stripe.advance(30_000);
  await profile('acct_harbour');
  expect(stripe.reads, 'kept for its minute').toEqual(['acct_harbour']);
  stripe.advance(31_000);
  await profile('acct_harbour');
  expect(stripe.reads, 'read again after it').toEqual(['acct_harbour', 'acct_harbour']);
});

it('answers nothing while Stripe is out of reach or the id is not an account, and asks again next time', async () => {
  const stripe = synthetic({ acct_kestrel: { id: 'acct_kestrel', country: 'GB', details_submitted: true, business_profile: { name: 'Kestrel Physio' } } });
  const profile = stripe.profile;
  stripe.state.down = true;
  expect(await profile('acct_kestrel')).toEqual({ name: null, country: null });
  expect(await stripe.adapter.currencies('acct_kestrel')).toEqual([]);
  stripe.state.down = false;
  expect(await profile('acct_kestrel'), 'asked again once Stripe answers').toEqual({ name: 'Kestrel Physio', country: 'GB' });
  expect(await profile('not an account id')).toEqual({ name: null, country: null });
  expect(await stripe.adapter.currencies('not an account id')).toEqual([]);
  expect(await profile('acct_unknown'), 'one Stripe does not know').toEqual({ name: null, country: null });
});
