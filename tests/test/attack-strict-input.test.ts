// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';

let h: Harness;

beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const refusal = (out: Outcome) => (out.ok ? { code: 'ok' } : { code: out.error.code, fields: (out.error.fields ?? []).map((f) => ({ path: f.path, message: f.message })) });

async function contactsNamed(name: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE first_name = $1', [name]);
  return rows[0]?.n ?? 0;
}

for (const surface of ['rest', 'cli', 'mcp'] as const) {
  describe(`over ${surface}`, () => {
    const sam = () => (surface === 'mcp' ? h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp') : h.as('Sam', { subAccount: 'Acme' }).driver(surface));

    it('a misspelt top-level field is refused naming it and what was meant, and nothing is made', async () => {
      const name = `Ada${randomUUID().slice(0, 8)}`;
      const out = refusal(await sam().call('contacts.create', { firstName: name, emial: 'ada@example.com' }));
      expect({ code: out.code, path: out.fields?.[0]?.path, meant: /did you mean email/i.test(out.fields?.[0]?.message ?? ''), made: await contactsNamed(name) }, JSON.stringify(out)).toEqual({ code: 'invalid_input', path: 'emial', meant: true, made: 0 });
    });

    it('an unknown field nested in an object is refused with its full path, and nothing is made', async () => {
      const name = `Bo${randomUUID().slice(0, 8)}`;
      const address = { lines: ['1 High Street'], city: 'Leeds', region: null, postalCode: null, country: 'GB', zipcode: 'LS1 1AA' };
      const out = refusal(await sam().call('contacts.create', { firstName: name, address }));
      expect({ code: out.code, paths: out.fields?.map((f) => f.path), made: await contactsNamed(name) }, JSON.stringify(out)).toEqual({ code: 'invalid_input', paths: ['address.zipcode'], made: 0 });
    });

    it('contacts.update with customFields (meaning fields) is refused naming it, and the Contact is unchanged', async () => {
      const made = await sam().call('contacts.create', { firstName: `Cy${randomUUID().slice(0, 8)}` });
      if (!made.ok) throw new Error(`making a Contact: ${JSON.stringify(made.error)}`);
      const id = (made.data as { id: string }).id;
      const read = async () => {
        const got = await h.as('Sam', { subAccount: 'Acme' }).driver('rest').call('contacts.get', { id });
        return JSON.stringify(got.ok ? got.data : got.error);
      };
      const before = await read();
      const out = refusal(await sam().call('contacts.update', { id, customFields: { favourite_colour: 'teal' } }));
      const after = await read();
      expect({ code: out.code, path: out.fields?.[0]?.path, meant: /did you mean fields/i.test(out.fields?.[0]?.message ?? ''), unchanged: after === before }, JSON.stringify(out)).toEqual({
        code: 'invalid_input',
        path: 'customFields',
        meant: true,
        unchanged: true,
      });
    });

    it("a key no tool takes, beside each sampled tool's own example input, is refused naming it, in every module sampled", async () => {
      const sampled = ['calendars.create', 'tasks.create', 'opportunities.create', 'records.notes.create', 'conversations.send', 'workflows.create'];
      const answered: Record<string, unknown> = {};
      for (const name of sampled) {
        const example = h.registry.get(name)?.examples?.[0];
        if (example === undefined || typeof example !== 'object' || example === null) {
          answered[name] = 'no example';
          continue;
        }
        const out = refusal(await sam().call(name, { ...example, notAFieldAtAll: true }));
        answered[name] = out.code === 'invalid_input' && (out.fields ?? []).some((f) => f.path === 'notAFieldAtAll') ? 'refused naming it' : out;
      }
      expect(answered).toEqual(Object.fromEntries(sampled.map((name) => [name, 'refused naming it'])));
    });
  });
}
