// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { REBILL_KINDS, kindOf } from '../prices.ts';
import { type Deps, NOT_COPIED, PRINCIPALS, invalid, money, serviceFor } from './common.ts';
import type { SettingUndoTarget } from './settings.ts';
import { Currency, Id, Money } from './shapes.ts';
import { subWallet } from './views.ts';

export { REBILL_KINDS, kindOf, type RebillKind } from '../prices.ts';

export const REBILLING_KIND = 'wallet-rebilling';

const KindPrice = z.object({
  kind: z.enum(REBILL_KINDS),
  markupBps: z.number().int().min(10_000).max(1_000_000).nullable(),
});

const Price = z.object({ item: z.string(), kind: z.enum(REBILL_KINDS).nullable(), price: Money });

const OPENED = 1;

export function rebillingTools(deps: Deps): AnyTool[] {
  const apply = defineTool({
    name: 'wallet.rebilling.apply',
    title: "Apply a Sub-account's rebilling to the Wallet",
    description:
      "Answers a Sub-account's prices now, which the Wallet works out at each charge from the rebilling setting that wins for the Sub-account; its Sub-account Wallet opens from the committed setting when first read or spent. Only rebilling.set calls it, nested in the Sub-account it rebills.",
    input: z.object({ currency: Currency, kinds: z.array(KindPrice).min(1) }),
    output: z.object({ subAccountId: Id, currency: Currency, prices: z.array(Price) }),
    scope: 'sub-account',
    nestedIn: ['rebilling.set', 'clients.bulk.step'],
    tables: ['wallet.balance_row'],
    actionClass: 'reversible',
    undo: { tool: 'activity-log.undo' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'manage-settings' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{ currency: 'USD', kinds: [{ kind: 'texts', markupBps: 20_000 }] }],
    handler: async (input, context: ToolContext) => {
      const { accountId } = context.tenant;
      const subAccountId = context.tenant.subAccountId;
      if (subAccountId === null) throw invalid('subAccountId', 'Rebilling applies in one Sub-account.');
      context.activity.keep();
      const w = serviceFor(deps);
      if (input.kinds.some((k) => k.markupBps !== null) && (await w.perUsd(input.currency)) === null) {
        throw invalid(
          'currency',
          `A markup is worked out on our US dollar prices, converted at the European Central Bank's daily reference rate, and no rate for ${input.currency} can be read now. Rebill in US dollars, or in a currency the ECB publishes.`,
        );
      }
      const open = await subWallet(deps.migrator, accountId, subAccountId);
      if (open) await w.reloadPrices();
      const prices = open ? await w.rebilledPrices(subAccountId, accountId) : [];
      return {
        subAccountId,
        currency: input.currency,
        prices: prices.map((p) => ({ item: p.item, kind: kindOf(p.item), price: money(p.price, input.currency) })),
      };
    },
  });
  return [apply];
}

export function rebillingUndoTarget(deps: Deps): SettingUndoTarget {
  return {
    account: { module: 'billing', action: 'manage-settings' },
    async lockVersion(_db, place) {
      if (place.subAccountId === null) return null;
      return (await subWallet(deps.migrator, place.accountId, place.subAccountId)) ? OPENED : null;
    },
    restore() {
      return Promise.resolve({ version: OPENED });
    },
  };
}
