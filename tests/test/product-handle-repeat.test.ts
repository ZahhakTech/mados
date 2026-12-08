// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot, defaultTools, sensitiveStandIn } from '../src/index.ts';
import { checkTool } from '../src/invariants/index.ts';
import { ok, rest, type Product } from './attack-payments.ts';

it('checks repeated product creation with the seed from the release suite', async () => {
  const h = await boot({ tools: (deps) => [...defaultTools(deps), sensitiveStandIn()] });
  try {
    await checkTool(h, 'unchanged-save', 'payments.products.create', { seed: -1337274818 });
  } finally {
    await h.close();
  }
}, 180_000);

it('allows separate products with the same name and reserves a chosen handle for one product', async () => {
  const h = await boot();
  try {
    const owner = rest(h);
    const input = { name: 'Repair appointment', prices: [{ amount: { amountMicros: 5_000_000, currency: 'USD' } }] };
    const create = (data: typeof input & { seo?: { handle: string } }, operationId: string) =>
      owner.call('payments.products.create', data, { operationId });
    const first = ok<Product>(await create(input, 'product-handle-first'), 'create the first product');
    const second = ok<Product>(await create(input, 'product-handle-second'), 'create another product with the same name');
    expect(second.id).not.toBe(first.id);

    const chosen = { ...input, seo: { handle: 'repair-appointment' } };
    const product = ok<Product>(await create(chosen, 'product-handle-chosen'), 'create the product with a handle');
    const replay = ok<Product>(await create(chosen, 'product-handle-chosen'), 'replay the same create operation');
    expect(replay.id).toBe(product.id);
    const repeat = await create(chosen, 'product-handle-another');
    expect(repeat.ok).toBe(false);
    if (!repeat.ok) {
      expect(repeat.error.code).toBe('invalid_input');
      expect(repeat.error.fields?.map((f) => f.path)).toEqual(['seo.handle']);
    }
  } finally {
    await h.close();
  }
}, 180_000);
