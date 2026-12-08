// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCEPTANCE_STAGE, LIST_STAGE, acceptanceTemplate, loadFeatureLists, runAcceptance } from '../src/acceptance/index.ts';
import type { AcceptancePool, FeatureStatus } from '../src/acceptance/runner.ts';
import { boot, type Harness } from '../src/index.ts';
import { aiReservationIds, aiUsage, mark, ok, reservation, rest, script, until } from './attack-ai.ts';
import { readyToText } from './attack-bulk-send.ts';

const USER = 'Sam';
const CHARGED = ['settled', 'charged', 'charged_late'];
const NAMED = (process.env['E2E_RELAY_FEATURES'] ?? '').split(',').filter(Boolean);
const LANES = Number(process.env['E2E_RELAY_LANES'] ?? (process.env['MADOS_ON_TEST_MACHINE'] === '1' ? 6 : 3));

function memoryPool(): AcceptancePool & { done: Map<string, FeatureStatus> } {
  const taken = new Set<string>();
  const done = new Map<string, FeatureStatus>();
  return {
    done,
    claim: (id) => !taken.has(id) && taken.add(id).has(id),
    read: (id) => done.get(id),
    publish: (id, status) => void done.set(id, status),
    pollMs: 200,
  };
}

describe("AI's acceptance features with our model behind the relay", () => {
  it('every step that runs passes, as it does directly, and every attempt on our model went through the relay', async () => {
    const root = workspaceRoot();
    const first = await boot();
    const tools = first.registry.tools.map((tool) => tool.name);
    await first.close();
    const template = await acceptanceTemplate();
    const list = loadFeatureLists(path.join(root, 'features')).find((l) => l.module === 'ai');
    const all = (list?.features ?? []).map((f) => f.id);
    expect(all.length, "the AI list's features").toBeGreaterThan(30);
    const ids = new Set(NAMED.length > 0 ? all.filter((id) => NAMED.includes(id)) : all);

    const pool = memoryPool();
    const seen: { ours: () => number; relayed: () => number; refused: () => number }[] = [];
    const lane = () =>
      runAcceptance({
        root,
        tools,
        stage: ACCEPTANCE_STAGE,
        listStage: LIST_STAGE,
        pool,
        only: (f) => ids.has(f.id),
        othersPass: true,
        boot: async () => {
          const h = await boot({ template, engine: true, relay: { ai: true } });
          seen.push({
            ours: () => h.fakes.ai.calls.filter((c) => c.key === 'platform').length,
            relayed: () => h.fakes.relay.calls.filter((c) => c.ran && c.seam === 'ai.model').length,
            refused: () => h.fakes.relay.calls.filter((c) => c.status !== 200).length,
          });
          return h;
        },
      });
    await Promise.all(Array.from({ length: LANES }, lane));

    const results = [...ids].map((id) => [id, pool.done.get(id)] as const);
    expect(results.filter(([, s]) => s === undefined).map(([id]) => id), 'features never run').toEqual([]);
    const steps = results.flatMap(([id, s]) => Object.entries(s?.steps ?? {}).map(([step, r]) => ({ key: `${id}.${step}`, ...r })));
    expect(steps.filter((s) => s.result === 'fail' || s.result === 'blocked').map((s) => `${s.key}: ${s.result}: ${(s.reason ?? '').split('\n')[0]?.slice(0, 300) ?? ''}`), 'steps that fail or are held back through the relay').toEqual([]);
    const passed = steps.filter((s) => s.result === 'pass').length;
    console.log(`AI through the relay: ${passed} steps pass of ${steps.length} (${JSON.stringify(Object.fromEntries(['unbound', 'ui', 'deferred', 'not-built'].map((r) => [r, steps.filter((s) => s.result === r).length])))})`);
    expect(passed, 'steps that passed').toBeGreaterThan(NAMED.length > 0 ? 0 : 150);

    const ours = seen.reduce((n, s) => n + s.ours(), 0);
    const relayed = seen.reduce((n, s) => n + s.relayed(), 0);
    expect(relayed, 'attempts the relay ran on our model').toBeGreaterThan(NAMED.length > 0 ? 0 : 100);
    expect(relayed, `attempts on our model (${ours}) that went through the relay`).toBeGreaterThanOrEqual(ours);
    expect(seen.reduce((n, s) => n + s.refused(), 0), 'calls the relay refused').toBe(0);
  }, 3_600_000);
});

