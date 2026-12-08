// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it, vi } from 'vitest';
import { boot, defaultTools } from '../src/index.ts';
import { linesOf } from '../src/invariants/checks.ts';
import { planTool } from '../src/invariants/plan.ts';
import { Probe } from '../src/invariants/probe.ts';
import { unchangedSave } from '../src/invariants/saves.ts';

const mark = 'conversations.mark-spam';

it.each(['separate write', 'changed repeat', 'changed repeat with missing entry receipt'] as const)(
  'attributes the second save to its own operation with a %s',
  async (scenario) => {
    let restoreOnRepeat = false;
    const h = await boot({
      tools: (deps) => {
        const tools = defaultTools(deps);
        const restore = tools.find((tool) => tool.name === 'conversations.mark-not-spam')!;
        return tools.map((tool) => tool.name === mark
          ? { ...tool, handler: (input, context) => (restoreOnRepeat ? restore : tool).handler(input, context) }
          : tool);
      },
    });
    try {
      const account = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
      expect(await account.call('wallet.topups.create', { amount: { amountMicros: 250_000_000, currency: 'USD' } })).toMatchObject({ ok: true });
      const probe = new Probe(h);
      const plan = planTool(probe.catalog, h.registry.get(mark)!);
      await probe.warm(plan);
      const owner = probe.owner(plan).driver('rest');
      const independent = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
      const original = owner.call.bind(owner);
      const marks: unknown[] = [];
      const statuses: string[] = [];
      let repeatLines = 0;
      let independentLines = 0;
      const observed = vi.spyOn(owner, 'call').mockImplementation(async (tool, input, options) => {
        if (tool !== mark) return original(tool, input, options);
        marks.push(input);
        const second = marks.length === 2;
        restoreOnRepeat = second && scenario !== 'separate write';
        const result = await original(tool, input, options);
        restoreOnRepeat = false;
        if (!result.ok) return result;
        statuses.push((result.data as { status: string }).status);
        if (!second) return result;
        if (result.operation?.entryId) repeatLines = await linesOf(h, probe.harbor.id, result.operation.entryId);
        if (scenario === 'separate write') {
          const tag = await independent.call('tags.create', { name: 'Friday arrivals' });
          if (!tag.ok || !tag.operation?.entryId) throw new Error('The separate tag write did not return its Activity entry');
          independentLines = await linesOf(h, probe.harbor.id, tag.operation.entryId);
        }
        if (scenario === 'changed repeat with missing entry receipt' && result.operation) {
          const operation = { ...result.operation };
          delete operation.entryId;
          return { ...result, operation };
        }
        return result;
      });

      const check = unchangedSave({ h, probe, plan, options: { runs: 1, seed: 418 } });
      if (scenario === 'separate write') await check;
      else await expect(check).rejects.toThrow(/conversations\.mark-spam, sent the values .* logged 1 changed lines/);
      observed.mockRestore();
      expect(marks).toHaveLength(2);
      expect(marks[1]).toEqual(marks[0]);
      expect(statuses).toEqual(['spam', scenario === 'separate write' ? 'spam' : 'open']);
      expect(repeatLines).toBe(scenario === 'separate write' ? 0 : 1);
      expect(independentLines).toBe(scenario === 'separate write' ? 1 : 0);
      expect(await independent.call('conversations.get', marks[0])).toMatchObject({ ok: true, data: { status: statuses[1] } });
    } finally {
      await h.close();
    }
  },
);
