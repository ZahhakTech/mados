// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PermissionCheck } from '@mados/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { boot, type BootOptions, type Harness } from '../src/index.ts';

let open: Harness | null = null;
afterEach(async () => {
  await open?.close();
  open = null;
});

const dropsVisibility = (check: PermissionCheck): PermissionCheck => ({
  async check(request) {
    const decision = await check.check(request);
    return decision.outcome === 'allow' ? { outcome: 'allow' } : decision;
  },
});

async function kimReadsSamsNote(options: Omit<BootOptions, 'tools'> = {}): Promise<Record<string, unknown>> {
  const h = (open = await boot(options));
  const owner = await h.tenant('Owner of Harbor', 'Acme');
  const role = await h.roles.create(owner, { name: 'Own notes only', rights: { notes: ['view', 'create', 'edit', 'delete'] }, onlyAssigned: true });
  if (role.id === null) throw new Error('the Role came back without an id');
  await h.roles.assign(owner, h.world.user('Kim').id, { roleId: role.id });
  const added = await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('notes.add', { body: "Sam's note" });
  if (!added.ok) throw new Error(JSON.stringify(added));
  const id = (added.data as { id: string }).id;
  const kim = h.as('Kim', { subAccount: 'Acme' });
  const seen: Record<string, unknown> = {};
  for (const driver of [...kim.drivers, h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp')]) {
    const outcome = await driver.call('notes.get', { id });
    seen[driver.surface] = outcome.ok ? 'saw it' : outcome.error.code;
    const removed = await driver.call('notes.remove', { id });
    seen[`${driver.surface} remove`] = removed.ok ? 'removed it' : removed.error.code;
    if (removed.ok) await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('notes.restore', { id });
  }
  return seen;
}

const HIDDEN = { rest: 'not_found', 'rest remove': 'not_found', cli: 'not_found', 'cli remove': 'not_found', mcp: 'not_found', 'mcp remove': 'not_found' };

describe('assigned to me only', () => {
  it("keeps another User's note out of reach on every surface, for reads and writes", async () => {
    expect(await kimReadsSamsNote()).toEqual(HIDDEN);
  });

  it(
    'regression: an allow that carries no visibility lets the call see every Record: the runtime fails open (SEES_EVERYTHING) instead of seeing none',
    async () => {
      expect(await kimReadsSamsNote({ permissions: dropsVisibility })).toEqual(HIDDEN);
    },
  );
});
