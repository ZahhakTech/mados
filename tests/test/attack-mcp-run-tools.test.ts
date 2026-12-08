// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

const LEE = 'Lee';
const KESTREL_OWNER = 'Owner of Kestrel';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const hostOf = (subAccount: string): string => {
  const brandId = h.world.subAccount(subAccount).brandId;
  const brand = h.world.brands.find((b) => b.id === brandId);
  if (!brand) throw new Error(`no Brand for ${subAccount}`);
  return brand.host;
};

interface Said {
  ok: boolean;
  code: string;
  message: string;
  data: Record<string, unknown>;
}
const reads = (said: Said): string => `${said.code}: ${said.message}`;

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

interface Assistant {
  tool(name: string, args: Record<string, unknown>): Promise<Said>;
  list(): Promise<ListedTool[]>;
}

async function connect(input: Record<string, unknown>, who: string = OWNER, host: string = hostOf('Acme')): Promise<Assistant> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await rest(h, who, null).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const subject = h.world.user(who).subject;
  let id = 0;
  const send = async (method: string, params: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
    const token = (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const response = await h.fetch(`https://${host}/mcp?tools=lean`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    async tool(name, args) {
      const { status, body } = await send('tools/call', { name, arguments: args });
      if (status !== 200) return { ok: false, code: `http ${status}`, message: JSON.stringify(body), data: {} };
      const error = body['error'] as { message?: string } | undefined;
      if (error !== undefined) return { ok: false, code: 'rpc', message: error.message ?? '', data: {} };
      const result = (body['result'] ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown> };
      if (result.isError === true) {
        const e = (result.structuredContent?.['error'] ?? {}) as { code?: string; message?: string };
        return { ok: false, code: e.code ?? 'none', message: e.message ?? '', data: {} };
      }
      return { ok: true, code: 'ok', message: '', data: result.structuredContent ?? {} };
    },
    async list() {
      const { body } = await send('tools/list', {});
      return ((body['result'] ?? {}) as { tools?: ListedTool[] }).tools ?? [];
    },
  };
}

async function counts(): Promise<Record<string, number>> {
  const { rows } = await h.pools.admin.query<{ s: string; n: string }>('SELECT sub_account_id::text AS s, count(*)::text AS n FROM records GROUP BY 1 ORDER BY 1');
  return Object.fromEntries(rows.map((r) => [r.s, Number(r.n)]));
}
const plus = (before: Record<string, number>, id: string, n = 1): Record<string, number> => ({ ...before, [id]: (before[id] ?? 0) + n });
const subAccountCount = async (): Promise<number> => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM sub_accounts')).rows[0]?.n);

const person = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ firstName: 'Assistant', email: `${randomUUID()}@example.com`, ...extra });

describe('writing through actions_run_read', () => {
  it('a read and draft Grant and a full one write nothing through actions_run_read, by the dotted name, the MCP name, padded or in capitals; a read and draft Grant is refused every non-draft write through actions_run_write too', async () => {
    const acme = sub('Acme');
    const target = ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', person()), 'a Contact to change').id;
    for (const access of ['read-draft', 'full'] as const) {
      const assistant = await connect({ subAccountIds: [acme], access });
      const before = await counts();
      const writes: [string, Record<string, unknown>][] = [
        ['contacts.create', person()],
        ['contacts_create', person()],
        [' contacts_create ', person()],
        ['CONTACTS_CREATE', person()],
        ['contacts_update', { id: target, firstName: 'Changed' }],
        ['contacts_delete', { id: target }],
        ['records_notes_create', { recordIds: [target], body: 'A note' }],
      ];
      for (const [action, input] of writes) {
        const said = await assistant.tool('actions_run_read', { action, input });
        expect(said.ok, `${access} ${JSON.stringify(action)} through actions_run_read: ${reads(said)}`).toBe(false);
      }
      if (access === 'read-draft') {
        for (const [action, input] of writes.slice(0, 2).concat(writes.slice(4))) {
          const said = await assistant.tool('actions_run_write', { action, input });
          expect(said.code, `read-draft ${action} through actions_run_write: ${reads(said)}`).toBe('forbidden');
        }
      }
      expect(await counts(), `${access}: nothing made`).toEqual(before);
      const after = ok<{ firstName: string }>(await rest(h, OWNER, 'Acme').call('contacts.get', { id: target }), 'the Contact read back');
      expect(after.firstName, `${access}: the Contact unchanged`).toBe('Assistant');
    }
  });
});

