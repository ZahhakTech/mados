// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  ADMIN, BIRCH_ADMIN, CO, MISSING, OWNER, R, ada, bob, call, company, done, forbidden, loggedBy, loggedByAssistant, northwind, oneEntryFor, refused, rest, undoLast, userId, withRole,
  without,
} from '../_support/crm.ts';
import type { In, Out } from '../contracts/shared.ts';
import { linkTo, linked } from './helpers.ts';

const BASE = Math.floor(Math.random() * 9000);
let phones = 0;
function freshPhone(): string {
  return `+1312555${String(1000 + ((BASE + ++phones) % 9000))}`;
}

type Pair = Out<typeof CO.DuplicatesList>['pairs'][number];

async function twins(h: Harness, expect: Expect, extra: { a?: Partial<In<typeof CO.CompanyCreate>>; b?: Partial<In<typeof CO.CompanyCreate>> } = {}) {
  const phone = freshPhone();
  const n = await northwind(h, expect, { phone, ...extra.a });
  const ltd = await company(h, expect, 'Northwind Ltd', { phone, ...extra.b });
  return { n, ltd, phone };
}

async function pairOf(h: Harness, expect: Expect, ids: readonly string[], who = 'Sam'): Promise<Pair | undefined> {
  const pairs = (await done(expect, rest(h, who), CO.DuplicatesList, {}, `${who} opens the duplicates view`)).pairs;
  return pairs.find((p) => ids.every((id) => p.companyIds.includes(id)));
}

