// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, MISSING, OWNER, R, X, call, done, forbidden, key, lastEntry, mentions, only, properties, property, refused, rest, userId, withRole } from '../_support/crm.ts';
import { hidesBudget } from './helpers.ts';
import { scopedKey } from '../_support/platform.ts';

async function price(h: Harness, expect: Expect, id: string, field: string): Promise<unknown> {
  return (await done(expect, rest(h, OWNER), X.RecordGet, { id }, 'reading the property')).fields[field];
}

async function change(h: Harness, expect: Expect, who: string, id: string, fields: Record<string, unknown>): Promise<void> {
  await done(expect, rest(h, who), X.RecordUpdate, { id, fields }, `${who} changes the property`);
}

const MAKE = ['custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.update', 'custom-objects.records.get'];

export const uses: BindingFile['uses'] = {
  'custom-objects.record.history.ac1': [...MAKE, 'keys.create'],
  'custom-objects.record.history.ac2': MAKE,
  'custom-objects.record.history.ac3': MAKE,
  'custom-objects.record.history.ac4': MAKE,
  'custom-objects.record.history.ac5': MAKE,
};

export default {
  'custom-objects.record.history.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const field = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [field]: 400_000 });
    await change(h, expect, 'Sam', r.id, { [field]: 390_000 });
    const app = await scopedKey(h, expect, { 'custom-objects': ['view', 'edit'], [o.rightsModule]: ['view', 'edit'] });
    await done(expect, app.driver, X.RecordUpdate, { id: r.id, fields: { [field]: 380_000 } }, 'an App changes the property');
    await done(expect, h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp'), X.RecordUpdate, { id: r.id, fields: { [field]: 370_000 } }, "Sam's Connected assistant changes it");
    const log = await done(expect, rest(h, ADMIN), R.ActivityList, { recordId: r.id }, 'the Admin opens its Activity log');
    const edits = log.entries.filter((e) => e.action.includes('update') || e.lines.some((l) => JSON.stringify(l.after ?? null).includes('370000') || JSON.stringify(l.after ?? null).includes('390000') || JSON.stringify(l.after ?? null).includes('380000')));
    const user = edits.find((e) => e.principal.kind === 'user');
    const byApp = edits.find((e) => e.principal.kind === 'app');
    const agent = edits.find((e) => e.principal.kind !== 'user' && e.principal.kind !== 'app');
    expect.equal([user?.principal.id, user?.onBehalfOf ?? null], [userId(h, 'Sam'), null], 'one entry names Sam, acting for himself');
    expect.equal(byApp?.principal.id, app.key.id, 'one entry names the App');
    expect.equal(agent?.onBehalfOf, userId(h, 'Sam'), 'one entry names the assistant, acting for Sam');
    const fieldId = o.fields.find((f) => f.key === field)?.id ?? field;
    const prices = (e: typeof user) => {
      const line = e?.lines.find((l) => l.recordId === r.id);
      const at = (v: unknown) => (v as { fields?: Record<string, unknown> } | null)?.fields?.[fieldId];
      return [at(line?.before ?? null), at(line?.after ?? null)];
    };
    expect.equal([prices(user), prices(byApp), prices(agent)], [[400_000, 390_000], [390_000, 380_000], [380_000, 370_000]], 'each with before and after values');
  },
  'custom-objects.record.history.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const field = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [field]: 400_000 });
    await change(h, expect, 'Sam', r.id, { [field]: 380_000 });
    const admin = rest(h, ADMIN);
    const log = await done(expect, admin, R.ActivityList, { recordId: r.id }, 'the Admin opens its Activity log');
    const newest = log.entries[0];
    expect.ok(newest !== undefined && newest.principal.id === userId(h, 'Sam'), "the newest entry is Sam's change");
    if (!newest) return;
    const undone = await done(expect, admin, R.ActivityUndo, { entryId: newest.id }, 'undoing that entry');
    expect.equal(await price(h, expect, r.id, field), 400_000, 'the old price returns');
    const after = await done(expect, admin, R.ActivityList, { recordId: r.id }, 'the log again');
    expect.equal([after.entries[0]?.id, after.entries[0]?.undoOf], [undone.entryId, newest.id], 'a new entry records the undo');
  },
  'custom-objects.record.history.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const field = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [field]: 400_000 });
    await change(h, expect, 'Sam', r.id, { [field]: 390_000 });
    const first = await lastEntry(h, r.id);
    await change(h, expect, 'Kim', r.id, { [field]: 380_000 });
    const message = refused(expect, await call(rest(h, ADMIN), R.ActivityUndo, { entryId: first.id }), 'invalid_input', "undoing Sam's change", 'entryId');
    mentions(expect, message, ['380000'], 'the conflict shows the newer price');
    expect.equal(await price(h, expect, r.id, field), 380_000, 'and it stays');
  },
  'custom-objects.record.history.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const budget = key(o, 'Budget');
    const r = await property(h, expect, o, '12 Rue Royale', { [key(o, 'Price')]: 400_000 });
    await change(h, expect, 'Sam', r.id, { [budget]: 654_321 });
    const budgetChange = await lastEntry(h, r.id);
    await withRole(h, 'Kim', hidesBudget(o), async () => {
      const log = await done(expect, rest(h, 'Kim'), R.ActivityList, { recordId: r.id }, 'Kim opens its Activity log');
      expect.ok(log.entries.length > 0, 'she reads the log');
      expect.ok(!log.entries.some((e) => e.id === budgetChange.id), 'the Budget change is not listed');
      expect.ok(!JSON.stringify(log).includes('654321') && !JSON.stringify(log).includes(`"${budget}"`), 'and Budget appears nowhere in it');
    });
  },
  'custom-objects.record.history.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const field = key(o, 'Price');
    const r = await property(h, expect, o, '12 Rue Royale', { [field]: 400_000 });
    await change(h, expect, 'Sam', r.id, { [field]: 380_000 });
    const entry = await lastEntry(h, r.id);
    await withRole(h, 'Kim', only(o.rightsModule, ['view']), async () => {
      const kim = rest(h, 'Kim');
      forbidden(expect, await call(kim, R.ActivityUndo, { entryId: entry.id }), 'Kim undoes the change');
      const log = await done(expect, kim, R.ActivityList, { recordId: r.id }, 'she can still read the log');
      expect.ok(log.entries.some((e) => e.id === entry.id), 'the change is listed');
    });
    expect.equal(await price(h, expect, r.id, field), 380_000, 'nothing changes');
  },
  'custom-objects.record.history.ac6': async ({ h, expect }) => {
    const outcome = await call(rest(h, ADMIN), R.ActivityList, { recordId: MISSING });
    expect.refused(outcome, 'not_found', 'the Activity log of a Record id that never existed');
    expect.ok(!outcome.ok && outcome.status === 404, 'no server error');
  },
} satisfies Bindings;
