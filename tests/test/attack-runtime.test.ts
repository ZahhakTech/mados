// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { sweepOperations, type PermissionCheck, type PermissionRequest } from '@mados/tools';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { attackHooks, bootWithAttackTools, callDb, resetHooks } from './attack-tools.ts';

const hooks = attackHooks();
let h: Harness;
const requests: PermissionRequest[] = [];
let allowAll = false;

const recording = (check: PermissionCheck): PermissionCheck => ({
  async check(request) {
    requests.push(request);
    return allowAll ? { outcome: 'allow' } : check.check(request);
  },
});

beforeAll(async () => {
  h = await bootWithAttackTools(hooks, { permissions: recording });
});
afterAll(async () => {
  await h.close();
});
afterEach(() => {
  resetHooks(hooks);
  allowAll = false;
  requests.length = 0;
});

const owner = () => h.as('Owner of Harbor', { subAccount: 'Acme' });
const count = async (sql: string, params: unknown[] = []) => Number((await h.pools.admin.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);

function pokeAddsNotes(): void {
  hooks.poke = async (context, input) => {
    const id = newId();
    const sub = context.tenant.subAccountId ?? h.world.subAccount('Acme').id;
    await callDb(context).query(
      `INSERT INTO notes (sub_account_id, account_id, id, body, created_at, created_by_kind, created_by_id) VALUES ($1, $2, $3, $4, now(), 'user', 'x')`,
      [sub, context.tenant.accountId, id, typeof input['note'] === 'string' ? input['note'] : 'poke'],
    );
    context.activity.change({ recordKind: 'note', recordId: id, subAccountId: sub, before: null, after: { id }, versionBefore: null, versionAfter: 1 });
    return { result: id };
  };
}

describe('the runtime refuses before anything runs', () => {
  it('a Sub-account tool in Account scope, on every surface that can ask, without asking the permission check', async () => {
    const accountScope = h.as('Owner of Harbor', { subAccount: null });
    for (const driver of accountScope.drivers) {
      expect(await driver.call('notes.add', { body: 'x' }), driver.surface).toMatchObject({ ok: false, status: 400, error: { code: 'invalid_input' } });
    }
    expect(requests).toEqual([]);
  });

  it("the platform's own jobs, and a principal kind the tool does not list, without asking the permission check", async () => {
    allowAll = true;
    const tenant = await h.tenant('Owner of Harbor', 'Acme');
    expect(await h.runtime.run('notes.add', { body: 'x' }, { tenant: { ...tenant, principal: { kind: 'system', id: 'relay' } }, surface: 'rest' })).toEqual({
      ok: false,
      error: { code: 'forbidden', message: 'Platform jobs do not call tools.' },
    });
    expect(await h.runtime.run('notes.add', { body: 'x' }, { tenant: { ...tenant, principal: { kind: 'live-ai-agent', id: 'bot' } }, surface: 'rest' })).toEqual({
      ok: false,
      error: { code: 'forbidden', message: 'A live ai agent may not call notes.add.' },
    });
    expect(requests).toEqual([]);
  });

  it('a surface the tool is closed to, with its reason, while other surfaces work', async () => {
    expect(await h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp').call('attack.closed', {})).toEqual({
      ok: false,
      status: 403,
      error: { code: 'closed_to_surface', message: 'The provider does not allow outside agents to use this.' },
    });
    expect(await owner().driver('rest').call('attack.closed', {})).toMatchObject({ ok: true, data: { result: 'open' } });
  });

  it('a sensitive call by an internal agent without an approval, even when the check allows it', async () => {
    allowAll = true;
    const before = await count(`SELECT count(*) AS n FROM outbox_events WHERE event_type = 'attack.sensitive'`);
    const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp');
    expect(await assistant.call('attack.sensitive', {})).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(requests.at(-1)?.sensitive).toBe(true);
    expect(await count(`SELECT count(*) AS n FROM outbox_events WHERE event_type = 'attack.sensitive'`)).toBe(before);
    expect(await assistant.call('attack.sensitive', {}, { approvalId: 'approval-1' })).toMatchObject({ ok: true });
    expect(requests.at(-1)?.approvalId).toBe('approval-1');
    expect(await owner().driver('rest').call('attack.sensitive', {})).toMatchObject({ ok: true });
  });

  it('a read that records a change, keeping nothing', async () => {
    const before = await count('SELECT count(*) AS n FROM activity_log');
    hooks.peek = (context) => {
      context.activity.change({ recordKind: 'note', recordId: newId(), before: null, after: {}, versionBefore: null, versionAfter: 1 });
      return Promise.resolve({ result: null });
    };
    expect(await owner().driver('rest').call('attack.peek', {})).toMatchObject({ ok: false, status: 500, error: { code: 'internal' } });
    expect(await count('SELECT count(*) AS n FROM activity_log')).toBe(before);
  });

  it('a handler that breaks its output schema, as an internal error that leaks nothing', async () => {
    const seen = h.unexpectedErrors.length;
    expect(await owner().driver('rest').call('attack.broken', {})).toEqual({ ok: false, status: 500, error: { code: 'internal', message: 'Something went wrong on our side.' } });
    expect(h.unexpectedErrors.slice(seen).map((e) => e.tool)).toEqual(['attack.broken']);
  });
});

