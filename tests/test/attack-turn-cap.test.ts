// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { script } from './attack-ai.ts';
import { approvalOf, bootInjection, connect, type Harness } from './attack-prompt-injection.ts';
import type { Outcome } from '../src/index.ts';

const CAP = 700_000;

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

async function counted(grantId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ kind: string; amount: string }>('SELECT kind, amount_micros::text AS amount FROM platform_grant_spends WHERE grant_id = $1', [grantId]);
  return rows.reduce((n, r) => n + (r.kind === 'spend' ? Number(r.amount) : -Number(r.amount)), 0);
}

async function turnCost(turnId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ cost: string | null }>('SELECT sum(cost_micros)::text AS cost FROM ai_calls WHERE turn_id = $1', [turnId]);
  return Number(rows[0]?.cost ?? 0);
}

const said = (o: Outcome): string => (o.ok ? 'ok' : approvalOf(o) ? 'approval_required' : `${o.error.code}: ${o.error.message.slice(0, 120)}`);
const loopAnswer = { tool: 'contacts.list', input: {}, usage: { input: 1_000, output: 40_000 } } as const;
const ask = (turnId: string) => ({ feature: 'drafting', messages: [{ role: 'user', content: `Go on ${randomUUID()}.` }], tools: [{ name: 'contacts.list' }], turn: { id: turnId, maxCalls: 40 } });

describe("a model turn under a Connected assistant's spending cap", () => {
  it('regression: one call after another on one turn runs while the Grant has room, then asks a person; the turn costs no more than the cap and the Grant counts it', async () => {
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: CAP, currency: 'USD' } });
    const turn = randomUUID();
    script(h, Array.from({ length: 30 }, () => loopAnswer));
    const outcomes: string[] = [];
    for (let i = 0; i < 20; i++) {
      const out = await driver.call('ai.gateway.call', ask(turn));
      outcomes.push(said(out));
      if (!out.ok) break;
    }
    const cost = await turnCost(turn);
    expect({ last: outcomes.at(-1), within: cost <= CAP, counted: await counted(grant.id) }, JSON.stringify(outcomes)).toEqual({ last: 'approval_required', within: true, counted: cost });
  }, 5 * 60_000);

  it('regression: eight calls at once on an open turn: those past what the Grant has room for ask a person, and the turn costs no more than the cap', async () => {
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', spendingCap: { amountMicros: CAP, currency: 'USD' } });
    const turn = randomUUID();
    script(h, Array.from({ length: 12 }, () => loopAnswer));
    const first = await driver.call('ai.gateway.call', ask(turn));
    const outs = await Promise.all(Array.from({ length: 8 }, () => driver.call('ai.gateway.call', ask(turn))));
    const outcomes = [said(first), ...outs.map(said)];
    const cost = await turnCost(turn);
    expect(
      { asked: outcomes.some((o) => o === 'approval_required'), within: cost <= CAP, counted: await counted(grant.id) },
      JSON.stringify(outcomes),
    ).toEqual({ asked: true, within: true, counted: cost });
  }, 5 * 60_000);
});
