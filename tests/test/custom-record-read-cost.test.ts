// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { customObject, objectRecord, objectRights, type ObjectRecordOut } from './attack-companies.ts';
import { asRole, code, ok, rest } from './attack-records.ts';

it('reads the chosen Property and its kind permission once per staff surface, preserving the scoped view and Trash', async () => {
  const h = await boot({ template: await acceptanceTemplate() });
  try {
    const object = await customObject(h, { fields: [{ name: 'Price', type: 'number' }, { name: 'Budget', type: 'number' }] });
    const kim = h.world.user('Kim').id;
    const owner = rest(h);
    const source = await objectRecord(h, object, { title: '17 Pine Walk', price: 185000, budget: 156000 }, owner, { ownerId: kim });
    const neighbor = await objectRecord(h, object, { title: '18 Pine Walk', price: 225000, budget: 212000 });
    const counts: { surface: string; stateReads: number; rightChecks: number }[] = [];
    for (const driver of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const query = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const record = ok<ObjectRecordOut>(await driver.call('custom-objects.records.get', { id: source.id }), 'the selected Property');
        expect(record).toMatchObject({ id: source.id, objectId: object.id, name: '17 Pine Walk', ownerId: kim, fields: { price: 185000, budget: 156000 } });
        const statements = query.mock.calls.map((args, i) => {
          const [input, parameters] = args as unknown as [string | { text?: string; values?: unknown[] }, unknown[]?];
          return { sql: typeof input === 'string' ? input : input.text ?? '', values: typeof input === 'string' ? parameters : input.values, client: query.mock.contexts[i] };
        });
        const state = statements.filter(q => /from records r\s+left join record_state s/i.test(q.sql) && Array.isArray(q.values?.[2]) && q.values[2].includes(source.id));
        const first = state[0];
        if (!first) throw new Error('No record-state read for the selected Property was recorded');
        const transaction = statements.filter(q => q.client === first.client);
        const firstIndex = transaction.indexOf(first);
        const readOnly = transaction.findLastIndex((q, i) => i < firstIndex && /SET TRANSACTION READ ONLY/i.test(q.sql));
        const commit = transaction.findIndex((q, i) => i > firstIndex && /^COMMIT$/i.test(q.sql));
        expect(readOnly).toBeGreaterThanOrEqual(0);
        expect(commit).toBeGreaterThan(readOnly);
        const rightChecks = transaction.slice(readOnly, commit).filter(q => /^SAVEPOINT may_\d+$/i.test(q.sql)).length;
        counts.push({ surface: driver.surface, stateReads: state.length, rightChecks });
      } finally {
        query.mockRestore();
      }
    }
    await asRole(h, 'Kim', { rights: objectRights(object), hiddenFields: ['budget'], onlyAssigned: true }, async () => {
      const reader = rest(h, 'Kim');
      const record = ok<ObjectRecordOut>(await reader.call('custom-objects.records.get', { id: source.id }), 'Kim views her own Property');
      expect(record).toMatchObject({ id: source.id, ownerId: kim, fields: { price: 185000 } });
      expect(record.fields).not.toHaveProperty('budget');
      const list = ok<{ records: ObjectRecordOut[] }>(await reader.call('custom-objects.records.list', { objectId: object.id }), 'her visible Properties');
      expect(list.records.map(row => row.id)).toEqual([source.id]);
    });
    ok(await owner.call('custom-objects.records.delete', { id: source.id }), 'move the selected Property to Trash');
    expect(code(await owner.call('custom-objects.records.get', { id: source.id }))).toBe('not_found');
    const trash = ok<{ records: ObjectRecordOut[] }>(await owner.call('custom-objects.records.list', { objectId: object.id, trash: true }), 'trashed Properties');
    expect(trash.records.map(row => row.id)).toContain(source.id);
    expect(ok<ObjectRecordOut>(await owner.call('custom-objects.records.get', { id: neighbor.id }), 'the active neighboring Property').fields['price']).toBe(225000);
    expect(counts).toEqual([{ surface: 'rest', stateReads: 1, rightChecks: 1 }, { surface: 'cli', stateReads: 1, rightChecks: 1 }]);
  } finally {
    await h.close();
  }
}, 120_000);