describe('the one permission check', () => {
  it('runs exactly once per call, before anything, with the tool, the validated input, the cost and the surface', async () => {
    pokeAddsNotes();
    for (const driver of owner().drivers) {
      requests.length = 0;
      expect(await driver.call('attack.poke', { note: 'abc' })).toMatchObject({ ok: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        tool: { name: 'attack.poke', permission: { module: 'notes', action: 'create' }, actionClass: 'irreversible' },
        input: { note: 'abc' },
        costEstimate: { amountMicros: 1003, currency: 'USD' },
        sensitive: false,
        approvalId: null,
      });
    }
    requests.length = 0;
    await owner().driver('rest').call('notes.add', { body: '' });
    expect(requests).toEqual([]);
    expect(h.runtime.estimate('attack.poke', { note: 'ab' })).toMatchObject({ amountMicros: 1002 });
    expect(h.runtime.estimate('notes.add', { body: 'x' })).toBeNull();
  });
});

describe('operation ids in Postgres', () => {
  it('treat input that differs only in key order or defaults as the same input', async () => {
    const rest = owner().driver('rest');
    const operationId = `attack-${newId()}`;
    const first = await rest.call('notes.add', { body: 'order', tags: [] }, { operationId });
    expect(first).toMatchObject({ ok: true });
    expect(await rest.call('notes.add', { tags: [], body: 'order' }, { operationId })).toMatchObject({ ok: true, operation: { replayed: true } });
  });

  it('give a reversible call without an id a fresh one over MCP, so each call acts, and reads none', async () => {
    const mcp = h.assistant('Owner of Harbor', { subAccount: 'Acme' }).driver('mcp');
    const body = `fresh ${newId()}`;
    const a = await mcp.call('notes.add', { body });
    const b = await mcp.call('notes.add', { body });
    expect([a.ok && a.operation?.replayed, b.ok && b.operation?.replayed]).toEqual([false, false]);
    expect(await count('SELECT count(*) AS n FROM notes WHERE body = $1', [body])).toBe(2);
    const read = await owner().driver('rest').call('notes.get', { id: a.ok ? (a.data as { id: string }).id : newId() });
    expect(read).toMatchObject({ ok: true, operation: null });
  });

  it('act again once an id has expired, and the sweep deletes expired ids but keeps live ones', async () => {
    const rest = owner().driver('rest');
    const expired = `attack-${newId()}`;
    const live = `attack-${newId()}`;
    expect(await rest.call('notes.add', { body: 'expires' }, { operationId: expired })).toMatchObject({ ok: true });
    expect(await rest.call('notes.add', { body: 'lives' }, { operationId: live })).toMatchObject({ ok: true });
    await h.pools.admin.query(`UPDATE tool_operations SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE operation_id = $1`, [expired]);
    expect(await rest.call('notes.add', { body: 'expires' }, { operationId: expired })).toMatchObject({ ok: true, operation: { replayed: false } });
    expect(await count(`SELECT count(*) AS n FROM notes WHERE body = 'expires'`)).toBe(2);

    await h.pools.admin.query(`UPDATE tool_operations SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE operation_id = $1`, [expired]);
    const swept = await sweepOperations(h.pools.migrator, { batchSize: 1 });
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(await count('SELECT count(*) AS n FROM tool_operations WHERE operation_id = $1', [expired])).toBe(0);
    expect(await count('SELECT count(*) AS n FROM tool_operations WHERE operation_id = $1', [live])).toBe(1);
  });

  it('give the CLI the saved result after a lost reply', async () => {
    const body = `cli lost ${newId()}`;
    const outcome = await owner().driver('cli').call('notes.add', { body }, { loseFirstReply: true });
    expect(outcome).toMatchObject({ ok: true, data: { body } });
    expect(await count('SELECT count(*) AS n FROM notes WHERE body = $1', [body])).toBe(1);
  });
});

