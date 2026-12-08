// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, R, X, approvalOf, call, done, fresh, loggedBy, loggedByAssistant, many, mentions, properties, property, refused, rest, staff, undoLast,
  type CustomObject,
} from '../_support/crm.ts';
import { W, enrolled, trigger } from '../_support/workflows.ts';
import { listening } from '../workflows/helpers-triggers.ts';
import { allRecords, count, linksOf, menu, noObjects, sellerLabel, link } from './helpers.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

const LISTEN = ['workflows.create', 'workflows.publish', 'workflows.enrollments.list'];

async function fill(h: Harness, expect: Expect, o: CustomObject, n: number, prefix = 'Rue'): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await property(h, expect, o, `${i + 1} ${prefix} ${o.key}`)).id);
  return ids;
}

const PROPERTY = { singular: 'Property', plural: 'Properties', nameField: { name: 'Address' }, fields: [{ name: 'Price', type: 'money' as const }] };

export const uses: BindingFile['uses'] = {
  'custom-objects.create.ac1': ['custom-objects.list', 'custom-objects.delete', 'custom-objects.records.list'],
  'custom-objects.create.ac2': ['custom-objects.list'],
  'custom-objects.create.ac3': ['custom-objects.list'],
  'custom-objects.create.ac5': ['custom-objects.records.create', 'custom-objects.get'],
  'custom-objects.create.ac6': ['custom-objects.get'],
  'custom-objects.create.ac8': ['custom-objects.get'],
  'custom-objects.create.ac9': ['custom-objects.list', 'activity-log.undo'],
  'custom-objects.delete.ac1': ['custom-objects.create', 'custom-objects.records.create', 'custom-objects.list', 'custom-objects.records.list'],
  'custom-objects.delete.ac2': [
    'custom-objects.create', 'custom-objects.records.create', 'contacts.create', 'records.link-labels.create', 'records.links.add', 'records.links.list',
    'custom-objects.list', 'custom-objects.records.list',
  ],
  'custom-objects.delete.ac3': ['custom-objects.create', 'custom-objects.get'],
  'custom-objects.delete.ac5': ['custom-objects.create', 'custom-objects.records.create', 'approvals.get', 'custom-objects.get', 'custom-objects.records.list'],
  'custom-objects.create.ac4': [...LISTEN, 'custom-objects.records.create', 'custom-objects.list'],
  'custom-objects.delete.ac6': [...LISTEN, 'custom-objects.create'],
  'custom-objects.create.ac7': [...ASK_TOOLS, 'custom-objects.list', 'custom-objects.delete'],
};


