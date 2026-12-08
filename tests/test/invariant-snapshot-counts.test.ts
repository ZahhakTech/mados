// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { expect, it } from 'vitest';
import { planTool } from '../src/invariants/plan.ts';
import { Probe, type Scope, type Snapshot } from '../src/invariants/probe.ts';
import { bootRecords, ok, record, rest } from './attack-records.ts';

it('reuses snapshot statements by table set and scope while reading current data on every connection', async () => {
  const h = await bootRecords();
  const options = h.pools.admin.options;
  const pool = new pg.Pool({ ...options, password: options.password, max: 1 });
  try {
    function view(names: string[]) {
      const tools = h.registry.tools.filter(tool => names.includes(tool.name));
      const registry = { ...h.registry, tools, get: (name: string) => tools.find(tool => tool.name === name) };
      const probe = new Probe({ ...h, registry, pools: { ...h.pools, admin: pool } });
      const plan = planTool(probe.catalog, registry.get('contacts.create')!);
      return (scope: Scope, objects: { id: string }[] = []) => probe.snapshot(scope, objects, plan);
    }
    const contacts = ['contacts.create', 'contacts.get', 'contacts.update'];
    const snapshot = view(contacts);
    const accountId = h.world.account('Harbor').id;
    const acme = { accountId, subAccountId: h.world.subAccount('Acme').id };
    const birch = { accountId, subAccountId: h.world.subAccount('Birch').id };
    const account = { accountId, subAccountId: null };
    const count = (s: Snapshot) => s.rows['"public"."contacts"']!;
    const prepared = async () => (await pool.query<{ name: string; statement: string }>(
      "SELECT name, statement FROM pg_prepared_statements WHERE name LIKE 'snapshot-%' ORDER BY name",
    )).rows;
    const a0 = await snapshot(acme);
    const b0 = await snapshot(birch);
    const all0 = await snapshot(account);
    const id = await record(h, 'Acme');
    await record(h, 'Birch');
    await record(h, 'Birch');
    const a1 = await snapshot(acme, [{ id }]);
    const b1 = await snapshot(birch);
    const all1 = await snapshot(account);
    expect([count(a1) - count(a0), count(b1) - count(b0), count(all1) - count(all0)]).toEqual([1, 2, 3]);
    expect(a1.objects).toMatchObject([{ found: true, data: { firstName: 'Record' } }]);
    for (const [now, before] of [[a1, a0], [b1, b0], [all1, all0]] as const) {
      expect(now.activity).toBeGreaterThan(before.activity);
      expect(now.outbox).toBeGreaterThan(before.outbox);
    }
    ok(await rest(h).call('contacts.update', { id, firstName: 'River' }), 'renaming the Contact');
    expect((await snapshot(acme, [{ id }])).objects).toMatchObject([{ found: true, data: { firstName: 'River' } }]);
    const first = await prepared();
    const extended = view([...contacts, 'calendars.create']);
    const extra = await extended(acme);
    expect(extra.rows['"public"."calendar_objects"']).toEqual(expect.any(Number));
    expect(count(extra)).toBe(count(a1));
    const withCalendar = await prepared();
    const client = await pool.connect();
    client.release(true);
    expect(await prepared()).toEqual([]);
    expect(count(await snapshot(birch))).toBe(count(b1));
    expect(count(await extended(acme))).toBe(count(a1));
    const reconnected = await prepared();
    expect(first).toHaveLength(2);
    expect(withCalendar).toHaveLength(3);
    expect(new Set(withCalendar.map(row => row.statement)).size).toBe(3);
    expect(reconnected).toHaveLength(2);
    for (const row of reconnected) expect(withCalendar).toContainEqual(row);
  } finally {
    await pool.end();
    await h.close();
  }
});
