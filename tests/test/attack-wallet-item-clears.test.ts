// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { bootInjection, type Harness } from './attack-prompt-injection.ts';
import { OWNER, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type Item = { kind: string; createdAt: string; about: { kind: string; id: string } | null };
async function walletItems(subAccount: string | null, since: number): Promise<string[]> {
  const out = await rest(h, OWNER, subAccount).call('needs-attention.list', {});
  if (!out.ok) throw new Error(`reading Needs attention in ${subAccount ?? 'the Account'}: ${JSON.stringify(out.error)}`);
  return (out.data as { items: Item[] }).items.filter((i) => i.kind === 'wallet-empty' && Date.parse(i.createdAt) >= since).map((i) => `${i.about?.kind ?? '-'} ${i.about?.id ?? '-'}`);
}

it("regression: once the Wallet can pay again, the empty-Wallet item is gone from the Sub-account's Needs attention as well as the Account's", async () => {
  const since = h.clock.now();
  const raised = await attackCheck<{ status: string; walletItems: number }>('sending.ts', 'the send gate: a reply naming no Channel, the Wallet empty', { h, expect: acceptanceExpect });
  expect({ status: raised.status, raised: raised.walletItems }, 'the empty-Wallet send raising its item').toEqual({ status: 'blocked', raised: 1 });
  expect({ account: await walletItems(null, since), acme: await walletItems('Acme', since) }).toEqual({ account: [], acme: [] });
}, 5 * 60_000);
