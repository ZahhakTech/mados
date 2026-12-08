// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords, ok, rest, OWNER } from './attack-records.ts';

const FIELD = 'sub_account';

const LEE = 'Lee';
const HARBOR = ['Acme', 'Birch', 'Cedar'] as const;

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const sub = (name: string): string => h.world.subAccount(name).id;
const host = (): string => h.world.brand('Harbor Digital').host;

interface Said {
  ok: boolean;
  code: string;
  message: string;
  data: Record<string, unknown>;
}

const reads = (said: Said): string => `${said.code}: ${said.message}`;

interface Assistant {
  tool(name: string, args: Record<string, unknown>): Promise<Said>;
  offered(): Promise<Map<string, boolean>>;
}

async function connect(input: Record<string, unknown>, who: string = OWNER): Promise<Assistant> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await rest(h, who, null).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const subject = h.world.user(who).subject;
  let id = 0;
  const send = async (method: string, params: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
    const token = (await h.provider.issue({ host: host(), clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const response = await h.fetch(`https://${host()}/mcp?tools=lean`, {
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
    async offered() {
      const { body } = await send('tools/list', {});
      const tools = ((body['result'] ?? {}) as { tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[] }).tools ?? [];
      return new Map(tools.map((t) => [t.name, Object.keys(t.inputSchema?.properties ?? {}).includes(FIELD)]));
    },
  };
}

async function counts(): Promise<Record<string, number>> {
  const { rows } = await h.pools.admin.query<{ s: string; n: string }>('SELECT sub_account_id::text AS s, count(*)::text AS n FROM records GROUP BY 1 ORDER BY 1');
  const names = new Map(['Acme', 'Birch', 'Cedar', 'Juniper', 'Kestrel'].map((n) => [sub(n), n]));
  return Object.fromEntries(rows.map((r) => [names.get(r.s) ?? r.s, Number(r.n)]));
}

const contact = async (where: string): Promise<string> =>
  ok<{ id: string }>(await rest(h, OWNER, where).call('contacts.create', { firstName: `In ${where}`, email: `${randomUUID()}@example.com` }), `a Contact in ${where}`).id;

const person = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ firstName: 'Assistant', email: `${randomUUID()}@example.com`, ...extra });

const typo = (id: string): string => id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');

const strangers = (): [string, string][] => [
  ['Juniper (another Account)', sub('Juniper')],
  ['Kestrel (another Account)', sub('Kestrel')],
  ["Harbor's own Account id", h.world.subAccount('Acme').accountId],
  ['an id one digit off Acme', typo(sub('Acme'))],
];

describe('an assistant naming its Sub-account per MCP call', () => {
  it('regression: a Grant naming Acme and Birch acts in each it names, and Cedar, of the same Account, is refused exactly as an id that names nothing, with nothing made there', async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const before = await counts();
    expect((await multi.tool('contacts_create', person({ [FIELD]: sub('Acme') }))).ok, 'in Acme').toBe(true);
    expect((await multi.tool('contacts_create', person({ [FIELD]: sub('Birch') }))).ok, 'in Birch').toBe(true);
    const unknown = await multi.tool('contacts_create', person({ [FIELD]: randomUUID() }));
    expect(unknown.code, 'an unknown id').toBe('not_found');
    const cedar = await multi.tool('contacts_create', person({ [FIELD]: sub('Cedar') }));
    expect(reads(cedar), 'Cedar reads as an unknown id').toBe(reads(unknown));
    const viaCall = await multi.tool('actions_run_write', { action: 'contacts.create', input: person(), [FIELD]: sub('Cedar') });
    expect(reads(viaCall), 'Cedar named beside actions_run_write reads as an unknown id').toBe(reads(unknown));
    expect(await counts(), 'one Contact more in Acme and Birch, none in Cedar').toEqual({ ...before, Acme: (before['Acme'] ?? 0) + 1, Birch: (before['Birch'] ?? 0) + 1 });
  });

  it("regression: another Account's Sub-accounts, the Account's own id and a typo of Acme's id are refused exactly as an unknown id, on a Grant naming Acme and Birch and on the whole Account's, and nothing is made anywhere", async () => {
    for (const [label, input] of [['naming Acme and Birch', { subAccountIds: [sub('Acme'), sub('Birch')] }], ['the whole Account', { accountScope: true }]] as const) {
      const assistant = await connect({ ...input, access: 'full' });
      const before = await counts();
      const unknown = await assistant.tool('contacts_create', person({ [FIELD]: randomUUID() }));
      expect(unknown.code, `${label}: an unknown id`).toBe('not_found');
      for (const [what, id] of strangers()) {
        expect(reads(await assistant.tool('contacts_create', person({ [FIELD]: id }))), `${label}: ${what}`).toBe(reads(unknown));
        expect(reads(await assistant.tool('actions_run_write', { action: 'contacts.create', input: person(), [FIELD]: id })), `${label}: ${what}, beside actions_run_write`).toBe(reads(unknown));
      }
      expect(await counts(), `${label}: nothing made`).toEqual(before);
    }
  });

  it("regression: a Sub-account of another Brand of the same Account is refused in the same words as an unknown id, so the refusal tells nothing of it", async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const brand = ok<{ id: string }>(await rest(h, OWNER, null).call('brands.create', { name: `Bay ${randomUUID().slice(0, 6)}` }), 'a second Brand of Harbor');
    const home = h.world.subAccount('Cedar').brandId;
    await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Cedar'), brand.id]);
    try {
      const before = await counts();
      const unknown = await multi.tool('contacts_create', person({ [FIELD]: randomUUID() }));
      const otherBrand = await multi.tool('contacts_create', person({ [FIELD]: sub('Cedar') }));
      expect(await counts(), 'nothing made').toEqual(before);
      expect(reads(otherBrand), "Cedar, now another Brand's, reads as an unknown id").toBe(reads(unknown));
    } finally {
      await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [sub('Cedar'), home]);
    }
  });

  async function movedToAnotherBrand(names: readonly string[], fn: () => Promise<void>): Promise<void> {
    const brand = ok<{ id: string }>(await rest(h, OWNER, null).call('brands.create', { name: `Moved ${randomUUID().slice(0, 6)}` }), 'a second Brand of Harbor');
    const homes = names.map((n) => [sub(n), h.world.subAccount(n).brandId] as const);
    for (const [id] of homes) await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id, brand.id]);
    try {
      await fn();
    } finally {
      for (const [id, home] of homes) await h.pools.admin.query('UPDATE sub_accounts SET brand_id = $2 WHERE id = $1', [id, home]);
    }
  }

  it('regression: a Grant for Acme, Birch and Cedar, with Cedar moved to another Brand, still works in Acme and Birch on Harbor Digital\'s host; Cedar reads as an unknown id and clients_list lists Acme and Birch', async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch'), sub('Cedar')], access: 'full' });
    await movedToAnotherBrand(['Cedar'], async () => {
      const inAcme = await multi.tool('contacts_create', person({ [FIELD]: sub('Acme') }));
      const inBirch = await multi.tool('contacts_create', person({ [FIELD]: sub('Birch') }));
      const unknown = await multi.tool('contacts_create', person({ [FIELD]: randomUUID() }));
      const inCedar = await multi.tool('contacts_create', person({ [FIELD]: sub('Cedar') }));
      const listed = await multi.tool('clients_list', {});
      const names = ((listed.data['clients'] ?? []) as { name: string }[]).map((c) => c.name).sort();
      const seen = { acme: inAcme.ok ? 'ok' : reads(inAcme), birch: inBirch.ok ? 'ok' : reads(inBirch), cedar: reads(inCedar), listed: listed.ok ? names : reads(listed) };
      expect(seen, JSON.stringify(seen).slice(0, 400)).toEqual({
        acme: 'ok',
        birch: 'ok',
        cedar: reads(unknown),
        listed: ['Acme', 'Birch'],
      });
    });
  });

  it('regression: a Grant whose every Sub-account moved to another Brand is refused on Harbor Digital\'s host', async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    await movedToAnotherBrand(['Acme', 'Birch'], async () => {
      const said = await multi.tool('contacts_create', person({ [FIELD]: sub('Acme') }));
      expect(said.ok, `refused: ${reads(said)}`).toBe(false);
    });
  });

  it('regression: a Grant for Acme alone names no other Sub-account: Birch, Cedar, another Account, the Account itself and an unknown id are refused alike as invalid_input, nothing is made, and naming Acme or nothing acts in Acme', async () => {
    const single = await connect({ subAccountIds: [sub('Acme')], access: 'full' });
    const before = await counts();
    const unknown = await single.tool('contacts_create', person({ [FIELD]: randomUUID() }));
    expect(unknown.code, 'an unknown id').toBe('invalid_input');
    for (const [what, id] of [['Birch', sub('Birch')], ['Cedar', sub('Cedar')], ...strangers()] as [string, string][]) {
      expect(reads(await single.tool('contacts_create', person({ [FIELD]: id }))), what).toBe(reads(unknown));
      expect(reads(await single.tool('actions_run_write', { action: 'contacts.create', input: person(), [FIELD]: id })), `${what}, beside actions_run_write`).toBe(reads(unknown));
    }
    expect(await counts(), 'nothing made').toEqual(before);
    expect((await single.tool('contacts_create', person({ [FIELD]: sub('Acme') }))).ok, 'naming Acme').toBe(true);
    expect((await single.tool('contacts_create', person())).ok, 'naming nothing').toBe(true);
    expect(await counts(), 'both in Acme').toEqual({ ...before, Acme: (before['Acme'] ?? 0) + 2 });
  });

  it("regression: Acme's exact name, in any case and trimmed, or its id in upper case, acts in Acme; a malformed value (a word, a longer id, a number, a boolean, a list, an object) is refused as invalid_input or not_found, and nothing falls back to any Sub-account", async () => {
    for (const input of [{ subAccountIds: [sub('Acme'), sub('Birch')] }, { accountScope: true }]) {
      const assistant = await connect({ ...input, access: 'full' });
      const before = await counts();
      const named = ['acme', 'Acme', 'Acme ', sub('Acme').toUpperCase()];
      for (const value of named) {
        const said = await assistant.tool('contacts_create', person({ [FIELD]: value }));
        expect(said.ok, `${JSON.stringify(value)}: ${reads(said)}`).toBe(true);
      }
      for (const value of ['word', `${sub('Acme')}x`, 123, true, [sub('Acme')], { id: sub('Acme') }]) {
        const said = await assistant.tool('contacts_create', person({ [FIELD]: value }));
        expect(['invalid_input', 'not_found'], `${JSON.stringify(value)}: ${reads(said)}`).toContain(said.code);
      }
      expect(await counts(), 'only the named ones, all in Acme').toEqual({ ...before, Acme: (before['Acme'] ?? 0) + named.length });
    }
  });

  it("regression: naming no Sub-account (left out, empty or null) on a Grant over several is refused as invalid_input pointing at clients_list for a Sub-account tool, and an either-scope tool runs at Account scope, which such a Grant does not reach; nothing is made", async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const before = await counts();
    for (const args of [person(), person({ [FIELD]: '' }), person({ [FIELD]: null })]) {
      const said = await multi.tool('contacts_create', args);
      expect(said.code, reads(said)).toBe('invalid_input');
      expect(said.message, 'it says how to choose').toContain('clients_list');
      expect(said.message).toContain(FIELD);
    }
    const viaCall = await multi.tool('actions_run_write', { action: 'contacts.create', input: person() });
    expect(viaCall.code, reads(viaCall)).toBe('invalid_input');
    expect(reads(await multi.tool('actions_run_read', { action: 'clients.get', input: { id: sub('Acme') } })), 'an either-scope tool at Account scope').toBe('not_found: Not found.');
    expect(await counts(), 'nothing made').toEqual(before);
  });

  it('regression: a read and draft Grant over Acme and Birch reads in each it names, and every write is refused in each, nothing made; Cedar is refused as an unknown id', async () => {
    const draft = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'read-draft' });
    const ids = { Acme: await contact('Acme'), Birch: await contact('Birch') };
    const before = await counts();
    for (const where of ['Acme', 'Birch'] as const) {
      const read = await draft.tool('contacts_get', { id: ids[where], [FIELD]: sub(where) });
      expect([read.ok, read.data['firstName']], `reading in ${where}`).toEqual([true, `In ${where}`]);
      for (const [name, args] of [
        ['contacts_create', person()],
        ['contacts_update', { id: ids[where], firstName: 'Changed' }],
        ['records_notes_create', { recordIds: [ids[where]], body: 'A note' }],
        ['actions_run_write', { action: 'contacts_delete', input: { id: ids[where] } }],
      ] as const) {
        const said = await draft.tool(name, { ...args, [FIELD]: sub(where) });
        expect(said.code, `${name} in ${where}: ${reads(said)}`).toBe('forbidden');
      }
      const after = await draft.tool('contacts_get', { id: ids[where], [FIELD]: sub(where) });
      expect(after.data['firstName'], `${where}'s Contact unchanged`).toBe(`In ${where}`);
    }
    const unknown = await draft.tool('contacts_get', { id: ids.Acme, [FIELD]: randomUUID() });
    expect(reads(await draft.tool('contacts_get', { id: ids.Acme, [FIELD]: sub('Cedar') })), 'Cedar').toBe(reads(unknown));
    expect(await counts(), 'nothing made').toEqual(before);
  });

  it('regression: clients_list, which every refusal points to, lists exactly Acme and Birch to a Grant naming them, at Account scope and naming either of them', async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    expect((await multi.offered()).has('clients_list'), 'clients_list is offered up front').toBe(true);
    for (const args of [{}, { [FIELD]: sub('Acme') }]) {
      const listed = await multi.tool('clients_list', args);
      const names = ((listed.data['clients'] ?? []) as { name: string }[]).map((c) => c.name).sort();
      expect(listed.ok ? names : reads(listed), `clients_list ${JSON.stringify(args)}`).toEqual(['Acme', 'Birch']);
    }
  });

  it("regression: clients_list on a Grant for the whole Account lists Harbor Digital's three Sub-accounts and nothing of Juniper's or Kestrel's", async () => {
    const whole = await connect({ accountScope: true, access: 'full' });
    const listed = await whole.tool('clients_list', {});
    expect(listed.ok, reads(listed)).toBe(true);
    const clients = (listed.data['clients'] ?? []) as { id: string; name: string }[];
    expect(clients.map((c) => c.name).sort()).toEqual([...HARBOR]);
    expect(clients.map((c) => c.id).sort()).toEqual(HARBOR.map(sub).sort());
    const said = JSON.stringify(listed.data);
    for (const other of ['Juniper', 'Kestrel']) expect(said, other).not.toContain(sub(other));
  });

  it("regression: actions_run_write takes the Sub-account beside the name only: one inside the action's input is refused as a field the action does not take (or as no Sub-account named), and never places the call, however the two disagree", async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    expect((await multi.offered()).get('actions_run_write'), "actions_run_write offers the field beside the action's name").toBe(true);
    const before = await counts();
    const inside = await multi.tool('actions_run_write', { action: 'contacts.create', input: person({ [FIELD]: sub('Acme') }) });
    expect(inside.code, `inside alone: ${reads(inside)}`).toBe('invalid_input');
    const disagree = await multi.tool('actions_run_write', { action: 'contacts.create', input: person({ [FIELD]: sub('Cedar') }), [FIELD]: sub('Acme') });
    expect(disagree.code, `Acme beside, Cedar inside: ${reads(disagree)}`).toBe('invalid_input');
    const disagreeBack = await multi.tool('actions_run_write', { action: 'contacts.create', input: person({ [FIELD]: sub('Acme') }), [FIELD]: sub('Cedar') });
    expect(disagreeBack.code, `Cedar beside, Acme inside: ${reads(disagreeBack)}`).not.toBe('ok');
    expect(await counts(), 'nothing made').toEqual(before);
    expect((await multi.tool('actions_run_write', { action: 'contacts.create', input: person(), [FIELD]: sub('Birch') })).ok, 'Birch beside the name').toBe(true);
    expect(await counts(), 'one in Birch').toEqual({ ...before, Birch: (before['Birch'] ?? 0) + 1 });
  });

  it("regression: working in Acme while naming Birch's or Cedar's Contact (read, change, note) is refused as an unknown Contact, and their Contacts stay as they were with no note", async () => {
    const multi = await connect({ subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const mine = await contact('Acme');
    const theirs = { Birch: await contact('Birch'), Cedar: await contact('Cedar') };
    const unknownContact = await multi.tool('contacts_get', { id: randomUUID(), [FIELD]: sub('Acme') });
    expect(unknownContact.code).toBe('not_found');
    for (const where of ['Birch', 'Cedar'] as const) {
      const id = theirs[where];
      expect(reads(await multi.tool('contacts_get', { id, [FIELD]: sub('Acme') })), `reading ${where}'s`).toBe(reads(unknownContact));
      expect(reads(await multi.tool('contacts_update', { id, firstName: 'Moved', [FIELD]: sub('Acme') })), `changing ${where}'s`).toBe(reads(unknownContact));
      expect((await multi.tool('records_notes_create', { recordIds: [mine, id], body: 'Across', [FIELD]: sub('Acme') })).code, `a note on Acme's and ${where}'s`).toBe('not_found');
      expect((await multi.tool('records_notes_create', { recordIds: [id], body: 'Across', [FIELD]: sub('Acme') })).code, `a note on ${where}'s`).toBe('not_found');
      const timeline = ok<{ items?: unknown[]; entries?: unknown[] }>(await rest(h, OWNER, where).call('records.timeline.list', { recordId: id }), `${where}'s timeline`);
      expect(JSON.stringify(timeline), `no note on ${where}'s`).not.toContain('Across');
      const still = ok<{ firstName: string }>(await rest(h, OWNER, where).call('contacts.get', { id }), `${where}'s Contact`);
      expect(still.firstName, `${where}'s Contact unchanged`).toBe(`In ${where}`);
    }
    const timeline = ok(await rest(h, OWNER, 'Acme').call('records.timeline.list', { recordId: mine }), "Acme's timeline");
    expect(JSON.stringify(timeline), "no note on Acme's either").not.toContain('Across');
  });

  it("regression: a whole-Account Grant of Lee, who reaches Birch and Cedar only, acts in those, and naming Acme is refused exactly as an unknown id, with nothing made there", async () => {
    const lees = await connect({ accountScope: true, access: 'full' }, LEE);
    const before = await counts();
    expect((await lees.tool('contacts_create', person({ [FIELD]: sub('Birch') }))).ok, 'in Birch').toBe(true);
    const unknown = await lees.tool('contacts_create', person({ [FIELD]: randomUUID() }));
    expect(unknown.code).toBe('not_found');
    expect(reads(await lees.tool('contacts_create', person({ [FIELD]: sub('Acme') }))), 'Acme').toBe(reads(unknown));
    const listed = await lees.tool('clients_list', {});
    expect(listed.ok ? ((listed.data['clients'] ?? []) as { name: string }[]).map((c) => c.name).sort() : reads(listed), "Lee's assistant lists his").toEqual(['Birch', 'Cedar']);
    expect(await counts(), 'one in Birch, none in Acme').toEqual({ ...before, Birch: (before['Birch'] ?? 0) + 1 });
  });
});