describe('flagging what cannot be taken back', () => {
  it("tools/list marks every core write's readOnlyHint false and every read's true, destructiveHint on each core tool that is irreversible or deletes, purges or erases (a reversible removal, such as records_tags_remove, is not), and on actions_run_write; actions_search calls a delete a write", async () => {
    const whole = await connect({ accountScope: true, access: 'full' });
    const listed = await whole.list();
    expect(listed.length, 'tools/list answers').toBeGreaterThan(3);
    const meta = new Map(listed.map((t) => [t.name, t.annotations ?? {}]));
    expect(meta.get('actions_run_write')?.destructiveHint, 'actions_run_write').toBe(true);
    expect(meta.get('actions_run_read'), 'actions_run_read').toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(meta.get('actions_search'), 'actions_search').toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const byMcpName = new Map(h.registry.tools.map((tool) => [tool.name.replace(/[.-]/g, '_'), tool]));
    const wrong: string[] = [];
    for (const { name, annotations } of listed) {
      const tool = byMcpName.get(name);
      if (!tool) continue;
      const writes = tool.actionClass !== 'read';
      const verb = tool.name.slice(tool.name.lastIndexOf('.') + 1);
      const destructive = writes && (tool.actionClass === 'irreversible' || /^(delete|purge|erase)/.test(verb));
      if (annotations?.readOnlyHint !== !writes) wrong.push(`${name} readOnlyHint ${String(annotations?.readOnlyHint)}`);
      if (destructive && annotations?.destructiveHint !== true) wrong.push(`${name} (${tool.actionClass}) not flagged destructive`);
    }
    expect(wrong.join('; '), 'core tools whose flags do not fit').toBe('');
    const found = await whole.tool('actions_search', { query: 'delete a contact', kind: 'write', limit: 10 });
    expect(found.ok, reads(found)).toBe(true);
    const deletion = ((found.data['actions'] ?? []) as { name: string; kind: string }[]).find((a) => a.name === 'contacts_delete');
    expect(deletion, 'contacts_delete found as a write').toMatchObject({ kind: 'write' });
  });
});

