// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customFieldIndex, customFields, records } from '../src/schema.ts';
import { createTenantDatabase } from '../src/tenant.ts';
import { appPool, asUser, contact, makeWorld, migratorPool, sqlState, type World } from './world.ts';

let migrator: pg.Pool;
let w: World;
let budget: string;
let city: string;
let acmeCompany: string;

const FK = '23503';
const CHECK = '23514';

beforeAll(async () => {
  migrator = migratorPool();
  w = await makeWorld(migrator);
  budget = newId();
  city = newId();
  acmeCompany = newId();
  await migrator.query(
    `INSERT INTO custom_fields (sub_account_id, account_id, id, kind, index_type) VALUES
       ($1, $2, $3, 'contact', 'number'), ($1, $2, $4, 'contact', 'text')`,
    [w.acme, w.harbor, budget, city],
  );
  await migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'company', $3)`, [
    w.acme,
    w.harbor,
    acmeCompany,
  ]);
});

afterAll(async () => {
  await migrator.end();
});

function indexValue(row: {
  sub?: string;
  account?: string;
  field?: string;
  record: string;
  kind?: string;
  type?: string;
  text?: string | null;
  num?: string | null;
}) {
  return migrator.query(
    `INSERT INTO custom_field_index
       (sub_account_id, account_id, field_id, record_id, kind, index_type, value_text, value_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      row.sub ?? w.acme,
      row.account ?? w.harbor,
      row.field ?? budget,
      row.record,
      row.kind ?? 'contact',
      row.type ?? 'number',
      row.text ?? null,
      row.num === undefined ? '1200' : row.num,
    ],
  );
}

describe('tenant-inclusive foreign keys', () => {
  it("refuse a Sub-account under another Account's Brand", async () => {
    const q = migrator.query(`INSERT INTO sub_accounts (id, account_id, brand_id, name) VALUES ($1, $2, $3, 'Fir')`, [
      newId(),
      w.harbor,
      w.juniperBrand,
    ]);
    expect(await sqlState(q)).toBe(FK);
  });

  it("refuse reach into another Account's Sub-account", async () => {
    const q = migrator.query(`INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)`, [
      w.juniperSub,
      w.harbor,
      w.lee,
    ]);
    expect(await sqlState(q)).toBe(FK);
    const asJuniper = migrator.query(`INSERT INTO user_reach (sub_account_id, account_id, user_id) VALUES ($1, $2, $3)`, [
      w.juniperSub,
      w.juniper,
      w.lee,
    ]);
    expect(await sqlState(asJuniper)).toBe(FK);
  });

  it('refuse a Record whose Account is not its Sub-account\'s Account', async () => {
    const q = migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [
      w.acme,
      w.juniper,
      newId(),
    ]);
    expect(await sqlState(q)).toBe(FK);
  });

  it("refuse a custom field on another Account's Sub-account", async () => {
    const q = migrator.query(
      `INSERT INTO custom_fields (sub_account_id, account_id, id, kind, index_type) VALUES ($1, $2, $3, 'contact', 'text')`,
      [w.juniperSub, w.harbor, newId()],
    );
    expect(await sqlState(q)).toBe(FK);
  });
});

