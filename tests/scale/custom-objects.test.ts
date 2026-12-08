// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from '../test/attack-records.ts';
import { ADMIN, bootedAt, copyRows, measure, note, ok, report, requireTestMachine, rest, seededIds, settled, timedCall, within } from './seed.ts';

const RECORDS = 1_000_000;
const ADD_MS = 300;
const MIN = 60_000;
const TOKEN = 'TPLX';
const record = seededIds('record');

interface CustomObject {
  id: string;
  nameFieldKey: string;
  fields: { key: string; name: string }[];
}

let h: Harness;
let since = '';
let object: CustomObject;
const key = (name: string) => object.fields.find((f) => f.name === name)?.key ?? `(no field ${name})`;

beforeAll(async () => {
  requireTestMachine();
  h = await bootRecords();
  since = await bootedAt(h);
  const admin = rest(h, ADMIN);
  const made = ok<{ object: CustomObject | null }>(
    await admin.call('custom-objects.create', {
      singular: 'Scale Property',
      plural: 'Scale Properties',
      nameField: { name: 'Address' },
      fields: [
        { name: 'Price', type: 'money' },
        { name: 'City', type: 'text' },
      ],
    }),
    'adding the Properties object',
  );
  if (!made.object) throw new Error('custom-objects.create made no object');
  object = made.object;
  const template = ok<{ id: string }>(
    await admin.call('custom-objects.records.create', { objectId: object.id, fields: { [object.nameFieldKey]: `${TOKEN} Rue Royale`, [key('Price')]: 400_000, [key('City')]: 'Paris' } }),
    'adding the template Record',
  );
  const started = performance.now();
  const ids = { [template.id]: record.sql('i') };
  const at = `timestamptz '2026-01-01 00:00:00+00' + i * interval '1 second'`;
  const place = h.world.subAccount('Acme').id;
  for (const [table, column] of [
    ['records', 'id'],
    ['record_state', 'record_id'],
    ['custom_field_index', 'record_id'],
  ] as const) {
    const per = await copyRows(h, table, RECORDS, { where: `t.sub_account_id = $1 AND t.${column} = $2`, params: [place, template.id], ids, token: TOKEN, set: { created_at: at, updated_at: at } });
    note(`SCALE seed: ${table}, ${per} row(s) per Record`);
  }
  note(`SCALE seed: ${RECORDS} Properties copied in ${Math.round((performance.now() - started) / 1000)} s`);
}, 60 * MIN);

beforeEach(async (context) => {
  note(`START ${context.task.name}`);
  await settled(h, since, context.task.name);
});

afterAll(async () => {
  await h?.close();
}, 10 * MIN);

const admin = () => rest(h, ADMIN);
let added = 0;

describe("'Properties' holding 1 million Records", { timeout: 20 * MIN }, () => {
  it('the list counts the million', async () => {
    const page = ok<{ count: number; records: unknown[] }>(await admin().call('custom-objects.records.list', { objectId: object.id, limit: 50 }), 'the list');
    expect(page.count, 'every copied Record is counted').toBeGreaterThanOrEqual(RECORDS);
    expect(page.records.length).toBe(50);
  });

  it('custom-objects.record.create.ac9: adding one more answers within 300 ms at p95, with no limit or upgrade message', async () => {
    const refusals: string[] = [];
    const t = await measure(20, async () => {
      added += 1;
      const { ms, outcome } = await within(h, admin(), 'custom-objects.records.create', { objectId: object.id, fields: { [object.nameFieldKey]: `${added} Scale Street`, [key('Price')]: 250_000 } }, 'adding a Property');
      if (!outcome.ok) refusals.push(`${outcome.error.code}: ${outcome.error.message}`);
      return ms;
    });
    expect(refusals, 'no add is refused for the size of the object').toEqual([]);
    expect(t.p95, report('custom-objects.records.create', t, ADD_MS)).toBeLessThanOrEqual(ADD_MS);
  });

  it('opening a Property (custom-objects.records.get) answers within 300 ms at p95', async () => {
    const t = await measure(30, async () => (await timedCall(h, admin(), 'custom-objects.records.get', { id: record.id(1 + Math.floor(Math.random() * RECORDS)) }, 'opening a Property')).ms);
    expect(t.p95, report('custom-objects.records.get', t, ADD_MS)).toBeLessThanOrEqual(ADD_MS);
  });

  it("the list's first page answers within 300 ms at p95", async () => {
    const t = await measure(30, async () => (await timedCall(h, admin(), 'custom-objects.records.list', { objectId: object.id, limit: 50 }, 'the first page of Properties')).ms);
    expect(t.p95, report('custom-objects.records.list first page', t, ADD_MS)).toBeLessThanOrEqual(ADD_MS);
  });
});