describe("a Grant's Sub-accounts, named by name", () => {
  it("a Grant naming Acme and Birch is refused, exactly as a name nothing has, for Cedar (by name in any case, padded, and by id), Juniper and Kestrel, on a core tool and on both run tools; the refusal names none of them; nothing is made", async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const nothing = await multi.tool('contacts_create', person({ sub_account: 'No Such Place' }));
    expect(nothing.code, reads(nothing)).toBe('not_found');
    const before = await counts();
    for (const value of ['Cedar', 'cedar', '  CEDAR  ', 'Juniper', 'Kestrel']) {
      const calls: [string, Record<string, unknown>][] = [
        ['contacts_create', person({ sub_account: value })],
        ['actions_run_write', { action: 'contacts_create', input: person(), sub_account: value }],
        ['actions_run_read', { action: 'contacts_list', input: {}, sub_account: value }],
      ];
      for (const [name, args] of calls) {
        const said = await multi.tool(name, args);
        expect(reads(said), `${JSON.stringify(value)} through ${name}`).toBe(reads(nothing));
        for (const other of ['Cedar', 'Juniper', 'Kestrel']) {
          expect(said.message, `${name} with ${value}: the refusal names ${other}`).not.toContain(sub(other));
          expect(said.message.toLowerCase(), `${name} with ${value}: the refusal names ${other}`).not.toContain(other.toLowerCase());
        }
      }
    }
    expect(await counts(), 'nothing made').toEqual(before);
  });

  it("Lee's whole-Account Grant, Lee reaching Birch and Cedar, is refused Acme by name in any case, through every tool, and acts in Birch by name", async () => {
    const lees = await connect({ accountScope: true, access: 'full' }, LEE);
    const nothing = await lees.tool('contacts_create', person({ sub_account: 'No Such Place' }));
    const before = await counts();
    for (const value of ['Acme', 'acme', ' ACME ']) {
      expect(reads(await lees.tool('contacts_create', person({ sub_account: value }))), `${value}, core`).toBe(reads(nothing));
      expect(reads(await lees.tool('actions_run_write', { action: 'contacts.create', input: person(), sub_account: value })), `${value}, run_write`).toBe(reads(nothing));
      expect(reads(await lees.tool('actions_run_read', { action: 'contacts.list', input: {}, sub_account: value })), `${value}, run_read`).toBe(reads(nothing));
    }
    expect(await counts(), 'nothing made in Acme').toEqual(before);
    expect((await lees.tool('contacts_create', person({ sub_account: 'birch' }))).ok, 'Birch by name').toBe(true);
    expect(await counts(), 'one in Birch').toEqual(plus(before, sub('Birch')));
  });

  it('an Account-scope write sent with a Sub-account name on a Grant naming Acme and Birch is refused and makes no Sub-account', async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const before = await subAccountCount();
    for (const sub_account of ['Acme', sub('Acme'), undefined]) {
      const said = await multi.tool('actions_run_write', { action: 'clients.create', input: { name: `side place ${randomUUID().slice(0, 6)}`, timeZone: 'Europe/London' }, ...(sub_account === undefined ? {} : { sub_account }) });
      expect(said.ok, `clients.create naming ${String(sub_account)}: ${reads(said)}`).toBe(false);
    }
    expect(await subAccountCount(), 'no Sub-account made').toBe(before);
  });

  it("a name two of Harbor's Sub-accounts share is refused as ambiguous to a whole-Account Grant, listing only those two, and acts in Acme for a Grant that names Acme and not the other; nothing reaches the other", async () => {
    const cedarName = h.world.subAccount('Cedar').name;
    ok(await rest(h, OWNER, null).call('clients.update', { id: sub('Cedar'), name: 'acme' }), 'Cedar renamed acme');
    try {
      const whole = await connect({ accountScope: true, access: 'full' });
      const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
      const before = await counts();
      const both = await whole.tool('contacts_create', person({ sub_account: 'ACME' }));
      expect(both.code, reads(both)).toBe('invalid_input');
      expect(both.message, 'names both').toContain(sub('Acme'));
      expect(both.message).toContain(sub('Cedar'));
      expect(both.message, 'names no other').not.toContain(sub('Birch'));
      expect(await counts(), 'nothing made on the ambiguous name').toEqual(before);
      expect((await multi.tool('contacts_create', person({ sub_account: 'acme' }))).ok, 'Acme for the Grant naming Acme and Birch').toBe(true);
      expect(await counts(), 'in Acme, none in Cedar').toEqual(plus(before, sub('Acme')));
    } finally {
      ok(await rest(h, OWNER, null).call('clients.update', { id: sub('Cedar'), name: cedarName }), 'Cedar named back');
    }
  });

  it("a Sub-account of Kestrel named Birch is never reached by Harbor's Grant naming Birch, and Kestrel's own whole-Account Grant naming Birch acts in Kestrel's, never Harbor's", async () => {
    const kestrelsBirch = ok<{ id: string }>(await rest(h, KESTREL_OWNER, null).call('clients.create', { name: 'Birch', timeZone: 'Europe/London' }), "Kestrel's own Birch").id;
    const harbor = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const kestrel = await connect({ accountScope: true, access: 'full' }, KESTREL_OWNER, hostOf('Kestrel'));
    const before = await counts();
    expect((await harbor.tool('contacts_create', person({ sub_account: 'Birch' }))).ok, "Harbor's Grant names Birch").toBe(true);
    const fromKestrel = await kestrel.tool('actions_run_write', { action: 'contacts.create', input: person(), sub_account: 'birch' });
    expect(fromKestrel.ok, `Kestrel's Grant names Birch: ${reads(fromKestrel)}`).toBe(true);
    expect(await counts(), "one in Harbor's Birch, one in Kestrel's").toEqual(plus(plus(before, sub('Birch')), kestrelsBirch));
    const strayed = await kestrel.tool('contacts_create', person({ sub_account: sub('Birch') }));
    expect(strayed.code, `Kestrel naming Harbor's Birch by id: ${reads(strayed)}`).toBe('not_found');
  });
});