describe('the custom-field index', () => {
  it("indexes a value of the field's own kind of Record in the same Sub-account", async () => {
    await indexValue({ record: contact(w, w.acme) });
    const { rows } = await migrator.query<{ value_number: string }>(
      'SELECT value_number FROM custom_field_index WHERE field_id = $1 AND record_id = $2',
      [budget, contact(w, w.acme)],
    );
    expect(rows).toEqual([{ value_number: '1200' }]);
  });

  it("refuses a value pointing at another Sub-account's Record", async () => {
    expect(await sqlState(indexValue({ record: contact(w, w.birch) }))).toBe(FK);
    expect(await sqlState(indexValue({ record: contact(w, w.juniperSub) }))).toBe(FK);
  });

  it('refuses a value pointing at a missing Record', async () => {
    expect(await sqlState(indexValue({ record: newId() }))).toBe(FK);
  });

  it('refuses a value pointing at a Record of the wrong kind', async () => {
    expect(await sqlState(indexValue({ record: acmeCompany, kind: 'company' }))).toBe(FK);
    expect(await sqlState(indexValue({ record: acmeCompany }))).toBe(FK);
  });

  it("refuses a field from another Sub-account", async () => {
    const birchField = newId();
    await migrator.query(
      `INSERT INTO custom_fields (sub_account_id, account_id, id, kind, index_type) VALUES ($1, $2, $3, 'contact', 'number')`,
      [w.birch, w.harbor, birchField],
    );
    expect(await sqlState(indexValue({ field: birchField, record: contact(w, w.acme) }))).toBe(FK);
  });

  it("refuses a value in a column other than the field's type", async () => {
    expect(await sqlState(indexValue({ record: contact(w, w.acme), field: city, type: 'number', num: '5' }))).toBe(FK);
    expect(await sqlState(indexValue({ record: contact(w, w.acme), field: city, type: 'text', num: '5' }))).toBe(CHECK);
    expect(await sqlState(indexValue({ record: contact(w, w.acme), field: city, type: 'text', text: 'Paris', num: '5' }))).toBe(CHECK);
    expect(await sqlState(indexValue({ record: contact(w, w.acme), field: city, type: 'text', num: null }))).toBe(CHECK);
  });

  it('holds several values of one field in order, and loses them with the Record', async () => {
    const ada = newId();
    await migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [w.acme, w.harbor, ada]);
    await migrator.query(
      `INSERT INTO custom_field_index (sub_account_id, account_id, field_id, record_id, position, kind, index_type, value_text)
       VALUES ($1, $2, $3, $4, 0, 'contact', 'text', 'Paris'), ($1, $2, $3, $4, 1, 'contact', 'text', 'Lyon')`,
      [w.acme, w.harbor, city, ada],
    );
    await migrator.query('DELETE FROM records WHERE id = $1', [ada]);
    const { rows } = await migrator.query('SELECT 1 FROM custom_field_index WHERE record_id = $1', [ada]);
    expect(rows).toEqual([]);
  });

  it('stop a link the app can see on both ends from crossing Sub-accounts', async () => {
    const app = appPool();
    try {
      const db = createTenantDatabase(app);
      const write = db.withTenant(asUser(w.harbor, null, w.ownerOfHarbor), (tx) =>
        tx.insert(customFieldIndex).values({
          subAccountId: w.acme,
          accountId: w.harbor,
          fieldId: budget,
          recordId: contact(w, w.birch),
          kind: 'contact',
          indexType: 'number',
          valueNumber: '10',
        }),
      );
      expect(await sqlState(write)).toBe(FK);
      const fields = await db.withTenant(asUser(w.harbor, w.birch, w.lee), (tx) =>
        tx.select().from(customFields).where(eq(customFields.id, budget)),
      );
      expect(fields).toEqual([]);
    } finally {
      await app.end();
    }
  });
});

describe('the Record identity table', () => {
  it("never changes a Record's kind, Sub-account or id", async () => {
    const id = contact(w, w.cedar);
    expect(await sqlState(migrator.query(`UPDATE records SET kind = 'company' WHERE id = $1`, [id]))).toBe(CHECK);
    expect(await sqlState(migrator.query(`UPDATE records SET sub_account_id = $2 WHERE id = $1`, [id, w.birch]))).toBe(CHECK);
    expect(await sqlState(migrator.query(`UPDATE records SET id = $2 WHERE id = $1`, [id, newId()]))).toBe(CHECK);
    await migrator.query('UPDATE records SET deleted_at = now() WHERE id = $1', [id]);
    await migrator.query('UPDATE records SET deleted_at = NULL WHERE id = $1', [id]);
  });

  it('accepts only known kinds and custom-object kinds', async () => {
    const insert = (kind: string) =>
      migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, $3, $4)`, [w.cedar, w.harbor, kind, newId()]);
    await insert(`custom:${newId()}`);
    expect(await sqlState(insert('lead'))).toBe(CHECK);
    expect(await sqlState(insert('custom:pets'))).toBe(CHECK);
  });

  it('refuses a Record in a Sub-account that does not exist', async () => {
    const q = migrator.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, 'contact', $3)`, [
      newId(),
      w.harbor,
      newId(),
    ]);
    expect(await sqlState(q)).toBe(FK);
    expect(records.id.name).toBe('id');
  });
});
