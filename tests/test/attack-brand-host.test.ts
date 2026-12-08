// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNED_OUT } from '@mados/shared';
import { restDriver, type Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function visitorOn(host: string, input: Record<string, unknown> = {}): Promise<Outcome> {
  return restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(null) }).call('brands.theme.get', input);
}

const VISITOR_KEYS = ['appHost', 'colours', 'css', 'defaultLocale', 'faviconUrl', 'googleAppName', 'logoUrl', 'name', 'platformPrivacyUrl', 'portalHost', 'privacyUrl', 'termsUrl', 'words'];

function brandOf(account: string) {
  const id = h.world.account(account).id;
  const brand = h.world.brands.find((b) => b.accountId === id && b.isDefault) ?? h.world.brands.find((b) => b.accountId === id);
  if (!brand) throw new Error(`${account} has no Brand`);
  return brand;
}

function themeOf(outcome: Outcome, what: string): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`${what}: refused ${JSON.stringify(outcome.error)}`);
  return outcome.data as Record<string, unknown>;
}

describe("a visitor's look of the Brand of the host", () => {
  it("regression: on a Brand's app host and portal host a visitor reads that Brand's look alone, with exactly the visitor's keys and no Brand id", async () => {
    for (const account of ['Harbor', 'Juniper']) {
      const brand = brandOf(account);
      const theme = themeOf(await visitorOn(brand.host), `a visitor on ${brand.host}`);
      expect(theme['name'], `${brand.host} answers its own Brand`).toBe(brand.name);
      expect(Object.keys(theme).sort(), `${brand.host}: the visitor's keys, no brandId`).toEqual(VISITOR_KEYS);
      if (brand.portalHost !== null) {
        const portal = themeOf(await visitorOn(brand.portalHost), `a visitor on ${brand.portalHost}`);
        expect([portal['name'], 'brandId' in portal], `${brand.portalHost} answers the same Brand, without its id`).toEqual([brand.name, false]);
      }
    }
  }, 120_000);

  it("regression: nothing in the input makes a visitor read another host's Brand", async () => {
    const harbor = brandOf('Harbor');
    const juniper = brandOf('Juniper');
    expect(harbor.name, 'two Brands with names of their own').not.toBe(juniper.name);
    const named = await visitorOn(juniper.host, { brandId: harbor.id, host: harbor.host, accountId: harbor.accountId });
    if (named.ok) expect((named.data as Record<string, unknown>)['name'], "naming Harbor's Brand on Juniper's host still answers Juniper's").toBe(juniper.name);
    else expect(named.error.code, 'or the input is refused').toBe('invalid_input');
  }, 120_000);

  it('on a host no Brand holds, a visitor is refused as unauthenticated, never given the default Brand', async () => {
    for (const host of ['127.0.0.1', 'localhost', 'app.nobody-holds-this.example']) {
      const response = await h.api.fetch(new Request(`http://${host}/brands/theme/get`));
      expect(response.status, host).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(response.headers.get('content-type')).toMatch(/^application\/json\b/);
      expect(await response.json()).toEqual({ error: { code: 'unauthenticated', message: SIGNED_OUT } });
    }
  }, 120_000);
});
