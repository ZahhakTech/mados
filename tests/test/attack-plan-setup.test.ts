// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { startPlanSetup } from '@mados/account';
import type { Runtime } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('plan set-up after an outage', () => {
  it('regression: a paid sign-up that came while the plan-setup worker was down for an hour is never set up when it starts again', async () => {
    const harbor = h.world.account('Harbor').id;
    const event = async (minutesAgo: number) => {
      const id = randomUUID();
      await h.pools.migrator.query(
        `INSERT INTO outbox_events (event_id, account_id, kind, event_type, schema_version, data, created_at)
         VALUES ($1, $2, 'business', 'client-plans.signup.paid', 1, $3, clock_timestamp() - make_interval(mins => $4))`,
        [id, harbor, JSON.stringify({ setUp: 'true', signupId: randomUUID(), clientPlanId: randomUUID() }), minutesAgo],
      );
      return id;
    };
    const taken = await event(120);
    await h.pools.migrator.query("INSERT INTO outbox_receipts (consumer, event_id, account_id) VALUES ('account.plan-setup', $1, $2)", [taken, harbor]);
    const missed = await event(60);
    const asked: string[] = [];
    const runtime = {
      run: (tool: string, _input: unknown, options: { operationId?: string }) => {
        asked.push(`${tool} ${options.operationId ?? ''}`);
        return Promise.resolve({ ok: true, data: {} });
      },
    } as unknown as Runtime;
    const worker = startPlanSetup({ migrator: h.pools.migrator, runtime: () => runtime, pollMs: 60_000 });
    try {
      await worker.settle();
    } finally {
      await worker.stop();
    }
    const receipt = await h.pools.migrator.query("SELECT 1 FROM outbox_receipts WHERE consumer = 'account.plan-setup' AND event_id = $1", [missed]);
    expect({ asked: asked.filter((a) => a.includes(missed)).length, receipted: receipt.rows.length }).toEqual({ asked: 1, receipted: 1 });
  }, 5 * 60_000);
});
