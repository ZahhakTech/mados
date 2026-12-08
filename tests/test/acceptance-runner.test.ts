// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { failures, runAcceptance, type StatusFile } from '../src/acceptance/index.ts';
import { bootWithFixture } from './fixture-tools.ts';

const ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url));
const TOOLS = ['fixture.add', 'fixture.get', 'fixture.remove', 'fixture.restore'];

let boots = 0;
const run = (): Promise<StatusFile> =>
  runAcceptance({
    root: ROOT,
    tools: TOOLS,
    boot: () => {
      boots++;
      return bootWithFixture();
    },
  });

describe('the acceptance runner', () => {
  it('runs bound steps, and computes each step and feature status from the results', async () => {
    const status = await run();
    const results = (id: string) => Object.fromEntries(Object.entries(status.features[id]?.steps ?? {}).map(([step, s]) => [step, s.result]));

    expect(results('fixture.items.add')).toEqual({ ac1: 'pass', ac2: 'fail', ac3: 'unbound' });
    expect(status.features['fixture.items.add']?.status).toBe('failing');
    expect(status.features['fixture.items.add']?.steps['ac2']?.reason).toContain('expected Sam to add an item in Birch');

    expect(results('fixture.items.read')).toEqual({ ac1: 'pass', ac2: 'pass', ac3: 'pass' });
    expect(status.features['fixture.items.read']?.status).toBe('passing');

    expect(results('fixture.items.archive')).toEqual({ ac1: 'not-built', ac2: 'not-built', ac3: 'not-built' });
    expect(status.features['fixture.items.archive']).toMatchObject({ status: 'not-built', missingTools: ['fixture.archive'] });

    expect(results('fixture.items.export')).toEqual({ ac1: 'blocked', ac2: 'blocked', ac3: 'blocked' });
    expect(status.features['fixture.items.export']?.status).toBe('blocked');

    expect(results('fixture.items.share')).toEqual({ ac1: 'pass', ac2: 'blocked', ac3: 'pass' });
    expect(status.features['fixture.items.share']?.status).toBe('blocked');

    expect(status.orphanBindings).toEqual(['acceptance/fixture/items.spec.ts#fixture.items.gone.ac1']);
    expect(status.counts.features).toEqual({ passing: 1, failing: 1, blocked: 2, untested: 0, 'not-built': 1 });
    expect(failures(status)).toEqual([expect.stringMatching(/^fixture\.items\.add\.ac2: Error: expected Sam to add an item in Birch/)]);
    expect(boots).toBe(3);
  });

  it('reports a feature whose tools are all missing as not built, without booting', async () => {
    const status = await runAcceptance({ root: ROOT, tools: [], boot: () => Promise.reject(new Error('must not boot')) });
    expect(new Set(Object.values(status.features).map((feature) => feature.status))).toEqual(new Set(['not-built']));
    expect(status.counts.steps).toEqual({ pass: 0, fail: 0, 'not-built': 15, unbound: 0, ui: 0, blocked: 0 });
  });

  it('waits as not built for a tool a binding uses, and keeps a pending step unbound with its reason', async () => {
    const status = await runAcceptance({
      root: ROOT,
      featuresDir: fileURLToPath(new URL('./fixtures/features-extra/', import.meta.url)),
      tools: TOOLS,
      boot: bootWithFixture,
    });
    const steps = status.features['extra.items.tag']?.steps ?? {};
    expect(steps['ac1']?.result).toBe('pass');
    expect(steps['ac2']).toMatchObject({ result: 'not-built', reason: 'not registered: fixture.archive (used by the binding)' });
    expect(steps['ac3']).toMatchObject({ result: 'unbound', reason: 'pending: the harness has no session for this principal yet' });
    expect(status.features['extra.items.tag']?.status).toBe('not-built');
    expect(status.orphanBindings).toEqual(['acceptance/extra/steps.spec.ts#extra.items.gone.ac1']);
  });
});
