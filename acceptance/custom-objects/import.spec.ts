// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { X, ada, call, csv, done, forbidden, key, lastEntry, loggedByAssistant, many, mentions, oneEntryFor, properties, property, rest, staff, undoLast, without, withRole } from '../_support/crm.ts';
import { addedIds, allRecords, count, linksOf, runImport, sellerLabel } from './helpers.ts';
import { ident } from '../_support/steps.ts';

function rows(n: number, prefix: string, seller: (i: number) => string = () => ''): Record<string, string>[] {
  return Array.from({ length: n }, (_, i) => ({ address: `${i + 1} ${prefix}`, price: String(100_000 + i), seller: seller(i) }));
}

const MAKE = ['custom-objects.create', 'records.link-labels.create'];

export const uses: BindingFile['uses'] = {
  'custom-objects.import.csv.ac1': [...MAKE, 'contacts.create', 'records.links.list', 'custom-objects.records.list'],
  'custom-objects.import.csv.ac2': [...MAKE, 'contacts.create'],
  'custom-objects.import.csv.ac3': ['custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.list'],
  'custom-objects.import.csv.ac4': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.import.csv.ac5': [...MAKE, 'contacts.create', 'records.links.list', 'custom-objects.records.list', 'activity-log.undo'],
  'custom-objects.import.csv.ac6': ['custom-objects.create', 'custom-objects.records.list'],
};

export default {
  'custom-objects.import.csv.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const a = await ada(h, expect);
    const data = rows(100, `Rue ${o.key}`, (i) => (i === 41 ? ident(h, 'ada@example.com') : ''));
    const mapping = { address: o.nameFieldKey, price: key(o, 'Price'), seller: { link: { labelId: seller.id, matchBy: 'email' } } };
    const job = await runImport(expect, rest(h, 'Sam'), { objectId: o.id, contentBase64: csv(data), mapping });
    expect.equal([job.added, job.rejected], [100, 0], '100 properties are added');
    const page = await done(expect, rest(h, 'Sam'), X.RecordList, { objectId: o.id, filter: { field: o.nameFieldKey, op: 'is', value: `42 Rue ${o.key}` } }, "finding the row with Ada's email");
    const r = page.records[0];
    expect.ok(r !== undefined, "the row with Ada's email is added");
    if (!r) return;
    expect.equal(await linksOf(h, expect, r.id), [[a.id, seller.name]], 'and linked to Ada as seller');
  },
  'custom-objects.import.csv.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const email = `seller-${o.key}@example.com`;
    await many(h, expect, 1, () => ({ email }));
    const data = rows(100, `Rue ${o.key}`, (i) => (i < 5 ? `nobody${i}@nowhere.example` : email));
    const mapping = { address: o.nameFieldKey, price: key(o, 'Price'), seller: { link: { labelId: seller.id, matchBy: 'email' } } };
    const job = await runImport(expect, rest(h, 'Sam'), { objectId: o.id, contentBase64: csv(data), mapping });
    expect.equal([job.added, job.linked, job.unlinked], [100, 95, 5], '100 are added and 95 linked');
    const missed = (job.results ?? []).filter((r) => r.unlinked.length > 0);
    expect.equal(missed.length, 5, 'the result lists the 5 links that could not be made');
    expect.ok(missed.every((r) => r.outcome === 'added' && r.unlinked.every((u) => u.reason.trim().length > 0)), 'each with its reason, while the Record is still added');
  },
  'custom-objects.import.csv.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect, { unique: true });
    const existing = await property(h, expect, o, '12 Rue Royale');
    const data = [...rows(9, `Quai ${o.key}`), { address: '12 Rue Royale', price: '1', seller: '' }];
    const job = await runImport(expect, rest(h, 'Sam'), { objectId: o.id, contentBase64: csv(data), mapping: { address: o.nameFieldKey, price: key(o, 'Price'), seller: null } });
    expect.equal([job.added, job.rejected], [9, 1], 'that row is rejected, and the others are added');
    const rejected = (job.results ?? []).find((r) => r.outcome === 'rejected');
    mentions(expect, rejected?.reason ?? '', ['12 Rue Royale'], 'with the clash named');
    expect.equal(await count(h, expect, o), 10, 'the existing property stays as it was');
    expect.ok((await allRecords(h, expect, o)).includes(existing.id), 'and is not replaced');
  },
  'custom-objects.import.csv.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const data = rows(100, `Rue ${o.key}`);
    await withRole(h, 'Kim', without(o.rightsModule, ['create']), async () => {
      for (const d of staff(h, 'Kim')) {
        forbidden(expect, await call(d, X.ImportStart, { objectId: o.id, fileName: 'properties.csv', contentBase64: csv(data), mapping: { address: o.nameFieldKey, price: key(o, 'Price'), seller: null } }), `over ${d.surface}`);
      }
    });
    expect.equal(await count(h, expect, o), 0, 'nothing is written');
  },
  'custom-objects.import.csv.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const [contactId = ''] = await many(h, expect, 1, () => ({ email: `seller-${o.key}@example.com` }));
    const sam = rest(h, 'Sam');
    const data = rows(100, `Rue ${o.key}`, () => `seller-${o.key}@example.com`);
    const job = await runImport(expect, sam, { objectId: o.id, contentBase64: csv(data), mapping: { address: o.nameFieldKey, price: key(o, 'Price'), seller: { link: { labelId: seller.id, matchBy: 'email' } } } });
    const ids = addedIds(job);
    expect.equal([ids.length, job.linked], [100, 100], 'the import added 100 properties with their links');
    await oneEntryFor(h, expect, ids, 'the import');
    await undoLast(h, expect, sam, ids[0] ?? '', 'undoing the import');
    expect.equal(await count(h, expect, o), 0, 'the 100 properties leave the list');
    expect.equal((await allRecords(h, expect, o, { trash: true })).sort(), [...ids].sort(), 'and move to the trash');
    expect.equal(await linksOf(h, expect, contactId), [], 'with their links');
    const last = await lastEntry(h, ids[0] ?? '');
    expect.ok(ids.every((id) => last.lines.some((l) => l.recordId === id)), 'in one step');
  },
  'custom-objects.import.csv.ac6': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const job = await runImport(expect, assistant.driver('mcp'), { objectId: o.id, contentBase64: csv(rows(50, `Rue ${o.key}`)), mapping: { address: o.nameFieldKey, price: key(o, 'Price'), seller: null } });
    const ids = addedIds(job);
    expect.equal([job.added, ids.length], [50, 50], 'the 50 are added');
    expect.equal(await count(h, expect, o), 50, 'and listed');
    await loggedByAssistant(h, expect, ids[0] ?? '', assistant.grant.id, 'Sam', 'the import');
  },
} satisfies Bindings;
