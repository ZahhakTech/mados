// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ wallet: { limits: { topUpDaily: 1_000_000_000_000n } } });
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const call = (subAccount: string) => async (tool: string, input: unknown): Promise<Record<string, unknown>> => {
  const scope = h.registry.get(tool)?.scope;
  const outcome = await h.as('Owner of Harbor', { subAccount: scope === 'account' ? null : subAccount }).driver('rest').call(tool, input);
  if (!outcome.ok) throw new Error(`${tool} failed: ${JSON.stringify(outcome.error)}`);
  return outcome.data as Record<string, unknown>;
};

it("regression: undoing the first alert level set on a Sub-account Wallet leaves it with no level, as it was", async () => {
  const acme = h.world.subAccount('Acme').id;
  const make = h.makers['wallet.client-topups:subAccount'];
  if (!make) throw new Error('the Wallet module file makes no rebilled client');
  await h.as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } });
  await make({ tool: 'wallet.alerts.update', field: 'subAccountId', fakes: h.fakes, subAccountId: acme, made: {}, call: call('Acme') });
  const rest = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const set = await rest.call('wallet.alerts.update', { level: { amountMicros: 20_000_000, currency: 'USD' } });
  expect(set.ok, JSON.stringify(set)).toBe(true);
  const entryId = set.ok ? set.operation?.entryId : undefined;
  const undone = await rest.call('activity-log.undo', { entryId });
  const after = await rest.call('wallet.get', {});
  const level = after.ok ? (after.data as { subAccountWallet?: { alertLevel?: unknown } | null }).subAccountWallet?.alertLevel ?? null : 'unread';
  expect({ undone: undone.ok ? 'ok' : undone.error.code, level }).toEqual({ undone: 'ok', level: null });
}, 300_000);
