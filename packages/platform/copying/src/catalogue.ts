// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { JsonObject } from '@mados/outbox';
import { CallFailed, type SetupCaller } from './caller.ts';
import type { BindingNeed, Listed, Made, Placement, Ref, SetupKind } from './kinds.ts';
import { fieldDifferences, holds, isObject, json, plain, str } from './shape.ts';

const idKey = (kind: string, id: string): string => `${kind}:${id}`;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const PAYMENT_ACCOUNT: BindingNeed = { kind: 'payment-account', name: 'payment-account' };

interface CopyOut {
  id: string;
  parts: Record<string, string>;
  warnings: string[];
}

const offerProducts = new WeakMap<SetupCaller, Promise<Set<string>>>();

function productsOfOffers(c: SetupCaller): Promise<Set<string>> {
  let found = offerProducts.get(c);
  if (!found) {
    found = (async () => {
      let offers: { productId?: string | null }[] = [];
      try {
        offers = (await c.call<{ offers: { productId?: string | null }[] }>('memberships.offers.list', {}, 'offers')).offers;
      } catch (error) {
        if (!(error instanceof CallFailed)) throw error;
      }
      return new Set(offers.map((o) => o.productId).filter((id): id is string => typeof id === 'string'));
    })();
    offerProducts.set(c, found);
  }
  return found;
}

async function sellableProducts(c: SetupCaller): Promise<Listed[]> {
  const out: Listed[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const got: { products: Listed[]; cursor: string | null } = await c.call('payments.products.list', plain({ limit: 200, cursor: cursor ?? undefined }), `list:${page}`);
    for (const p of got.products) out.push({ id: p.id, name: p.name });
    cursor = got.cursor;
    if (cursor === null) break;
  }
  const ofOffers = await productsOfOffers(c);
  return out.filter((p) => !ofOffers.has(p.id));
}

interface ProductCopyOut extends CopyOut {
  paymentAccountId: string | null;
  prices: { active: boolean }[];
}

async function paymentReady(c: SetupCaller): Promise<boolean> {
  try {
    const got = await c.call<{ accounts?: { status?: string }[] }>('payments.accounts.list', {}, 'payment-accounts');
    return (got.accounts ?? []).some((a) => a.status === 'ready');
  } catch (error) {
    if (error instanceof CallFailed) return true;
    throw error;
  }
}

async function productLacks(c: SetupCaller, name: string): Promise<string[]> {
  return (await paymentReady(c)) ? [] : [`No Payment account here is ready to take payments, so "${name}" sells nowhere until one is connected in Payments.`];
}

const productMade = async (c: SetupCaller, name: string, made: ProductCopyOut): Promise<Made> => {
  const warnings = await productLacks(c, name);
  return { id: made.id, enabled: made.paymentAccountId !== null && made.prices.some((p) => p.active), parts: made.parts, ...(warnings.length > 0 ? { warnings } : {}) };
};

const product: SetupKind = {
  kind: 'product',
  module: 'payments',
  label: 'product',
  check: (d) =>
    isObject(d) && typeof d['name'] === 'string' && Array.isArray(d['prices'])
      ? null
      : 'A product is { "name", "prices": [{ "amount": { "amountMicros", "currency" }, "recurring"? }], "options"?, "variants"? }, as payments.products.export answers it.',
  bindingsOf: () => [PAYMENT_ACCOUNT],
  list: sellableProducts,
  async export(c, id) {
    const got = await c.call<{ id: string; definition: JsonObject }>('payments.products.export', { id }, `export:${id}`);
    if ((await productsOfOffers(c)).has(got.id)) {
      throw new Error(`"${str(got.definition['name']) ?? id}" is the product a membership Offer sells, so it copies with its Offer, never on its own. Choose that Offer (kind membership-offer) instead.`);
    }
    return { kind: 'product', sourceId: got.id, name: str(got.definition['name']) ?? '', definition: got.definition, refs: [], bindings: [PAYMENT_ACCOUNT] };
  },
  async create(c, name, d) {
    return productMade(c, name, await c.call<ProductCopyOut>('payments.products.copy', { definition: d, name }, `create:${name}`));
  },
  async replace(c, id, name, d, at) {
    return productMade(c, name, await c.call<ProductCopyOut>('payments.products.copy', { definition: d, name, into: id, parts: at.parts }, `replace:${id}`));
  },
  lacks: (c, name) => productLacks(c, name),
  differences: fieldDifferences,
};

