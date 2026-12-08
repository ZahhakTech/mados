// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineTool, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { kindOf } from '../prices.ts';
import { type Deps, NOT_COPIED, PRINCIPALS, USD, money, serviceFor } from './common.ts';

const RateOut = z.object({
  item: z.string().describe('The price book item usage is charged as: sms.out, voice.out.us.alaska, number.local.month.gb'),
  kind: z.enum(['texts', 'calls', 'email', 'ai', 'numbers', 'other']).describe('What it is for, as rebilling groups usage'),
  label: z.string().describe('The route in words'),
  unit: z.string().describe('What one unit is: segment, message, minute, month, fee, lookup or drop'),
  per: z.number().int().describe('How many units the price is for'),
  price: z.object({ amountMicros: z.number().int(), currency: z.string() }).describe('Our price for `per` units, carrier fees included, in millionths of US dollars'),
  effectiveFrom: z.string().describe('When this price took effect'),
  holdsUntil: z.string().nullable().describe('Until when it prices new usage unless the import confirms it again'),
  route: z.object({ destinationPrefixes: z.array(z.string()), callerPrefixes: z.array(z.string()) }).nullable().describe("A call route's number prefixes: the destination's, and the caller's (ALL for any)"),
});

export function rateTools(deps: Deps): AnyTool[] {
  const list = defineTool({
    name: 'wallet.rates.list',
    title: 'List usage rates',
    description:
      'Use this to see what usage costs from the Wallet now: every rate we publish for texts, MMS, call minutes, a number’s month, A2P fees and lookups, at the price to this Account (its Plan’s margins), in millionths of US dollars, carrier fees included, each with its route, the date it took effect and until when it holds. A route with no rate here has no price, and its usage is refused. Narrow it by kind or by an item’s start (sms.out).',
    askedAs: ['rates', 'price list', 'usage prices', 'what does a text cost', 'call price', 'number price'],
    input: z.object({
      kind: z.enum(['texts', 'calls', 'numbers']).optional(),
      item: z.string().max(64).optional().describe('Only items starting with this'),
    }),
    output: z.object({ rates: z.array(RateOut), asOf: z.string() }),
    scope: 'account',
    tables: [],
    actionClass: 'read',
    undo: { none: 'A read changes nothing.' },
    caps: {},
    spends: false,
    permission: { module: 'billing', action: 'view' },
    principals: PRINCIPALS,
    sensitive: false,
    consent: false,
    exposure: 'all',
    copy: NOT_COPIED,
    examples: [{}, { kind: 'texts' }],
    mcp: { core: false },
    handler: async (input, context) => {
      const w = serviceFor(deps);
      await w.reloadPrices();
      const at = w.cfg.clock();
      const rates = (await w.rates(at, context.tenant.accountId))
        .filter((r) => (input.item === undefined || r.item.startsWith(input.item)) && (input.kind === undefined || kindOf(r.item) === input.kind))
        .map((r) => ({
          item: r.item,
          kind: kindOf(r.item) ?? ('other' as const),
          label: r.detail.label,
          unit: r.detail.unit,
          per: Number(r.per),
          price: money(r.price, USD),
          effectiveFrom: r.validFrom.toISOString(),
          holdsUntil: r.freshUntil === null ? null : r.freshUntil.toISOString(),
          route: r.detail.route === undefined ? null : { destinationPrefixes: r.detail.route.destinationPrefixes, callerPrefixes: r.detail.route.originationPrefixes },
        }));
      return { rates, asOf: at.toISOString() };
    },
  });
  return [list];
}
