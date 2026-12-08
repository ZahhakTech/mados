// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { useCallback } from 'react';
import { ReadCache, useApi, useCachedToolRead, useSession, useToolQuery } from '../../api/api-context.tsx';
import type { ToolOutput } from '../../api/tools.generated.ts';
import type { ToolCallError } from '../../api/tools.ts';
import { useAllowed } from '../../api/boot.ts';
import { useCountryName } from '../../shared/country-picker.tsx';
import { addressLines } from '@mados/shared';

export type ListedProduct = ToolOutput<'payments.products.list'>['products'][number];

const CLIENT_READ = ['clients.get'] as const;

export function useBusiness(subAccountId: string): { name: string; address: string[]; currency: string | null; settled: boolean } {
  const { session } = useSession();
  const countryName = useCountryName();
  const may = useAllowed(CLIENT_READ);
  const readable = may.allowed ? may.allowed.has('clients.get') : null;
  const profile = useToolQuery('clients.get', readable === true ? { id: subAccountId } : null);
  const settled = profile.data !== undefined || profile.error !== null || readable === false || may.failed;
  const name = profile.data?.name ?? session?.subAccounts.find((s) => s.id === subAccountId)?.name ?? '';
  const place = profile.data?.address ?? null;
  const address = place ? addressLines(place, countryName) : [];
  return { name, address, currency: profile.data?.currency ?? null, settled };
}

export function useSellingCurrency(): string | null {
  return useSubAccountCurrency().currency;
}

export function useSubAccountCurrency(): { currency: string | null; error: ToolCallError | null; retry: () => void } {
  const settings = useToolQuery('payments.settings.get', {});
  return { currency: settings.data?.currency ?? null, error: settings.data ? null : settings.error, retry: () => void settings.refresh() };
}

export function useGivenCurrency(lines: readonly { priceId?: string; unitAmount?: { currency: string } }[] | undefined): { currency: string | null; error: ToolCallError | null; retry: () => void } {
  const typed = lines?.find((l) => l.unitAmount)?.unitAmount?.currency;
  const pricedIds = typed ? [] : (lines?.flatMap((l) => (l.priceId ? [l.priceId] : [])) ?? []);
  const catalogue = useAllProducts(pricedIds);
  const priced = pricedIds.map((id) => catalogue.prices.get(id)?.price.amount.currency).find((c) => c !== undefined);
  const place = useSubAccountCurrency();
  const saved = typed ?? priced;
  if (saved) return { currency: saved, error: null, retry: place.retry };
  return pricedIds.length === 0 || catalogue.complete ? place : { currency: null, error: null, retry: place.retry };
}

export function useAllProducts(priceIds?: readonly string[]) {
  const { cache, call } = useApi();
  const first = useToolQuery('payments.products.list', priceIds?.length === 0 ? null : { limit: 200 });
  const firstProducts = first.data?.products ?? [];
  const missing = priceIds ? new Set(priceIds) : null;
  if (missing) for (const product of firstProducts) for (const price of product.prices) missing.delete(price.id);
  const cursor = first.data?.cursor;
  const remainder = useCallback(async (input: { after: string; missing: string[] | null }) => {
    const products: ListedProduct[] = [];
    const seen = new Set<string>();
    const wanted = input.missing ? new Set(input.missing) : null;
    let next: string | null = input.after;
    const watch = ReadCache.key('payments.products.list', input);
    while (next !== null && !seen.has(next) && wanted?.size !== 0) {
      if (!cache.observed(watch)) throw new DOMException('The catalogue is no longer open.', 'AbortError');
      seen.add(next);
      const ask: { limit: number; cursor: string } = { limit: 200, cursor: next };
      const page: ToolOutput<'payments.products.list'> = await cache.share(ReadCache.key('payments.products.list', ask), () => call('payments.products.list', ask));
      for (const product of page.products) {
        products.push(product);
        if (wanted) for (const price of product.prices) wanted.delete(price.id);
      }
      next = page.cursor;
    }
    return { products, complete: next === null };
  }, [cache, call]);
  const tail = useCachedToolRead('payments.products.list', cursor && missing?.size !== 0 ? { after: cursor, missing: missing ? [...missing].sort() : null } : null, remainder);
  const products = [...firstProducts, ...(tail.data?.products ?? [])];
  const prices = new Map<string, { product: ListedProduct; price: ListedProduct['prices'][number] }>();
  for (const product of products) for (const price of product.prices) prices.set(price.id, { product, price });
  return { products, prices, complete: first.data !== undefined && (!cursor || tail.data?.complete === true) };
}
