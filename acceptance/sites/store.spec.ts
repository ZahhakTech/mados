// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as P from '../contracts/payments.ts';
import { product, usd, visitor as payer } from '../_support/payments.ts';
import {
  BIRCH_ADMIN, MISSING, S, USER, addressOf, asKim, call, done, forbiddenEach, open, project, publish, rest, sameRefusal, without,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'payments.products.create'];

export const uses: BindingFile['uses'] = {
  'sites.store.publish.ac1': [...BASE, 'payments.carts.update'],
  'sites.store.publish.ac2': [...BASE, 'payments.products.update'],
  'sites.store.publish.ac3': BASE,
  'sites.store.publish.ac4': [...BASE, 'payments.products.delete'],
  'sites.store.publish.ac5': BASE,
};

async function store(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], productIds: string[]) {
  const made = await project(h, expect, 'store', 'Acme store');
  await done(expect, rest(h, USER), S.StoreUpdate, { projectId: made.id, productIds }, 'choosing the products');
  return publish(h, expect, made);
}

export default {
  'sites.store.publish.ac1': async ({ h, expect }) => {
    const starter = await product(h, expect, { name: 'Starter kit', oneTime: usd(49), monthly: null });
    const pro = await product(h, expect, { name: 'Pro kit', oneTime: usd(99), monthly: null });
    const live = await store(h, expect, [starter.id, pro.id]);
    const home = (await open(h, addressOf(live))).body;
    expect.ok(home.includes(starter.name) && home.includes('49.00'), "'Starter kit' shows with its catalogue price");
    expect.ok(home.includes(pro.name) && home.includes('99.00'), "'Pro kit' shows with its catalogue price");
    const cart = await call(payer(h), P.CartUpdate, { items: [{ priceId: starter.prices[0]?.id ?? '', quantity: 1 }] });
    expect.ok(cart.ok && (cart.data as { total: { amountMicros: number } }).total.amountMicros === 49_000_000, 'the cart works');
  },
  'sites.store.publish.ac2': async ({ h, expect }) => {
    const starter = await product(h, expect, { name: 'Starter kit', oneTime: usd(49), monthly: null });
    const live = await store(h, expect, [starter.id]);
    await done(expect, rest(h, 'Owner of Harbor'), P.ProductUpdate, { id: starter.id, prices: [{ amount: usd(59) }] }, 'a new catalogue price');
    const page = (await open(h, addressOf(live, `/products/${starter.id}`))).body;
    expect.ok(page.includes('59.00') && !page.includes('49.00'), 'the store shows the new price without being republished');
  },
  'sites.store.publish.ac3': async ({ h, expect }) => {
    await product(h, expect, { name: 'Starter kit', monthly: null });
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, S.ProjectCreate, { type: 'store', name: `Store ${Date.now()}` }), 'creating a store'));
  },
  'sites.store.publish.ac4': async ({ h, expect }) => {
    const starter = await product(h, expect, { name: 'Starter kit', monthly: null });
    const pro = await product(h, expect, { name: 'Pro kit', monthly: null });
    const live = await store(h, expect, [starter.id, pro.id]);
    await done(expect, rest(h, 'Owner of Harbor'), P.ProductDelete, { id: pro.id }, "deleting 'Pro kit'");
    expect.equal((await open(h, addressOf(live, `/products/${pro.id}`))).status, 404, 'its old address answers not found');
    expect.ok(!(await open(h, addressOf(live))).body.includes(pro.name), 'and the store no longer lists it');
  },
  'sites.store.publish.ac5': async ({ h, expect }) => {
    const starter = await product(h, expect, { name: 'Starter kit', monthly: null });
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, S.ProjectCreate, { type: 'store', name: `Birch store ${Date.now()}` }, 'a Birch store');
    sameRefusal(expect, await call(birch, S.StoreUpdate, { projectId: theirs.id, productIds: [starter.id] }), await call(birch, S.StoreUpdate, { projectId: theirs.id, productIds: [MISSING] }), "adding Acme's 'Starter kit' to a Birch store");
  },
} satisfies Bindings;