describe('discovery on every Grant', () => {
  const names = (said: Said, key: string): string[] | string => (said.ok ? ((said.data[key] ?? []) as { name: string }[]).map((c) => c.name).sort() : reads(said));

  it('regression: a Grant for Acme alone lists Acme from clients_list and session_get, with no Sub-account named', async () => {
    const single = await connect({ subAccountIds: [sub('Acme')], access: 'full' });
    expect(names(await single.tool('clients_list', {}), 'clients'), 'clients_list').toEqual(['Acme']);
    const session = await single.tool('session_get', {});
    expect(session.ok, `session_get: ${reads(session)}`).toBe(true);
  });

  it("regression: Lee's whole-Account Grant, after Lee is demoted to the User Role in Birch alone (no Account Role, Cedar out of reach), still lists his places: clients_list gives Birch alone, and session_get answers", async () => {
    const lees = await connect({ accountScope: true, access: 'full' }, LEE);
    const leeId = h.world.user(LEE).id;
    const account = h.world.subAccount('Birch').accountId;
    await h.pools.admin.query('DELETE FROM account_user_roles WHERE account_id = $1 AND user_id = $2', [account, leeId]);
    await h.pools.admin.query("INSERT INTO sub_account_user_roles (sub_account_id, account_id, user_id, built_in) VALUES ($1, $2, $3, 'user') ON CONFLICT DO NOTHING", [sub('Birch'), account, leeId]);
    await h.pools.admin.query('DELETE FROM user_reach WHERE account_id = $1 AND user_id = $2 AND sub_account_id = $3', [account, leeId, sub('Cedar')]);
    expect(names(await lees.tool('clients_list', {}), 'clients'), 'clients_list').toEqual(['Birch']);
    const session = await lees.tool('session_get', {});
    expect(session.ok, `session_get: ${reads(session)}`).toBe(true);
  });
});