const paid = (d: JsonObject): boolean => list(d['plans']).some((p) => isObject(p) && isObject(p['amount']) && Number(p['amount']['amountMicros'] ?? 0) > 0);

function placedOffer(d: JsonObject, at: Placement): JsonObject {
  const items = list(d['items']).flatMap((item) => {
    if (!isObject(item) || item['kind'] !== 'course' || typeof item['id'] !== 'string') return [];
    const mine = at.ids.get(idKey('course', item['id']));
    return mine === undefined ? [] : [{ kind: 'course', id: mine }];
  });
  const upsell = str(d['upsellOfferId']);
  return json({ ...d, items, upsellOfferId: upsell === null ? null : (at.ids.get(idKey('membership-offer', upsell)) ?? null) });
}

async function offerLacks(c: SetupCaller, name: string, d: JsonObject): Promise<string[]> {
  if (!paid(d) || (await paymentReady(c))) return [];
  return [`"${name}" has paid plans, but no Payment account here is ready to take them: connect one in Payments before it is published.`];
}

const offerMade = async (c: SetupCaller, name: string, d: JsonObject, made: CopyOut): Promise<Made> => {
  const warnings = await offerLacks(c, name, d);
  return { id: made.id, enabled: true, parts: made.parts, ...(warnings.length > 0 ? { warnings } : {}) };
};

const membershipOffer: SetupKind = {
  kind: 'membership-offer',
  module: 'memberships',
  label: 'Offer',
  check: (d) => (isObject(d) && typeof d['name'] === 'string' ? null : 'An Offer is { "name", "items": [{ "kind": "course", "id" }], "plans": [{ "name", "amount", "recurring"?, "trialDays"? }], ... }, as memberships.offers.export answers it.'),
  bindingsOf: (d) => (paid(d) ? [PAYMENT_ACCOUNT] : []),
  tellsCopies: (d) => holds(d['items']),
  async list(c) {
    return (await c.call<{ offers: Listed[] }>('memberships.offers.list', {}, 'list')).offers.map((o) => ({ id: o.id, name: o.name }));
  },
  async export(c, id) {
    const got = await c.call<{ id: string; definition: JsonObject }>('memberships.offers.export', { id }, `export:${id}`);
    const d = got.definition;
    const refs: Ref[] = list(d['items']).flatMap((item) => (isObject(item) && item['kind'] === 'course' && typeof item['id'] === 'string' ? [{ kind: 'course', id: item['id'] }] : []));
    const upsell = str(d['upsellOfferId']);
    if (upsell !== null && upsell !== got.id) refs.push({ kind: 'membership-offer', id: upsell });
    return { kind: 'membership-offer', sourceId: got.id, name: str(d['name']) ?? '', definition: d, refs, bindings: paid(d) ? [PAYMENT_ACCOUNT] : [] };
  },
  async create(c, name, d, at) {
    return offerMade(c, name, d, await c.call<CopyOut>('memberships.offers.copy', { definition: placedOffer(d, at), name }, `create:${name}`));
  },
  async replace(c, id, name, d, at) {
    return offerMade(c, name, d, await c.call<CopyOut>('memberships.offers.copy', { definition: placedOffer(d, at), name, into: id }, `replace:${id}`));
  },
  lacks: (c, name, d) => offerLacks(c, name, d),
  differences: fieldDifferences,
};

export const CATALOGUE_KINDS: readonly SetupKind[] = [product, membershipOffer];
