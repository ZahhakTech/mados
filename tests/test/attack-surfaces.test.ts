// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, resetHooks } from './attack-tools.ts';
import { sameErrorsEverywhere } from './attack-checks.ts';

const hooks = attackHooks();
let h: Harness;

beforeAll(async () => {
  h = await bootWithAttackTools(hooks);
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
});

function drivers(): Driver[] {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' });
  return [owner.driver('rest'), owner.driver('cli'), h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp')];
}

function comparable(outcome: Outcome): unknown {
  return outcome.ok ? { ok: true, data: outcome.data } : { ok: false, status: outcome.status, error: outcome.error };
}

async function everywhere(tool: string, input: unknown): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const driver of drivers()) out[driver.surface] = comparable(await driver.call(tool, input));
  return out;
}

const same = (value: unknown) => ({ rest: value, cli: value, mcp: value });

describe('REST, the CLI and MCP agree', () => {
  it('regression: a read whose input is a one-item list works over MCP but is refused over REST and the CLI (the query string loses the list)', async () => {
    expect(await everywhere('attack.find', { tags: ['only'] })).toEqual(same({ ok: true, data: { tags: ['only'] } }));
  });

  it('read a two-item list the same way', async () => {
    expect(await everywhere('attack.find', { tags: ['a', 'b'] })).toEqual(same({ ok: true, data: { tags: ['a', 'b'] } }));
  });

  it('regression: MCP ignores an operation_id that is not a string, so a retry with it acts twice instead of being refused or replayed', async () => {
    const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' });
    const token = (await assistant.token('mcp')) ?? '';
    const body = `numeric ${newId()}`;
    const statuses: string[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await h.fetch(`https://${assistant.host}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'notes_add', arguments: { body, operation_id: 20261104 } } }),
      });
      const reply = (await response.json()) as { result?: { isError?: boolean; _meta?: { operation?: { replayed: boolean } } } };
      statuses.push(reply.result?.isError === true ? 'refused' : reply.result?._meta?.operation?.replayed === true ? 'replayed' : 'acted');
    }
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM notes WHERE body = $1', [body]);
    expect({ statuses, notes: rows[0]?.n }).not.toEqual({ statuses: ['acted', 'acted'], notes: '2' });
  });

  it('refuse invalid input, a missing object and a bad operation id with the same error', async () => {
    await sameErrorsEverywhere(h);
  });

  it('refuse an operation id reused with other input with the same conflict, and replay the same saved result', async () => {
    for (const driver of drivers()) {
      const operationId = `surfaces-${newId()}`;
      const first = await driver.call('notes.add', { body: 'first' }, { operationId });
      const again = await driver.call('notes.add', { body: 'first' }, { operationId });
      expect(comparable(again), driver.surface).toEqual(comparable(first));
      expect(comparable(await driver.call('notes.add', { body: 'other' }, { operationId })), driver.surface).toEqual({
        ok: false,
        status: 409,
        error: { code: 'operation_conflict', message: 'This operation id was already used with a different tool or input. Use a new operation id.' },
      });
    }
  });

  it('hide an unexpected failure behind the same internal error, leaking nothing', async () => {
    hooks.peek = () => Promise.reject(new Error('password=hunter2 at db-7.internal'));
    expect(await everywhere('attack.peek', {})).toEqual(same({ ok: false, status: 500, error: { code: 'internal', message: 'Something went wrong on our side.' } }));
    expect(h.unexpectedErrors.filter((e) => e.tool === 'attack.peek')).toHaveLength(3);
  });

  it("never act in another Account's Sub-account named in the header: REST answers not found, MCP keeps to its Grant's Sub-account", async () => {
    const juniper = h.world.subAccount('Juniper').id;
    const owner = h.as('Owner of Harbor', { subAccount: 'Acme' });
    const restToken = (await owner.token('rest')) ?? '';
    const rest = await h.fetch(`https://${owner.host}/notes/add`, {
      method: 'POST',
      headers: { authorization: `Bearer ${restToken}`, 'content-type': 'application/json', 'Sub-Account-Id': juniper },
      body: JSON.stringify({ body: 'x' }),
    });
    expect([rest.status, ((await rest.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found']);
    const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' });
    const mcpToken = (await assistant.token('mcp')) ?? '';
    const body = `header ${newId()}`;
    await h.fetch(`https://${owner.host}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json', 'Sub-Account-Id': juniper },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_add', arguments: { body } } }),
    });
    const { rows } = await h.pools.admin.query<{ sub: string }>('SELECT sub_account_id AS sub FROM notes WHERE body = $1', [body]);
    expect(rows.map((row) => row.sub)).toEqual([h.world.subAccount('Acme').id]);
  });
});