describe('drafting when the relay misbehaves', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await boot({ template: await acceptanceTemplate(), engine: true, relay: { ai: true } });
    await readyToText(h);
  }, 10 * 60_000);
  afterAll(async () => {
    await h?.close();
  });

  const draft = (brief: string) => rest(h, USER).call('ai.text.draft', { action: 'draft', brief });
  const charged = async () => new Set((await aiUsage(h)).filter((u) => CHARGED.includes(u.outcome)).map((u) => u.opId)).size;
  const holdsSince = async (before: readonly string[]) => {
    const ids = (await aiReservationIds(h)).filter((id) => !before.includes(id));
    return Promise.all(ids.map((id) => reservation(h, id)));
  };
  const settled = async () => {
    await h.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await h.engine?.settle();
  };

  it('no answer from the relay is a model that timed out: every region is tried, the draft says to try again, the hold is released and nothing is charged', async () => {
    const before = await aiReservationIds(h);
    const usage = await charged();
    const relayAt = h.fakes.relay.calls.length;
    const m = mark(h);
    script(h, [{ text: 'A warm welcome to Acme.' }]);
    h.fakes.relay.down();
    let outcome;
    try {
      outcome = await draft('A welcome text for new members.');
    } finally {
      h.fakes.relay.down(false);
    }
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe('internal');
    expect(outcome.error.message).toMatch(/could not answer/i);
    expect(outcome.error.message).toMatch(/try again/i);
    const tried = h.fakes.relay.calls.slice(relayAt);
    expect(tried.length).toBe(h.fakes.ai.provider.regions.length);
    expect(new Set(tried.map((c) => c.id)).size).toBe(tried.length);
    for (const c of tried) expect(c.id).toMatch(/^ai\.model:[0-9a-f-]{36}:.+$/);
    expect(h.fakes.ai.calls.length).toBe(m);
    await settled();
    const holds = await holdsSince(before);
    expect(holds.length, 'the gateway held before it called').toBeGreaterThan(0);
    for (const hold of holds) {
      expect(['held', 'unknown']).not.toContain(hold.state);
      expect(hold.slice?.settled.amountMicros ?? 0).toBe(0);
    }
    expect(await charged()).toBe(usage);
    const again = ok<{ suggestion: string }>(await draft('A welcome text for new members.'), 'drafting once the relay answers');
    expect(again.suggestion).toBe('A warm welcome to Acme.');
  }, 120_000);

  it("an answer lost on the way back is a timeout too: the next region answers, and Acme is charged once", async () => {
    const usage = await charged();
    const relayAt = h.fakes.relay.calls.length;
    const m = mark(h);
    script(h, [{ text: 'See you on Friday.' }]);
    h.fakes.relay.loseNext(1);
    const out = ok<{ suggestion: string; usage: { cost: { amountMicros: number } | null } }>(await draft('A reminder for Friday.'), 'drafting while the first answer is lost');
    expect(out.suggestion).toBe('See you on Friday.');
    const tried = h.fakes.relay.calls.slice(relayAt);
    expect(tried.map((c) => [c.ran, c.status])).toEqual([[true, null], [true, 200]]);
    const attempts = h.fakes.ai.calls.slice(m);
    expect(attempts.map((c) => c.result)).toEqual(['answered', 'answered']);
    expect(attempts[0]?.requestId).toBe(attempts[1]?.requestId);
    expect(attempts[0]?.region).not.toBe(attempts[1]?.region);
    await until(async () => ((await charged()) > usage ? true : null), 'the AI charge settling');
    await settled();
    expect(await charged()).toBe(usage + 1);
  }, 120_000);

  it("what the relay's guard refuses reaches no model: the draft is refused with the relay's reason, the hold is released and nothing is charged", async () => {
    const before = await aiReservationIds(h);
    const usage = await charged();
    const relayAt = h.fakes.relay.calls.length;
    const m = mark(h);
    script(h, [{ text: 'A warm welcome to Acme.' }]);
    h.fakes.relay.refuseNext(402, "The install's relay balance cannot cover this call.", 5);
    let outcome;
    try {
      outcome = await draft('A welcome text for new members.');
    } finally {
      h.fakes.relay.refuseNext(402, '', 0);
    }
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.message).toContain("The install's relay balance cannot cover this call.");
    expect(outcome.error.message).toMatch(/nothing was charged/i);
    expect(h.fakes.relay.calls.slice(relayAt).map((c) => [c.ran, c.status])).toEqual([[false, 402]]);
    expect(h.fakes.ai.calls.length).toBe(m);
    await settled();
    const holds = await holdsSince(before);
    expect(holds.length, 'the gateway held before it called').toBeGreaterThan(0);
    for (const hold of holds) {
      expect(['held', 'unknown']).not.toContain(hold.state);
      expect(hold.slice?.settled.amountMicros ?? 0).toBe(0);
    }
    expect(await charged()).toBe(usage);
    expect(ok<{ suggestion: string }>(await draft('A welcome text for new members.'), 'drafting once the relay lets it').suggestion).toBe('A warm welcome to Acme.');
  }, 120_000);
});