const MERGE_READS = ['companies.create', 'companies.get', 'contacts.create', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add', 'records.links.list', 'records.notes.create', 'records.timeline.list'];

export const uses: BindingFile['uses'] = {
  'companies.duplicate.find.ac1': ['companies.create'],
  'companies.duplicate.find.ac2': ['companies.create', 'companies.update'],
  'companies.duplicate.find.ac3': ['companies.create'],
  'companies.duplicate.find.ac5': ['companies.create', 'activity-log.undo'],
  'companies.merge.ac1': MERGE_READS,
  'companies.merge.ac2': ['companies.create', 'companies.get', 'companies.update'],
  'companies.merge.ac3': [...MERGE_READS, 'activity-log.undo'],
  'companies.merge.ac4': ['companies.create', 'companies.get'],
  'companies.merge.ac5': ['companies.create', 'companies.get'],
  'companies.merge.ac6': ['companies.create', 'companies.get'],
};

export default {
  'companies.duplicate.find.ac1': async ({ h, expect }) => {
    const { n, ltd, phone } = await twins(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const pair = (await done(expect, d, CO.DuplicatesList, {}, `the duplicates view over ${d.surface}`)).pairs.find((p) => p.companyIds.includes(n.id) && p.companyIds.includes(ltd.id));
      expect.ok(pair !== undefined, 'the pair is listed');
      expect.ok(pair?.reasons.some((r) => r.field === 'phone' && r.value === phone), `with the shared phone as the reason: ${JSON.stringify(pair)}`);
    }
  },
  'companies.duplicate.find.ac2': async ({ h, expect }) => {
    const { n, ltd } = await twins(h, expect);
    const pair = await pairOf(h, expect, [n.id, ltd.id]);
    if (!pair) throw new Error('the pair is not listed to begin with');
    await done(expect, rest(h, 'Sam'), CO.DuplicatesDismiss, { id: pair.id }, 'dismissing it');
    expect.equal(await pairOf(h, expect, [n.id, ltd.id]), undefined, 'it is no longer listed');
    await done(expect, rest(h, 'Sam'), CO.CompanyUpdate, { id: ltd.id, city: 'Lyon' }, "an edit to 'Northwind Ltd'");
    expect.equal(await pairOf(h, expect, [n.id, ltd.id]), undefined, 'and is not suggested again');
  },
  'companies.duplicate.find.ac3': async ({ h, expect }) => {
    const { n, ltd } = await twins(h, expect, { a: { ownerId: userId(h, 'Kim') }, b: { ownerId: userId(h, 'Sam') } });
    expect.ok((await pairOf(h, expect, [n.id, ltd.id], OWNER)) !== undefined, 'the Owner sees the pair');
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const pairs = (await done(expect, rest(h, 'Kim'), CO.DuplicatesList, {}, 'Kim opens the duplicates view')).pairs;
      expect.ok(!pairs.some((p) => p.companyIds.includes(ltd.id)), "the pair is not listed, nor is 'Northwind Ltd'");
    });
  },
  'companies.duplicate.find.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, 'Sam'), CO.DuplicatesDismiss, { id: MISSING }), 'not_found', 'dismissing a pair that does not exist through REST');
    expect.ok(/not found|no such/i.test(message), `the error says the pair is not found: ${message}`);
  },
  'companies.duplicate.find.ac5': async ({ h, expect }) => {
    const { n, ltd } = await twins(h, expect);
    const pair = await pairOf(h, expect, [n.id, ltd.id]);
    if (!pair) throw new Error('the pair is not listed to begin with');
    const sam = rest(h, 'Sam');
    await done(expect, sam, CO.DuplicatesDismiss, { id: pair.id }, 'dismissing it');
    await undoLast(h, expect, sam, pair.id, 'undoing the dismissal');
    expect.ok((await pairOf(h, expect, [n.id, ltd.id])) !== undefined, 'the pair is listed again');
  },
  'companies.merge.ac1': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const { n, ltd } = await twins(h, expect);
    const b = await bob(h, expect);
    await linkTo(h, expect, b.id, ltd.id, 'advisor');
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [ltd.id], body: 'From the Ltd side' }, "a note on 'Northwind Ltd'");
    const preview = await done(expect, sam, CO.MergePreview, { keepId: n.id, mergeId: ltd.id }, 'previewing the merge');
    expect.ok(preview.moves.links >= 1 && preview.moves.notes >= 1, `the preview counts the link and the note: ${JSON.stringify(preview.moves)}`);
    const kept = await done(expect, sam, CO.MergeApply, { previewId: preview.id }, 'applying it');
    expect.equal(kept.id, n.id, 'Northwind remains');
    expect.refused(await call(sam, CO.CompanyGet, { id: ltd.id }), 'not_found', "'Northwind Ltd' is removed");
    expect.ok((await linked(h, expect, n.id)).some((l) => l.id === b.id), "with Bob's link");
    expect.ok((await done(expect, sam, R.TimelineList, { recordId: n.id, types: ['note'] }, 'its timeline')).entries.some((e) => e.refId === note.id), 'and the note');
    await oneEntryFor(h, expect, [n.id, ltd.id], 'the merge');
    await loggedBy(h, expect, n.id, 'Sam', 'the merge');
  },
  'companies.merge.ac2': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const { n, ltd } = await twins(h, expect, { b: { city: 'Paris' } });
    const preview = await done(expect, sam, CO.MergePreview, { keepId: n.id, mergeId: ltd.id }, 'previewing the merge');
    await done(expect, rest(h, 'Kim'), CO.CompanyUpdate, { id: ltd.id, city: 'Lyon' }, "Kim edits 'Northwind Ltd'");
    refused(expect, await call(sam, CO.MergeApply, { previewId: preview.id }), 'invalid_input', 'applying the old preview', 'previewId');
    const [a, b] = [await done(expect, sam, CO.CompanyGet, { id: n.id }, 'Northwind'), await done(expect, sam, CO.CompanyGet, { id: ltd.id }, "'Northwind Ltd'")];
    expect.equal([a.deletedAt, b.deletedAt, b.city], [null, null, 'Lyon'], 'nothing changes');
  },
  'companies.merge.ac3': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const { n, ltd } = await twins(h, expect);
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    await linkTo(h, expect, a.id, n.id, 'employee');
    await linkTo(h, expect, b.id, ltd.id, 'advisor');
    const noteN = await done(expect, sam, R.NoteCreate, { recordIds: [n.id], body: 'Northwind side' }, 'a note on Northwind');
    const noteL = await done(expect, sam, R.NoteCreate, { recordIds: [ltd.id], body: 'Ltd side' }, "a note on 'Northwind Ltd'");
    const preview = await done(expect, sam, CO.MergePreview, { keepId: n.id, mergeId: ltd.id }, 'previewing');
    await done(expect, sam, CO.MergeApply, { previewId: preview.id }, 'merging');
    await undoLast(h, expect, sam, ltd.id, 'undoing the merge');
    const notes = async (id: string) => (await done(expect, sam, R.TimelineList, { recordId: id, types: ['note'] }, 'notes')).entries.map((e) => e.refId);
    expect.equal((await done(expect, sam, CO.CompanyGet, { id: ltd.id }, "'Northwind Ltd' is back")).deletedAt, null, 'both Companies are back');
    const [linksN, linksL] = [await linked(h, expect, n.id), await linked(h, expect, ltd.id)];
    expect.ok(linksN.some((l) => l.id === a.id) && !linksN.some((l) => l.id === b.id), 'Northwind has its own links');
    expect.ok(linksL.some((l) => l.id === b.id) && !linksL.some((l) => l.id === a.id), "'Northwind Ltd' has its own links");
    const [nn, nl] = [await notes(n.id), await notes(ltd.id)];
    expect.ok(nn.includes(noteN.id) && !nn.includes(noteL.id), 'Northwind has its own note');
    expect.ok(nl.includes(noteL.id), "'Northwind Ltd' has its own note");
  },
  'companies.merge.ac4': async ({ h, expect }) => {
    const { n, ltd } = await twins(h, expect);
    const preview = await done(expect, rest(h, ADMIN), CO.MergePreview, { keepId: n.id, mergeId: ltd.id }, 'an Admin previews the merge');
    await withRole(h, 'Kim', without('companies', ['delete']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, CO.MergeApply, { previewId: preview.id }), `applying it over ${d.surface}`);
    });
    expect.equal((await done(expect, rest(h, OWNER), CO.CompanyGet, { id: ltd.id }, "'Northwind Ltd'")).deletedAt, null, 'nothing changes');
  },
  'companies.merge.ac5': async ({ h, expect }) => {
    const n = await northwind(h, expect);
    const other = await company(h, expect, 'Northwind Ltd', {}, { subAccount: 'Birch', who: BIRCH_ADMIN });
    const sam = rest(h, 'Sam');
    expect.refused(await call(sam, CO.MergePreview, { keepId: n.id, mergeId: other.id }), 'not_found', "a merge naming the Birch Company's id");
    expect.refused(await call(sam, CO.MergeApply, { previewId: MISSING }), 'not_found', 'applying a preview that could not be made');
    expect.equal((await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), CO.CompanyGet, { id: other.id }, 'the Birch Company')).deletedAt, null, 'nothing changes in Birch');
    expect.equal((await done(expect, sam, CO.CompanyGet, { id: n.id }, 'Northwind')).version, n.version, 'nor in Acme');
  },
  'companies.merge.ac6': async ({ h, expect }) => {
    const { n, ltd } = await twins(h, expect);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const mcp = assistant.driver('mcp');
    const preview = await done(expect, mcp, CO.MergePreview, { keepId: n.id, mergeId: ltd.id }, 'the assistant previews');
    await done(expect, mcp, CO.MergeApply, { previewId: preview.id }, 'and applies');
    expect.refused(await call(rest(h, 'Sam'), CO.CompanyGet, { id: ltd.id }), 'not_found', 'the merge is done');
    await loggedByAssistant(h, expect, ltd.id, assistant.grant.id, 'Sam', 'the merge');
  },
} satisfies Bindings;
