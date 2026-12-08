// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it, vi } from 'vitest';
import { boot } from '../src/index.ts';
import { arrange } from '../src/invariants/checks.ts';
import { planTool } from '../src/invariants/plan.ts';
import { Probe } from '../src/invariants/probe.ts';

it('tries each live Workflow once, retries a transient restore error, and restores the same Workflow after a genuine deletion', async () => {
  const h = await boot({ engine: true });
  try {
    const probe = new Probe(h);
    const tool = h.registry.get('workflows.unpublish');
    if (!tool) throw new Error('The workflow tool is missing');
    const plan = planTool(probe.catalog, tool);
    await probe.warm(plan);
    const owner = probe.owner(plan).driver('rest');
    const call = owner.call.bind(owner);
    const restores: { id: string; result: string }[] = [];
    let interruptNextRestore = false;
    const watch = vi.spyOn(owner, 'call').mockImplementation(async (action, input, options) => {
      if (action !== 'workflows.restore') return call(action, input, options);
      const { id } = input as { id: string };
      if (interruptNextRestore) {
        interruptNextRestore = false;
        restores.push({ id, result: 'internal' });
        return { ok: false, status: 503, error: { code: 'internal', message: 'Temporary fixture interruption' } };
      }
      const out = await call(action, input, options);
      restores.push({ id, result: out.ok ? 'restored' : out.error.code });
      return out;
    });
    try {
      const first = await arrange(probe, plan, ['workflows.restore']);
      const second = await arrange(probe, plan, ['workflows.restore', 'workflows.delete', 'workflows.restore']);
      interruptNextRestore = true;
      const third = await arrange(probe, plan, ['workflows.delete', 'workflows.restore']);
      expect(new Set([first?.['id'], second?.['id'], third?.['id']]).size).toBe(3);
      expect(restores).toEqual([
        { id: first?.['id'], result: 'not_found' },
        { id: second?.['id'], result: 'not_found' },
        { id: second?.['id'], result: 'restored' },
        { id: third?.['id'], result: 'internal' },
        { id: third?.['id'], result: 'restored' },
      ]);
      for (const object of [second, third]) {
        expect(await call('workflows.get', { id: object?.['id'] })).toMatchObject({ ok: true, data: { id: object?.['id'], status: 'draft' } });
      }
    } finally {
      watch.mockRestore();
    }
  } finally {
    await h.close();
  }
}, 180_000);
