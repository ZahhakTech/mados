// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { RelayLink } from '@mados/platform-module';
import type { SupplierRate, SupplierRates } from '@mados/wallet';

const MOST_MICROS = 999_999_999_999_999n;

export function relayRates(link: Pick<RelayLink, 'install'>, provider: string): SupplierRates {
  return {
    provider,
    async read() {
      const seam = link.install();
      if (seam === null) throw new Error('This install is connected to no relay');
      const readAt = new Date();
      const { providers } = await seam.rates();
      const sold = providers.find((p) => p.provider === provider);
      if (sold === undefined) return { provider, readAt, rates: [], complete: [], unpriced: [], failed: [] };
      const rates = sold.rates.map((r): SupplierRate => {
        if (!/^\d{1,40}$/.test(r.amount) || BigInt(r.amount) > MOST_MICROS || (r.kind !== 'usage' && r.kind !== 'fees')) throw new Error(`The relay's ${provider} rate for ${r.item} is not a price: ${JSON.stringify({ amount: r.amount, kind: r.kind })}`);
        const amount = BigInt(r.amount);
        return {
          item: r.item,
          cost: amount,
          ...(r.per === undefined ? {} : { per: r.per }),
          margin: r.kind,
          unit: r.unit,
          currency: r.currency,
          label: r.label,
          scope: r.scope,
          ...(r.route === undefined ? {} : { route: r.route }),
          parts: [{ amount, what: "the relay's price", source: 'relay', at: sold.readAt }],
        };
      });
      return { provider, readAt, rates, complete: sold.complete, unpriced: [], failed: [] };
    },
  };
}
