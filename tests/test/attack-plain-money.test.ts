// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { bootPayments, contact, OWNER, rest } from './attack-payments.ts';
import { fresh, pipeline, type PipelineOut } from './attack-opportunities.ts';

let h: Harness;
let deals: PipelineOut;
beforeAll(async () => {
  h = await bootPayments();
  deals = await pipeline(h);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Money = { amountMicros: number; currency: string };
const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message} ${JSON.stringify(o.error.fields ?? [])}`);
const data = <T>(o: Outcome): T | null => (o.ok ? (o.data as T) : null);

const surfaces = (): [string, Driver][] => [
  ['REST', rest(h, OWNER, 'Acme')],
  ['MCP', h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp')],
];

async function newDeal(d: Driver, value: Record<string, unknown>): Promise<Outcome> {
  const c = await contact(h);
  return d.call('opportunities.create', { name: fresh('Deal'), pipelineId: deals.id, stageId: deals.stages[0]?.id, contactId: c.id, value });
}

describe("an Opportunity's value", () => {
  it('regression: opportunities.create takes { amount: 500, currency: "USD" } as 500 USD, over REST and MCP, and opportunities.update takes { amount: 750.5 } as 750.50', async () => {
    const seen: Record<string, unknown> = {};
    for (const [surface, d] of surfaces()) {
      const made = await newDeal(d, { amount: 500, currency: 'USD' });
      const deal = data<{ id: string; value: Money }>(made);
      seen[`${surface} create`] = deal?.value ?? said(made);
      if (deal) {
        const changed = await d.call('opportunities.update', { id: deal.id, value: { amount: 750.5, currency: 'USD' } });
        seen[`${surface} update`] = data<{ value: Money }>(changed)?.value ?? said(changed);
      }
    }
    expect(seen).toEqual({
      'REST create': { amountMicros: 500_000_000, currency: 'USD' },
      'REST update': { amountMicros: 750_500_000, currency: 'USD' },
      'MCP create': { amountMicros: 500_000_000, currency: 'USD' },
      'MCP update': { amountMicros: 750_500_000, currency: 'USD' },
    });
  });

  it('regression: { amountMicros: 500000000, currency: "USD" } is still 500 USD, over REST and MCP', async () => {
    for (const [surface, d] of surfaces()) {
      const made = await newDeal(d, { amountMicros: 500_000_000, currency: 'USD' });
      expect(data<{ value: Money }>(made)?.value ?? said(made), surface).toEqual({ amountMicros: 500_000_000, currency: 'USD' });
    }
  });
});

describe("an invoice line's unitAmount", () => {
  const draft = async (unitAmount: Record<string, unknown>): Promise<Outcome> =>
    rest(h, OWNER, 'Acme').call('payments.invoices.create', { contactId: (await contact(h)).id, lines: [{ description: 'Work', unitAmount, quantity: 2 }] });

  it('regression: { amount: 80, currency: "USD" } on a line of 2 makes an invoice of 160 USD', async () => {
    const made = await draft({ amount: 80, currency: 'USD' });
    expect(data<{ total: Money }>(made)?.total ?? said(made)).toEqual({ amountMicros: 160_000_000, currency: 'USD' });
  });

  it('regression: { amountMicros: 80000000, currency: "USD" } on a line of 2 still makes 160 USD', async () => {
    const made = await draft({ amountMicros: 80_000_000, currency: 'USD' });
    expect(data<{ total: Money }>(made)?.total ?? said(made)).toEqual({ amountMicros: 160_000_000, currency: 'USD' });
  });
});

describe("a product's price", () => {
  const create = (amount: Record<string, unknown>): Promise<Outcome> => rest(h, OWNER, 'Acme').call('payments.products.create', { name: fresh('Kit'), prices: [{ amount }] });

  it('regression: { amount: 49, currency: "USD" } prices a product at 49 USD', async () => {
    const made = await create({ amount: 49, currency: 'USD' });
    expect(data<{ prices: { amount: Money }[] }>(made)?.prices[0]?.amount ?? said(made)).toEqual({ amountMicros: 49_000_000, currency: 'USD' });
  });

  it('regression: { amountMicros: 49000000, currency: "USD" } still prices it at 49 USD', async () => {
    const made = await create({ amountMicros: 49_000_000, currency: 'USD' });
    expect(data<{ prices: { amount: Money }[] }>(made)?.prices[0]?.amount ?? said(made)).toEqual({ amountMicros: 49_000_000, currency: 'USD' });
  });
});
