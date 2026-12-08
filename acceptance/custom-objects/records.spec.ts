// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, loadIn, MISSING, OWNER, R, X, ada, bob, call, done, forbidden, key, lastEntry, loggedBy, loggedByAssistant, mentions, only, properties, property,
  refused, rest, sameRefusal, shaped, staff, undoLast, userId, without, withRole, type CustomObject,
} from '../_support/crm.ts';
import { W, enrolled, enrollmentsOf, trigger } from '../_support/workflows.ts';
import { listening, quiet } from '../workflows/helpers-triggers.ts';
import { allRecords, assignedOn, count, hidesBudget, link, linksOf, sellerLabel } from './helpers.ts';
import { keptFromAgent, liveAgent } from '../records/principals.ts';

async function read(h: Harness, expect: Expect, id: string, who = OWNER) {
  return done(expect, rest(h, who), X.RecordGet, { id }, 'reading the property');
}

async function hits(expect: Expect, d: Driver, o: CustomObject, q: string): Promise<string[]> {
  return (await done(expect, d, C.SearchQuery, { q, kinds: [o.kind] }, `searching ${q}`)).hits.map((x) => x.id);
}

const MAKE = ['custom-objects.create', 'custom-objects.records.create'];
const LINKS = ['contacts.create', 'records.link-labels.create', 'records.links.add', 'records.links.list'];

export const uses: BindingFile['uses'] = {
  'custom-objects.record.update.ac6': ['custom-objects.create', 'custom-objects.records.create', 'workflows.create', 'workflows.publish', 'workflows.enrollments.list'],
  'custom-objects.record.view.ac5': [...MAKE, ...LINKS, 'custom-objects.records.get'],
  'custom-objects.record.create.ac1': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac2': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac3': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac4': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac5': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac6': ['custom-objects.create', 'custom-objects.records.get'],
  'custom-objects.record.create.ac7': ['custom-objects.create', 'custom-objects.records.list'],
  'custom-objects.record.create.ac8': ['custom-objects.create', 'activity-log.undo', 'custom-objects.records.get', 'custom-objects.records.list'],
  'custom-objects.record.view.ac1': [...MAKE, ...LINKS, 'records.notes.create', 'custom-objects.get'],
  'custom-objects.record.view.ac2': MAKE,
  'custom-objects.record.view.ac3': MAKE,
  'custom-objects.record.view.ac4': ['custom-objects.create'],
  'custom-objects.record.update.ac1': [...MAKE, 'custom-objects.records.get'],
  'custom-objects.record.update.ac2': [...MAKE, 'custom-objects.records.get'],
  'custom-objects.record.update.ac3': [...MAKE, 'custom-objects.records.get'],
  'custom-objects.record.update.ac4': [...MAKE, 'custom-objects.records.get'],
  'custom-objects.record.update.ac5': [...MAKE, 'custom-objects.records.get', 'activity-log.undo'],
  'custom-objects.record.delete.ac1': [...MAKE, ...LINKS, 'contacts.get', 'custom-objects.records.get', 'custom-objects.records.list', 'search.query'],
  'custom-objects.record.delete.ac2': [...MAKE, 'custom-objects.records.get'],
  'custom-objects.record.delete.ac3': MAKE,
  'custom-objects.record.delete.ac4': [...MAKE, ...LINKS, 'custom-objects.records.get'],
  'custom-objects.record.delete.ac5': [...MAKE, 'custom-objects.records.get'],
};

export const pending: BindingFile['pending'] = {
  'custom-objects.record.create.ac9': loadIn('custom-objects.test.ts'),
};

