// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { expect } from 'vitest';
import { ACCEPTANCE_STAGE, LIST_STAGE, acceptanceTemplate, loadFeatureLists, runAcceptance } from '../src/acceptance/index.ts';
import type { AcceptancePool, FeatureStatus } from '../src/acceptance/runner.ts';
import { boot } from '../src/index.ts';

const NAMED = (process.env['E2E_RELAY_FEATURES'] ?? '').split(',').filter(Boolean);
const DIRECT = process.env['E2E_RELAY_DIRECT'] === '1';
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

export interface RelayRun {
  what: string;
  lists?: readonly string[];
  features?: readonly string[];
  expectedFailures: Readonly<Record<string, string>>;
  relay?: { phone?: boolean; texts?: boolean; email?: boolean };
  atLeast: { passed: number; carrier?: number; sends?: number; emails?: number };
}

export async function featuresThroughRelay(run: RelayRun): Promise<void> {
  const root = workspaceRoot();
  const first = await boot();
  const tools = first.registry.tools.map((tool) => tool.name);
  await first.close();
  const template = await acceptanceTemplate();
  const lists = loadFeatureLists(path.join(root, 'features'));
  const known = new Set(lists.flatMap((l) => l.features.map((f) => f.id)));
  for (const module of run.lists ?? []) expect(lists.some((l) => l.module === module), `the ${module} list`).toBe(true);
  expect((run.features ?? []).filter((id) => !known.has(id)), 'features named here that no list has').toEqual([]);
  const all = [...lists.filter((l) => (run.lists ?? []).includes(l.module)).flatMap((l) => l.features.map((f) => f.id)), ...(run.features ?? [])];
  const ids = new Set(NAMED.length > 0 ? all.filter((id) => NAMED.includes(id)) : all);
  if (ids.size === 0 && NAMED.length > 0) return;
  expect(ids.size, 'features to run').toBeGreaterThan(0);
  const whole = NAMED.length === 0;

  const through = run.relay ?? { phone: true, texts: true };
  const pool = memoryPool();
  const seen: { asked: () => number; direct: () => string[]; texts: () => number; emails: () => number; relayed: (seam: RegExp, method?: string) => number; refused: () => string[] }[] = [];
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
        const h = await boot({ template, engine: true, ...(DIRECT ? {} : { relay: through }) });
        let asked = 0;
        const direct: string[] = [];
        const port = h.fakes.carrierProvider as unknown as Record<string, unknown>;
        for (const [name, method] of Object.entries(port)) {
          if (typeof method !== 'function') continue;
          port[name] = (...args: unknown[]): unknown => {
            asked++;
            const stack = new Error().stack ?? '';
            if (!stack.includes('fakes-relay') && /\/(packages|apps)\//.test(stack)) direct.push(`${name} ${/\/((?:packages|apps)\/[^):]+:\d+)/.exec(stack)?.[1] ?? ''}`);
            return (method as (...given: unknown[]) => unknown).apply(port, args);
          };
        }
        seen.push({
          asked: () => asked,
          direct: () => direct,
          texts: () => h.fakes.sms.sent.length,
          emails: () => h.fakes.email.sent.filter((m) => m.provider === 'ses').length,
          relayed: (seam, method) => h.fakes.relay.calls.filter((c) => c.ran && seam.test(c.seam ?? '') && (method === undefined || c.method === method)).length,
          refused: () => h.fakes.relay.calls.filter((c) => c.status !== 200).map((c) => `${c.seam ?? '?'}.${c.method ?? '?'}: ${c.status ?? 'no answer'}`),
        });
        return h;
      },
    });
  await Promise.all(Array.from({ length: LANES }, lane));

  const how = DIRECT ? 'directly' : 'through the relay';
  const results = [...ids].map((id) => [id, pool.done.get(id)] as const);
  expect(results.filter(([, s]) => s === undefined).map(([id]) => id), 'features never run').toEqual([]);
  const steps = results.flatMap(([id, s]) => Object.entries(s?.steps ?? {}).map(([step, r]) => ({ key: `${id}.${step}`, ...r })));
  for (const s of steps.filter((s) => s.result === 'fail' && s.timing === true)) console.log(`${run.what} ${how}: ${s.key}: missed its time budget: ${(s.reason ?? '').split('\n')[0]?.slice(0, 300) ?? ''}`);
  const failing = steps.filter((s) => (s.result === 'fail' && s.timing !== true) || s.result === 'blocked');
  for (const s of failing) console.log(`${run.what} ${how}: ${s.key}: ${s.result}: ${(s.reason ?? '').split('\n').slice(0, 3).join(' | ').slice(0, 700)}`);
  const passed = steps.filter((s) => s.result === 'pass').length;
  console.log(`${run.what} ${how}: ${passed} steps pass of ${steps.length} (${JSON.stringify(Object.fromEntries(['fail', 'blocked', 'unbound', 'ui', 'deferred', 'not-built'].map((r) => [r, steps.filter((s) => s.result === r).length])))})`);
  const expected = Object.keys(run.expectedFailures).filter((key) => ids.has(key.slice(0, key.lastIndexOf('.'))));
  expect(failing.map((s) => s.key).sort(), `steps that fail or are held back ${how}`).toEqual(expected.sort());
  expect(passed, 'steps that passed').toBeGreaterThan(whole ? run.atLeast.passed : 0);
  if (DIRECT) return;

  const sum = (of: (s: (typeof seen)[number]) => number) => seen.reduce((n, s) => n + of(s), 0);
  let ran = 0;
  if (through.phone) {
    const asked = sum((s) => s.asked());
    const carrier = sum((s) => s.relayed(/^phone\.carrier$/));
    ran += carrier;
    console.log(`${run.what} through the relay: ${carrier} asks of the carrier (${asked} heard by it)`);
    expect([...new Set(seen.flatMap((s) => s.direct()))], 'asks of the carrier made past the relay').toEqual([]);
    expect(carrier, `asks the relay ran, of the ${asked} the carrier heard`).toBeLessThanOrEqual(asked);
    if (whole) expect(carrier, 'asks of the carrier the relay ran').toBeGreaterThan(run.atLeast.carrier ?? 0);
  }
  if (through.texts) {
    const texts = sum((s) => s.texts());
    const sends = sum((s) => s.relayed(/^send\.(sms|mms)$/, 'send'));
    ran += sends;
    console.log(`${run.what} through the relay: ${sends} sends of a text (${texts} taken by the carrier)`);
    expect(sends, `sends the relay ran, for the ${texts} texts the carrier took`).toBeGreaterThanOrEqual(texts);
    if (whole) expect(sends, 'sends of a text the relay ran').toBeGreaterThan(run.atLeast.sends ?? 0);
  }
  if (through.email) {
    const emails = sum((s) => s.emails());
    const sends = sum((s) => s.relayed(/^send\.email$/, 'send'));
    const domains = sum((s) => s.relayed(/^email\.sending$/));
    ran += sends + domains;
    console.log(`${run.what} through the relay: ${sends} sends of an email (${emails} taken by our sending), ${domains} asks of the sending provider`);
    expect(sends, `sends the relay ran, for the ${emails} emails our sending took`).toBeGreaterThanOrEqual(emails);
    if (whole) expect(sends, 'sends of an email the relay ran').toBeGreaterThan(run.atLeast.emails ?? 0);
  }
  if (!whole) expect(ran, 'calls the relay ran').toBeGreaterThan(0);
  expect(seen.flatMap((s) => s.refused()), 'calls the relay refused or did not answer').toEqual([]);
}
