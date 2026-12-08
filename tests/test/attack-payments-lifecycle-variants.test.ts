// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AnyTool } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Harness, type ToolDeps } from '../src/index.ts';
import { ok, payAccount, topUp, usd } from './attack-payments.ts';
import { partialsNeverPassThePayment, refundGoesBackWhereItWasTaken } from './attack-payments-lifecycle.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

type Break = (tool: AnyTool, deps: ToolDeps) => AnyTool;

async function bootBroken(breaks: Record<string, Break>): Promise<Harness> {
  open = await boot({ engine: true, tools: (deps) => defaultTools(deps).map((tool) => breaks[tool.name]?.(tool, deps) ?? tool) });
  ok(await topUp(open, usd(200)), 'topping up the Wallet');
  await payAccount(open);
  return open;
}

const forgetsEarlierRefunds: Break = (tool, deps) => {
  let last: Promise<unknown> = Promise.resolve();
  return {
    ...tool,
    handler: (input, context) => {
      const run = last.then(async () => {
        await deps.pools.migrator.query('UPDATE payments.payments SET refunded_micros = 0 WHERE id = $1', [(input as { paymentId: string }).paymentId]);
        return tool.handler(input, context);
      });
      last = run.catch(() => undefined);
      return run;
    },
  };
};

const refundsOnTheDefault: Break = (tool, deps) => ({
  ...tool,
  handler: async (input, context) => {
    await deps.pools.migrator.query(
      `UPDATE payments.payments p SET payment_account_id = a.id
         FROM payments.accounts a
        WHERE p.id = $1 AND a.account_id = p.account_id AND a.sub_account_id = p.sub_account_id AND a.is_default`,
      [(input as { paymentId: string }).paymentId],
    );
    return tool.handler(input, context);
  },
});

describe('The Payments lifecycle attack checks catch broken variants', () => {
  it('partial refunds: each refund forgets the ones before it', async () => {
    const h = await bootBroken({ 'payments.refunds.create': forgetsEarlierRefunds });
    await expect(partialsNeverPassThePayment(h)).rejects.toThrow(/the provider refunded (180|270) USD of a 150 USD payment|of three 90 USD refunds of a 150 USD payment succeeded|the payment reads 0 USD refunded after one 90 USD refund/);
  });

  it('the account that took the payment: a refund goes out on the default of the day', async () => {
    const h = await bootBroken({ 'payments.refunds.create': refundsOnTheDefault });
    await expect(refundGoesBackWhereItWasTaken(h)).rejects.toThrow(/the refund names Payment account|The provider refused|refunding 80 USD/);
  });
});