export default {
  'custom-objects.record.view.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale', { [key(o, 'Price')]: 400_000 });
    const b = await bob(h, expect);
    await link(h, expect, b.id, r.id, await sellerLabel(h, expect, o));
    const agent = liveAgent(h, ['contacts.get', 'custom-objects.records.get', 'records.timeline.list']);
    keptFromAgent(expect, await call(agent.driver, X.RecordGet, { id: r.id }), ['12 Rue Royale', '400000'], "the Live AI agent reading '12 Rue Royale'");
  },
  'custom-objects.record.create.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    for (const d of staff(h, 'Sam')) {
      const added = await done(expect, d, X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale', [price]: 400_000 } }, `adding 12 Rue Royale over ${d.surface}`);
      expect.equal([added.name, added.fields[price]], ['12 Rue Royale', 400_000], 'with its address and price');
      const top = await done(expect, d, X.RecordList, { objectId: o.id, sort: [{ field: 'createdAt', direction: 'desc' }], limit: 1 }, 'the list, newest first');
      expect.equal(top.records[0]?.id, added.id, 'it shows at the top of the list');
      await loggedBy(h, expect, added.id, 'Sam', 'adding the property');
      expect.equal((await lastEntry(h, added.id)).lines.length, 1, 'in one Activity log entry');
    }
  },
  'custom-objects.record.create.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    await withRole(h, 'Kim', without(o.rightsModule, ['create']), async () => {
      for (const d of staff(h, 'Kim')) forbidden(expect, await call(d, X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } }), `over ${d.surface}`);
    });
    expect.equal(await count(h, expect, o), 0, 'nothing is written');
  },
  'custom-objects.record.create.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    for (const d of staff(h, 'Sam')) {
      const message = refused(expect, await call(d, X.RecordCreate, { objectId: o.id, fields: { [key(o, 'Price')]: 1 } }), 'invalid_input', `a property with no Address over ${d.surface}`, `fields.${o.nameFieldKey}`);
      mentions(expect, message, ['Address'], 'the error names the naming field');
    }
    expect.equal(await count(h, expect, o), 0, 'nothing is written');
  },
  'custom-objects.record.create.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect, { unique: true });
    const first = await property(h, expect, o, '12 Rue Royale');
    const message = refused(expect, await call(rest(h, 'Sam'), X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } }), 'invalid_input', 'another 12 Rue Royale', `fields.${o.nameFieldKey}`);
    mentions(expect, message, ['12 Rue Royale', first.id], 'the error names the clash');
    expect.equal(await count(h, expect, o), 1, 'nothing is written');
  },
  'custom-objects.record.create.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect, { unique: true });
    const first = await property(h, expect, o, '12 Rue Royale', {}, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', assignedOn(o), async () => {
      const outcome = await call(rest(h, 'Kim'), X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } });
      const message = refused(expect, outcome, 'invalid_input', 'Kim adds another 12 Rue Royale', `fields.${o.nameFieldKey}`);
      mentions(expect, message, ['taken'], 'it says the value is taken');
      expect.ok(!JSON.stringify(outcome).includes(first.id), `without naming or linking the other Record: ${message}`);
    });
    expect.equal(await count(h, expect, o), 1, 'nothing is written');
  },
  'custom-objects.record.create.ac6': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale');
    const birch = rest(h, 'Birch Admin', 'Birch');
    sameRefusal(expect, await call(birch, X.RecordGet, { id: r.id }), await call(birch, X.RecordGet, { id: MISSING }), 'the Admin of Birch fetches 12 Rue Royale');
  },
  'custom-objects.record.create.ac7': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const outcome = await call(assistant.driver('mcp'), X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } }, { operationId: randomUUID(), loseFirstReply: true });
    const added = shaped(expect, X.RecordCreate, outcome, 'the retry with the same operation id');
    expect.ok(outcome.ok && outcome.operation?.replayed === true, 'the retry returns the saved result');
    expect.equal(await count(h, expect, o), 1, 'one Record exists');
    await loggedByAssistant(h, expect, added.id, assistant.grant.id, 'Sam', 'the add');
  },
  'custom-objects.record.create.ac8': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const sam = rest(h, 'Sam');
    const added = await done(expect, sam, X.RecordCreate, { objectId: o.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } }, 'adding 12 Rue Royale');
    await undoLast(h, expect, sam, added.id, 'undoing');
    expect.refused(await call(sam, X.RecordGet, { id: added.id }), 'not_found', 'it leaves the live Records');
    expect.ok((await allRecords(h, expect, o, { trash: true })).includes(added.id), 'and moves to the trash');
  },
  'custom-objects.record.view.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale', { [key(o, 'Price')]: 400_000 });
    const a = await ada(h, expect);
    const seller = await sellerLabel(h, expect, o);
    await link(h, expect, a.id, r.id, seller);
    const sam = rest(h, 'Sam');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [r.id], body: 'Viewing on Friday.' }, 'a note');
    for (const d of staff(h, 'Sam')) {
      const started = Date.now();
      const page = await done(expect, d, X.RecordGet, { id: r.id }, `opening 12 Rue Royale over ${d.surface}`);
      const took = Date.now() - started;
      expect.ok(took <= 300, `it opens within the 300 ms budget (took ${took} ms over ${d.surface})`);
      expect.equal([page.name, page.fields[key(o, 'Price')]], ['12 Rue Royale', 400_000], 'with its fields');
    }
    const def = await done(expect, rest(h, ADMIN), X.ObjectGet, { id: o.id }, 'the object');
    const folders = new Set(def.folders.map((f) => f.id));
    expect.ok(def.fields.every((f) => folders.has(f.folderId)), 'its fields come grouped by folder');
    expect.equal(await linksOf(h, expect, r.id), [[a.id, seller.name]], 'Ada with her label');
    const timeline = await done(expect, sam, R.TimelineList, { recordId: r.id }, 'its timeline');
    expect.ok(timeline.entries.some((e) => e.refId === note.id), 'and the note');
  },
  'custom-objects.record.view.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale', {}, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', assignedOn(o), async () => {
      const kim = rest(h, 'Kim');
      sameRefusal(expect, await call(kim, X.RecordGet, { id: r.id }), await call(kim, X.RecordGet, { id: MISSING }), "Kim opens 12 Rue Royale's link");
    });
  },
  'custom-objects.record.view.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const budget = key(o, 'Budget');
    const r = await property(h, expect, o, '12 Rue Royale', { [budget]: 123_456 });
    await withRole(h, 'Kim', hidesBudget(o), async () => {
      const drivers = [...staff(h, 'Kim'), h.assistant('Kim', { subAccount: 'Acme' }).driver('mcp')];
      for (const d of drivers) {
        const page = await done(expect, d, X.RecordGet, { id: r.id }, `Kim reads it over ${d.surface}`);
        expect.ok(!(budget in page.fields) && !JSON.stringify(page).includes('123456'), `Budget and its value appear nowhere over ${d.surface}`);
      }
    });
  },
  'custom-objects.record.view.ac4': async ({ h, expect }) => {
    await properties(h, expect);
    for (const d of staff(h, 'Sam')) {
      const outcome = await call(d, X.RecordGet, { id: MISSING });
      expect.refused(outcome, 'not_found', `a property link whose id never existed over ${d.surface}`);
      expect.ok(!outcome.ok && outcome.status === 404, 'not found, never a server error');
    }
  },
  'custom-objects.record.update.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    for (const d of staff(h, 'Sam')) {
      const r = await property(h, expect, o, `12 Rue Royale ${d.surface}`, { [price]: 400_000 });
      const saved = await done(expect, d, X.RecordUpdate, { id: r.id, fields: { [price]: 380_000 } }, `changing the price over ${d.surface}`);
      expect.equal(saved.fields[price], 380_000, 'the new price is saved');
      const last = await loggedBy(h, expect, r.id, 'Sam', 'the change');
      const line = last.lines.find((l) => l.recordId === r.id);
      expect.ok(JSON.stringify(line?.before).includes('400000') && JSON.stringify(line?.after).includes('380000'), `the Activity log has the before and after values: ${JSON.stringify(line)}`);
    }
  },
  'custom-objects.record.update.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [price]: 400_000 });
    await withRole(h, 'Kim', only(o.rightsModule, ['view']), async () => {
      for (const d of staff(h, 'Kim')) forbidden(expect, await call(d, X.RecordUpdate, { id: r.id, fields: { [price]: 1 } }), `over ${d.surface}`);
    });
    expect.equal((await read(h, expect, r.id)).fields[price], 400_000, 'nothing changes');
  },
  'custom-objects.record.update.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect, { unique: true });
    const royale = await property(h, expect, o, '12 Rue Royale');
    const vert = await property(h, expect, o, '3 Quai Vert');
    const message = refused(expect, await call(rest(h, 'Sam'), X.RecordUpdate, { id: vert.id, fields: { [o.nameFieldKey]: '12 Rue Royale' } }), 'invalid_input', "changing 3 Quai Vert to 12 Rue Royale", `fields.${o.nameFieldKey}`);
    mentions(expect, message, ['12 Rue Royale', royale.id], 'the error names the clash');
    expect.equal((await read(h, expect, vert.id)).name, '3 Quai Vert', 'nothing changes');
  },
  'custom-objects.record.update.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [price]: 400_000 });
    await done(expect, rest(h, 'Kim'), X.RecordUpdate, { id: r.id, version: r.version, fields: { [price]: 390_000 } }, "Kim's change");
    const message = refused(expect, await call(rest(h, 'Sam'), X.RecordUpdate, { id: r.id, version: r.version, fields: { [price]: 370_000 } }), 'invalid_input', 'saving over an older version', 'version');
    mentions(expect, message, ['390000'], "the conflict shows Kim's change");
    expect.equal((await read(h, expect, r.id)).fields[price], 390_000, 'nothing is overwritten');
  },
  'custom-objects.record.update.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [price]: 400_000 });
    const sam = rest(h, 'Sam');
    await done(expect, sam, X.RecordUpdate, { id: r.id, fields: { [price]: 380_000 } }, 'changing the price');
    await undoLast(h, expect, sam, r.id, 'undoing');
    expect.equal((await read(h, expect, r.id)).fields[price], 400_000, 'the old price is back');
  },
  'custom-objects.record.delete.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    for (const d of staff(h, 'Sam')) {
      const address = `12 Rue Royale ${d.surface}`;
      const r = await property(h, expect, o, address);
      const a = await ada(h, expect);
      await link(h, expect, a.id, r.id, seller);
      await done(expect, d, X.RecordDelete, { id: r.id }, `deleting it over ${d.surface}`);
      expect.refused(await call(d, X.RecordGet, { id: r.id }), 'not_found', 'it leaves the live Records');
      expect.ok(!(await allRecords(h, expect, o)).includes(r.id), 'and the list');
      expect.ok(!(await hits(expect, d, o, address)).includes(r.id), 'and search');
      expect.ok((await allRecords(h, expect, o, { trash: true })).includes(r.id), 'it shows in the trash');
      expect.equal((await done(expect, d, C.ContactGet, { id: a.id }, 'Ada stays')).deletedAt, null, 'Ada stays');
      expect.ok(!(await linksOf(h, expect, a.id)).some(([id]) => id === r.id), 'and her page no longer lists it');
    }
  },
  'custom-objects.record.delete.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale');
    await withRole(h, 'Kim', without(o.rightsModule, ['delete']), async () => {
      for (const d of staff(h, 'Kim')) forbidden(expect, await call(d, X.RecordDelete, { id: r.id }), `over ${d.surface}`);
    });
    expect.equal((await read(h, expect, r.id)).deletedAt, null, 'nothing changes');
  },
  'custom-objects.record.delete.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale');
    const sam = rest(h, 'Sam');
    await done(expect, sam, X.RecordDelete, { id: r.id }, 'deleting it');
    await done(expect, sam, X.RecordDelete, { id: r.id }, 'deleting it again through REST');
  },
  'custom-objects.record.delete.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale');
    const a = await ada(h, expect);
    const seller = await sellerLabel(h, expect, o);
    await link(h, expect, a.id, r.id, seller);
    const sam = rest(h, 'Sam');
    await done(expect, sam, X.RecordDelete, { id: r.id }, 'deleting it');
    await done(expect, sam, X.RecordRestore, { id: r.id }, 'restoring it');
    await loggedBy(h, expect, r.id, 'Sam', 'the restore');
    expect.equal((await read(h, expect, r.id)).deletedAt, null, 'it is back');
    expect.equal(await linksOf(h, expect, r.id), [[a.id, seller.name]], 'with its link to Ada');
  },
  'custom-objects.record.delete.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const r = await property(h, expect, o, '12 Rue Royale');
    expect.refused(await call(rest(h, 'Birch Admin', 'Birch'), X.RecordDelete, { id: r.id }), 'not_found', 'the Admin of Birch deletes it by id');
    expect.equal((await read(h, expect, r.id)).deletedAt, null, 'nothing changes');
  },
  'custom-objects.record.update.ac6': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const price = key(o, 'Price');
    const wf = await listening(h, expect, 'Price change', trigger(W.TRIGGERS.fieldChanged, { kind: o.kind, field: price }));
    const rue = await property(h, expect, o, '12 Rue Royale', { [price]: 500_000 });
    await done(expect, rest(h, 'Sam'), X.RecordUpdate, { id: rue.id, fields: { [price]: 480_000 } }, "changing the 'Price' of '12 Rue Royale'");
    await enrolled(h, expect, wf.id, rue.id, 'the property enrolled');
    await quiet(3_000);
    expect.equal((await enrollmentsOf(h, expect, wf.id, rue.id)).length, 1, 'the property is enrolled once');
  },
} satisfies Bindings;
