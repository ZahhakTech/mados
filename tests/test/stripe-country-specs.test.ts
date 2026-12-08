// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ProviderRefusal, opensIn } from '@mados/payment-providers';
import { stripeProvider } from '@mados/payment-providers/stripe';
import { expect, it } from 'vitest';

const PAGES = [
  ['AT', 'AU', 'BE', 'CA', 'DE'],
  ['FR', 'GB', 'US'],
];

function synthetic() {
  let clock = Date.parse('2026-11-29T12:00:00Z');
  const reads: string[] = [];
  const state = { down: false };
  const adapter = stripeProvider({
    apiBase: 'https://stripe-countries.example',
    secretKey: 'sk_test_countries',
    publishableKey: 'pk_test_countries',
    hookBase: 'https://countries-hooks.example',
    eventSecret: 'local-event-fixture',
    linkKey: new Uint8Array(32),
    now: () => clock,
    fetch: (address, init) => {
      if (state.down) return Promise.reject(new Error('connect ECONNREFUSED'));
      const url = new URL(address);
      if (url.pathname === '/v1/country_specs' && init.method === 'GET') {
        const after = url.searchParams.get('starting_after');
        reads.push(after ?? 'first');
        const page = after === null ? 0 : PAGES.findIndex((_, i) => PAGES[i - 1]?.at(-1) === after);
        const data = (PAGES[page] ?? []).map((id) => ({ id, object: 'country_spec' }));
        return Promise.resolve(Response.json({ object: 'list', data, has_more: page < PAGES.length - 1 }));
      }
      if (url.pathname === '/v2/core/accounts' && init.method === 'POST') {
        return Promise.resolve(
          Response.json(
            { error: { type: 'invalid_request_error', code: 'capability_not_available_in_platform_country', param: 'configuration.merchant.capabilities', message: 'card_payments is not available to accounts in FR on a platform in your country.' } },
            { status: 400 },
          ),
        );
      }
      return Promise.reject(new Error(`the synthetic Stripe API has no ${init.method ?? 'GET'} ${url.pathname}`));
    },
  });
  return { adapter, reads, state, advance: (ms: number) => (clock += ms) };
}

it('lists the countries Stripe names in its country specs, every page, read once and kept a day', async () => {
  const stripe = synthetic();
  const listed = await stripe.adapter.countries?.();
  expect(listed).toEqual(['AT', 'AU', 'BE', 'CA', 'DE', 'FR', 'GB', 'US']);
  expect({ gb: await opensIn(stripe.adapter, 'gb'), ge: await opensIn(stripe.adapter, 'GE') }).toEqual({ gb: true, ge: false });
  expect(stripe.reads, 'both pages, once').toEqual(['first', 'DE']);
  stripe.advance(23 * 3_600_000);
  await stripe.adapter.countries?.();
  expect(stripe.reads, 'kept within the day').toEqual(['first', 'DE']);
  stripe.advance(2 * 3_600_000);
  await stripe.adapter.countries?.();
  expect(stripe.reads, 'read again after it').toEqual(['first', 'DE', 'first', 'DE']);
});

it('says nothing while Stripe is out of reach, so no country is refused for it, and asks again after five minutes', async () => {
  const stripe = synthetic();
  stripe.state.down = true;
  expect({ list: await stripe.adapter.countries?.(), ge: await opensIn(stripe.adapter, 'GE') }).toEqual({ list: null, ge: null });
  stripe.state.down = false;
  stripe.advance(60_000);
  expect(await stripe.adapter.countries?.(), 'kept briefly').toBeNull();
  stripe.advance(5 * 60_000);
  expect(await stripe.adapter.countries?.(), 'asked again').toEqual(['AT', 'AU', 'BE', 'CA', 'DE', 'FR', 'GB', 'US']);
});

it("keeps Stripe's own refusal, its code and words, of an account in a country its specs list", async () => {
  const stripe = synthetic();
  const refused = await stripe.adapter.connect({ accountId: 'acc', subAccountId: 'sub', label: null, country: 'FR' }).then(
    () => null,
    (error: unknown) => error,
  );
  expect({ listed: await opensIn(stripe.adapter, 'FR'), refused: refused instanceof ProviderRefusal ? { code: refused.code, message: refused.message } : refused }).toEqual({
    listed: true,
    refused: { code: 'capability_not_available_in_platform_country', message: 'card_payments is not available to accounts in FR on a platform in your country.' },
  });
});
