// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { ToolError, type AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import { couponLimitHolds, otherSubAccountsMoneyIsMissing, renewalAppliesOnce, visitorPaysOnlyItsOwnInvoice } from './attack-payments.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  return open;
}

const isNotFound = (error: unknown) => error instanceof ToolError && error.body.code === 'not_found';

const readsAnySubAccount: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    try {
      return await tool.handler(input, context);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const { rows } = await deps.pools.migrator.query<{ sub_account_id: string }>('SELECT sub_account_id FROM payments.invoices WHERE id = $1', [(input as { id: string }).id]);
      const sub = rows[0]?.sub_account_id;
      if (!sub) throw error;
      const tenant = { ...context.tenant, subAccountId: sub };
      return deps.db.withTenantClient(tenant, (client) => tool.handler(input, { ...context, tenant, db: client }));
    }
  },
});

const paysById: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    const given = input as { id?: string; token?: string };
    if (given.id !== undefined && given.token !== undefined) {
      const { rows } = await deps.pools.migrator.query<{ pay_token: string }>('SELECT pay_token FROM payments.invoices WHERE id = $1', [given.id]);
      if (rows[0]) return tool.handler({ ...given, token: rows[0].pay_token }, context);
    }
    return tool.handler(input, context);
  },
});

const forgetsEvents: Break = (tool) => {
  const ingress = tool.ingress;
  if (!ingress) throw new Error(`${tool.name} takes no signed events`);
  return {
    ...tool,
    ingress: {
      ...ingress,
      verify: async (input, request) => {
        const verified = await ingress.verify(input, request);
        return verified === null ? null : { ...verified, eventId: `${verified.eventId}:${randomUUID()}` };
      },
    },
    handler: (input, context) => {
      const given = input as { payload: string };
      const event = JSON.parse(given.payload) as { id: string };
      return tool.handler({ ...given, payload: JSON.stringify({ ...event, id: `${event.id}:${randomUUID()}` }) }, context);
    },
  };
};

const ignoresCouponLimit: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    await deps.pools.migrator.query(
      'UPDATE payments.coupons SET max_redemptions = NULL WHERE (sub_account_id, upper(code)) IN (SELECT sub_account_id, upper(coupon_code) FROM payments.checkouts WHERE id = $1)',
      [(input as { id: string }).id],
    );
    return tool.handler(input, context);
  },
});

describe('The Payments attack checks catch broken variants', () => {
  it("another Sub-account's money: an invoice read finds Acme's from Birch", async () => {
    const h = await bootBroken({ 'payments.invoices.pdf': readsAnySubAccount });
    await expect(otherSubAccountsMoneyIsMissing(h)).rejects.toThrow(/payments\.invoices\.pdf from Birch/);
  });

  it("a visitor's page token: paying names another invoice by id", async () => {
    const h = await bootBroken({ 'payments.invoices.pay': paysById });
    await expect(visitorPaysOnlyItsOwnInvoice(h)).rejects.toThrow(/paid another invoice by its id/);
  });

  it('replayed events: every delivery of a renewal is applied', async () => {
    const h = await bootBroken({ 'payments.events.receive': forgetsEvents });
    await expect(renewalAppliesOnce(h)).rejects.toThrow(/moved the period end by (8\d|9\d) days/);
  });

  it("a coupon's limit: paying lifts it", async () => {
    const h = await bootBroken({ 'payments.checkouts.complete': ignoresCouponLimit });
    await expect(couponLimitHolds(h)).rejects.toThrow(/taken off 2 orders/);
  });
});