export default {
  'custom-objects.create.ac1': async ({ h, expect }) => {
    for (const d of staff(h, ADMIN)) {
      await noObjects(h, expect);
      const made = await done(expect, d, X.ObjectCreate, PROPERTY, `creating Properties over ${d.surface}`);
      const o = made.object;
      expect.ok(o !== null, 'the object is created');
      if (!o) return;
      expect.equal([o.singular, o.plural], ['Property', 'Properties'], 'with its names');
      expect.ok(o.fields.some((f) => f.name === 'Address' && f.key === o.nameFieldKey && f.type === 'text'), 'Address is its text naming field');
      expect.ok(o.fields.some((f) => f.name === 'Price' && f.type === 'money'), 'Price is a money field');
      expect.ok((await menu(h, expect)).some((m) => m.id === o.id && m.plural === 'Properties'), "'Properties' appears in the menu");
      const list = await done(expect, d, X.RecordList, { objectId: o.id }, 'its list');
      expect.equal([list.records.length, list.count], [0, 0], 'with an empty list');
      await loggedBy(h, expect, o.id, ADMIN, 'creating Properties');
    }
  },
  'custom-objects.create.ac2': async ({ h, expect }) => {
    const before = (await menu(h, expect)).length;
    for (const d of staff(h, 'Sam')) {
      refused(expect, await call(d, X.ObjectCreate, { ...PROPERTY, plural: fresh('Properties') }), 'forbidden', `Sam creates Property over ${d.surface}`);
    }
    expect.equal((await menu(h, expect)).length, before, 'nothing is created');
  },
  'custom-objects.create.ac3': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = (await menu(h, expect)).length;
    const clash = refused(expect, await call(admin, X.ObjectCreate, { singular: fresh('Thing'), plural: 'Contacts', nameField: { name: 'Name' } }), 'invalid_input', 'plural Contacts', 'plural');
    mentions(expect, clash, ['Contacts'], 'the error names the clash');
    const unnamed = refused(expect, await call(admin, X.ObjectCreate, { singular: fresh('Thing'), plural: fresh('Things') }), 'invalid_input', 'no naming field', 'nameField');
    mentions(expect, unnamed, ['nam'], 'the error names the naming field');
    expect.equal((await menu(h, expect)).length, before, 'nothing is created');
  },
  'custom-objects.create.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    await property(h, expect, o, '12 Rue Royale');
    const message = refused(expect, await call(rest(h, ADMIN), X.ObjectUpdate, { id: o.id, key: `${o.key}-renamed` }), 'invalid_input', 'changing the key', 'key');
    mentions(expect, message, ['fixed'], 'it says the key is fixed once set');
    expect.equal((await done(expect, rest(h, ADMIN), X.ObjectGet, { id: o.id }, 'reading the object')).key, o.key, 'the key is unchanged');
  },
  'custom-objects.create.ac6': async ({ h, expect }) => {
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' });
    const made = await done(
      expect,
      assistant.driver('mcp'),
      X.ObjectCreate,
      { singular: 'Property', plural: fresh('Properties'), nameField: { name: 'Address' }, fields: [{ name: 'Price', type: 'money' }, { name: 'Bedrooms', type: 'number' }] },
      'the assistant creates Property with two fields',
    );
    const o = made.object;
    expect.ok(o !== null, 'the object is created');
    if (!o) return;
    const read = await done(expect, rest(h, ADMIN), X.ObjectGet, { id: o.id }, 'the object exists');
    expect.ok(['Price', 'Bedrooms'].every((name) => read.fields.some((f) => f.name === name)), 'with its two fields');
    await loggedByAssistant(h, expect, o.id, assistant.grant.id, ADMIN, 'the create');
  },
  'custom-objects.create.ac8': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const birch = rest(h, 'Birch Admin', 'Birch');
    expect.refused(await call(birch, X.ObjectGet, { key: o.key }), 'not_found', "the Admin of Birch reads 'Properties' by its key");
    expect.refused(await call(birch, X.ObjectGet, { id: o.id }), 'not_found', 'and by its id');
  },
  'custom-objects.create.ac9': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const o = await properties(h, expect);
    await undoLast(h, expect, admin, o.id, 'undoing the create');
    expect.ok(!(await menu(h, expect)).some((m) => m.id === o.id), "'Properties' leaves the menu");
    expect.ok((await menu(h, expect, true)).some((m) => m.id === o.id && m.deletedAt !== null), 'and moves to the trash');
  },
  'custom-objects.create.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    await fill(h, expect, o, 30);
    const wf = await listening(h, expect, 'New listing', trigger(W.TRIGGERS.recordCreated, { kind: o.kind }));
    const renamed = await done(expect, rest(h, ADMIN), X.ObjectUpdate, { id: o.id, singular: 'Listing', plural: 'Listings' }, "renaming it 'Listings'");
    const shown = (await menu(h, expect)).find((m) => m.id === o.id);
    expect.equal([shown?.singular, shown?.plural], ['Listing', 'Listings'], "the menu and pages say 'Listings'");
    expect.equal(renamed.key, o.key, 'its key is unchanged');
    const r = await property(h, expect, o, `1 Rue Nouvelle ${o.key}`);
    await enrolled(h, expect, wf.id, r.id, 'the workflow still runs for a new listing');
  },
  'custom-objects.delete.ac6': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const wf = await listening(h, expect, 'New property', trigger(W.TRIGGERS.recordCreated, { kind: o.kind }));
    const preview = await done(expect, rest(h, ADMIN), X.ObjectDelete, { id: o.id, preview: true }, "asking to delete 'Properties'");
    expect.ok(preview.usedBy.some((u) => u.id === wf.id), `the preview names that workflow, got ${JSON.stringify(preview.usedBy)}`);
    expect.equal(preview.deleted, false, 'before they confirm');
  },
  'custom-objects.delete.ac1': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const o = await properties(h, expect);
    const ids = await fill(h, expect, o, 50);
    const preview = await done(expect, admin, X.ObjectDelete, { id: o.id, preview: true }, 'the preview');
    expect.equal([preview.records, preview.deleted], [50, false], 'the preview counts 50 Records and deletes nothing');
    expect.ok((await menu(h, expect)).some((m) => m.id === o.id), 'the object stays until confirmed');
    const deleted = await done(expect, admin, X.ObjectDelete, { id: o.id }, 'deleting Properties');
    expect.equal(deleted.deleted, true, 'it is deleted');
    expect.ok(!(await menu(h, expect)).some((m) => m.id === o.id), 'it leaves the menu');
    expect.ok((await menu(h, expect, true)).some((m) => m.id === o.id), 'the object shows in the trash');
    expect.equal((await allRecords(h, expect, o, { who: ADMIN, trash: true })).sort(), [...ids].sort(), 'with its 50 Records');
  },
  'custom-objects.delete.ac2': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const contacts = await many(h, expect, 50);
    const ids = await fill(h, expect, o, 50);
    for (const [i, id] of ids.entries()) await link(h, expect, contacts[i] ?? '', id, seller);
    await done(expect, admin, X.ObjectDelete, { id: o.id }, 'deleting Properties');
    await done(expect, admin, X.ObjectRestore, { id: o.id }, 'restoring it');
    expect.ok((await menu(h, expect)).some((m) => m.id === o.id), 'the object is back');
    expect.equal((await allRecords(h, expect, o, { who: ADMIN })).sort(), [...ids].sort(), 'with its 50 Records');
    for (const [i, id] of ids.entries()) expect.equal(await linksOf(h, expect, id, ADMIN), [[contacts[i] ?? '', seller.name]], 'and their links');
  },
  'custom-objects.delete.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    for (const d of staff(h, 'Sam')) refused(expect, await call(d, X.ObjectDelete, { id: o.id }), 'forbidden', `Sam deletes Properties over ${d.surface}`);
    expect.equal((await done(expect, rest(h, ADMIN), X.ObjectGet, { id: o.id }, 'reading the object')).deletedAt, null, 'nothing changes');
  },
  'custom-objects.delete.ac4': async ({ h, expect }) => {
    for (const d of staff(h, ADMIN)) {
      const message = refused(expect, await call(d, X.ObjectDelete, { id: 'contact' }), 'invalid_input', `deleting the Contacts kind over ${d.surface}`, 'id');
      mentions(expect, message, ['built-in'], 'it says built-in kinds cannot be deleted');
    }
  },
  'custom-objects.delete.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    await fill(h, expect, o, 50);
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, X.ObjectDelete, { id: o.id }), 'the assistant deletes Properties');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await done(expect, rest(h, ADMIN), X.ObjectGet, { id: o.id }, 'reading the object')).deletedAt, null, "'Properties' stays until someone approves");
    expect.equal(await count(h, expect, o), 50, 'with its 50 Records');
  },
  'custom-objects.create.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    await noObjects(h, expect);
    const asked = await askFor(h, expect, ADMIN, 'I want to track properties', [
      {
        tool: 'custom-objects.create',
        input: { singular: 'Property', plural: 'Properties', nameField: { name: 'Address' }, fields: [{ name: 'Bedrooms', type: 'number' }, { name: 'Listing price', type: 'money' }] },
      },
    ]);
    const card = cardOf(expect, asked, 'custom-objects.create', 'the new object');
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, ['Properties', 'Address', 'Bedrooms', 'Listing price'], 'the card shows the object and its fields');
    expect.equal((await menu(h, expect)).length, 0, 'nothing is created until the Admin confirms the card');
  },
} satisfies Bindings;
