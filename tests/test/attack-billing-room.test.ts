// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

const OWNER = 'Owner of Harbor';
const said = (outcome: Outcome) => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message.slice(0, 160)}`);

describe("a Plan's room, asked for at once", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot({ template: await acceptanceTemplate(), engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  it("regression: two clients.resume at once both take a Plan's last room, opening more Sub-accounts than it holds", async () => {
    const harbor = h.world.account('Harbor').id;
    const owner = h.as(OWNER, { subAccount: null }).driver('rest');
    const open = async () => (await h.pools.admin.query<{ id: string; name: string }>('SELECT id, name FROM sub_accounts WHERE account_id = $1 AND deleted_at IS NULL AND paused_at IS NULL ORDER BY name', [harbor])).rows;
    let before = await open();
    for (let i = before.length; i < 5; i++) {
      const made = await owner.call('clients.create', { name: `Room ${i} ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' });
      if (!made.ok) throw new Error(`adding a client: ${said(made)}`);
    }
    before = await open();
    const paused: string[] = [];
    for (const s of before.slice(3)) {
      const out = await owner.call('clients.pause', { id: s.id });
      if (!out.ok) throw new Error(`pausing ${s.name}: ${said(out)}`);
      paused.push(s.id);
    }
    const started = await owner.call('billing.subscription.start', { planId: 'studio', paymentMethodToken: 'fake_pm_visa_4242' });
    if (!started.ok) throw new Error(`starting Studio: ${said(started)}`);
    const [a, b] = paused;
    if (!a || !b) throw new Error('two Sub-accounts were not paused');
    const rounds: { results: string[]; open: number }[] = [];
    for (let k = 0; k < 8; k++) {
      const results = await Promise.all([owner.call('clients.resume', { id: a }), owner.call('clients.resume', { id: b })]);
      const after = await open();
      rounds.push({ results: results.map((r) => (r.ok ? 'ok' : r.error.code)).sort(), open: after.length });
      for (const id of [a, b]) if (after.some((x) => x.id === id)) await owner.call('clients.pause', { id });
    }
    expect(rounds.filter((r) => r.open > 4), JSON.stringify(rounds)).toEqual([]);
  }, 5 * 60_000);
});

describe('an Account a sign-up made, on Free', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot({ template: await acceptanceTemplate(), engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  it('a Free agency signed up with a card keeps its own workspace and needs Studio for the first client', async () => {
    const out = await attackCheck<{ plan: string; ownKept: boolean; first: string; second: string; seeded: string }>('billing-room.ts', 'a Free agency attempts two client workspaces; a seeded account on no Plan adds one', { h, expect: acceptanceExpect });
    expect(out).toEqual({ plan: 'free active', ownKept: true, first: 'Free holds 1: upgrade to Studio', second: 'Free holds 1: upgrade to Studio', seeded: 'ok' });
  }, 5 * 60_000);
});