async function mcp(method: string, params: Record<string, unknown> = {}): Promise<{ result?: Record<string, unknown>; error?: { code: number } }> {
  const assistant = h.assistant('Owner of Harbor', { subAccount: 'Acme' });
  const response = await h.fetch(`https://${assistant.host}/mcp?tools=lean`, {
    method: 'POST',
    headers: { authorization: `Bearer ${(await assistant.token('mcp')) ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number } };
}

describe('MCP discovery', () => {
  it('lists the discovery tools and the core tools only, and answers an unknown method as such', async () => {
    expect((await mcp('initialize')).result).toMatchObject({ protocolVersion: '2026-07-28', capabilities: { tools: {} } });
    const tools = ((await mcp('tools/list')).result?.['tools'] as { name: string }[]).map((tool) => tool.name);
    expect(tools.slice(0, 3)).toEqual(['actions_run_read', 'actions_run_write', 'actions_search']);
    expect(tools).toContain('notes_add');
    expect(tools).not.toContain('notes_get');
    expect((await mcp('resources/list')).error).toMatchObject({ code: -32601 });
  });

  it('searches, describes, names the closest actions for an unknown one, and reaches a tool that is not core only through actions_run_read', async () => {
    const search = await mcp('tools/call', { name: 'actions_search', arguments: { query: 'add a note' } });
    expect(((search.result?.['structuredContent'] as { actions: { name: string }[] }).actions)[0]).toMatchObject({ name: 'notes_add', kind: 'write' });
    const described = await mcp('tools/call', { name: 'actions_search', arguments: { detail: 'full', names: ['notes.add'] } });
    expect(((described.result?.['structuredContent'] as { actions: unknown[] }).actions)[0]).toMatchObject({ name: 'notes_add', kind: 'write', inputSchema: { required: ['body'] } });
    const unknown = await mcp('tools/call', { name: 'actions_run_write', arguments: { action: 'notes.ad', input: {} } });
    expect(unknown.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_tool', suggestions: ['notes_add', 'notes_get', 'notes_remove'] } } });
    const direct = await mcp('tools/call', { name: 'notes_get', arguments: { id: newId() } });
    expect(direct.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'unknown_tool', suggestions: ['actions_run_read'] } } });
    const viaRun = await mcp('tools/call', { name: 'actions_run_read', arguments: { action: 'notes.get', input: { id: newId() } } });
    expect(viaRun.result).toMatchObject({ isError: true, structuredContent: { error: { code: 'not_found' } } });
  });
});

describe('REST and CLI conventions', () => {
  it('refuse bad JSON and an unknown route with the shared error shape, and print CLI usage for an unknown command', async () => {
    const session = owner();
    const token = (await session.token('rest')) ?? '';
    const send = (path: string, body: string) =>
      h.fetch(`https://${session.host}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Sub-Account-Id': h.world.subAccount('Acme').id }, body });
    const bad = await send('/notes/add', '{not json');
    expect([bad.status, await bad.json()]).toEqual([400, { error: { code: 'invalid_input', message: 'The request body is not valid JSON.' } }]);
    const unknown = await send('/notes/ad', '{}');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: 'unknown_tool', suggestions: expect.arrayContaining(['POST /notes/add']) as unknown } });
    const cli = await session.driver('cli').call('notes.ad', {});
    expect(cli).toMatchObject({ ok: false, error: { code: 'invalid_input', message: expect.stringContaining('Unknown command "notes ad"') as unknown } });
  });
});
