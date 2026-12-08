// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CO, X, companyLabel, key as fieldKey, northwind, properties, property } from '../_support/crm.ts';
import { smsTo } from '../_support/messaging.ts';
import { ADMIN, HIDES_BUDGET, R, ada, bob, done, field, getContact, key, lastEntry, live, manual, rest, run, setField, skipped, sms, withRole, type Step } from '../_support/workflows.ts';
import { CORE, SENDING, UNDO, byWorkflow, readyToText, undo } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const FIELD_TOOLS = ['custom-fields.list', 'custom-fields.create'];
const LINK_TOOLS = ['records.link-labels.list', 'records.link-labels.create', 'records.links.add'];

export const uses: BindingFile['uses'] = {
  'workflows.action.update.ac1': CORE,
  'workflows.action.update.ac2': [...CORE, ...FIELD_TOOLS],
  'workflows.action.update.ac3': [...CORE, ...FIELD_TOOLS],
  'workflows.action.update.ac4': [...CORE, ...FIELD_TOOLS],
  'workflows.action.update.ac5': [...CORE, ...LINK_TOOLS, 'companies.create', 'companies.get', 'companies.list', 'companies.delete'],
  'workflows.action.update.ac6': [...CORE, ...LINK_TOOLS, 'custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.get'],
  'workflows.action.update.ac7': [...CORE, ...FIELD_TOOLS],
  'workflows.action.update.ac8': [...SENDING],
  'workflows.action.update.ac9': [...CORE, ...UNDO],
};

export default {
  'workflows.action.update.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect, { city: 'Lyon' });
    const w = await live(h, expect, 'Welcome series', manual([setField('city', 'Paris')]));
    await run(h, expect, w.id, a.id);
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).city, 'Paris', "Ada's City is Paris");
    const entry = await byWorkflow(h, expect, a.id, w.id, 'Sam', 'the update step');
    const lines = JSON.stringify(entry.lines);
    expect.ok(lines.includes('Lyon') && lines.includes('Paris'), `the entry has the old and new values: ${lines}`);
  },

  'workflows.action.update.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 100 } });
    const step = setField('budget', 1000);
    await withRole(h, 'Sam', HIDES_BUDGET, async () => {
      const w = await live(h, expect, 'Copy budget', manual([step]));
      const e = await run(h, expect, w.id, a.id);
      const entry = skipped(expect, e, step.id, [], 'a step setting a field hidden from the publisher');
      expect.ok((entry.reason ?? '').trim() !== '', `the skip gives the permission reason, got ${JSON.stringify(entry)}`);
    });
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).fields['budget'], 100, 'Budget is unchanged');
  },

  'workflows.action.update.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Annual budget');
    const a = await ada(h, expect, { city: 'Paris' });
    const before = (await getContact(expect, rest(h, ADMIN), a.id)).fields['annual-budget'] ?? null;
    const step: Step = { id: key('copy'), kind: 'update', changes: [{ field: 'annual-budget', op: 'copy', from: 'city' }] };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const e = await run(h, expect, w.id, a.id);
    skipped(expect, e, step.id, ['Paris', 'number'], 'copying City into the money field Annual budget');
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).fields['annual-budget'] ?? null, before, 'Annual budget is unchanged');
  },

  'workflows.action.update.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await field(h, expect, 'Annual budget');
    const b = await bob(h, expect, { fields: { 'annual-budget': 12_000, budget: 500 } });
    const step: Step = { id: key('copy'), kind: 'update', changes: [{ field: 'budget', op: 'copy', from: 'annual-budget' }] };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    await run(h, expect, w.id, b.id);
    const after = await getContact(expect, rest(h, ADMIN), b.id);
    expect.equal(after.fields['budget'], after.fields['annual-budget'], "Bob's Budget equals his Annual budget");
    expect.equal(after.fields['budget'], 12_000, 'which is 12,000');
  },

  'workflows.action.update.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const nw = await northwind(h, expect, { city: 'Paris' });
    const employee = await companyLabel(h, expect, 'employee');
    await done(expect, rest(h, ADMIN), R.LinkAdd, { fromId: a.id, toId: nw.id, labelId: employee.id }, 'linking Ada to Northwind');
    const step: Step = { id: key('co'), kind: 'update', target: { linked: { kind: 'company' } }, changes: [{ field: 'city', op: 'set', value: 'Lyon' }] };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    await run(h, expect, w.id, a.id);
    const after = await done(expect, rest(h, ADMIN), CO.CompanyGet, { id: nw.id }, 'reading Northwind');
    expect.equal(after.city, 'Lyon', "Northwind's City is Lyon");
  },

  'workflows.action.update.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const o = await properties(h, expect);
    const cityKey = fieldKey(o, 'City');
    const home = await property(h, expect, o, '1 Rue de la Paix', { [cityKey]: 'Paris' });
    const label = await companyLabel(h, expect, `lives at ${key('l')}`, `custom:${o.id}`);
    await done(expect, rest(h, ADMIN), R.LinkAdd, { fromId: a.id, toId: home.id, labelId: label.id }, 'linking Ada to her property');
    const step: Step = { id: key('obj'), kind: 'update', target: { linked: { kind: `custom:${o.id}` } }, changes: [{ field: cityKey, op: 'set', value: 'Lyon' }] };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    await run(h, expect, w.id, a.id);
    const after = await done(expect, rest(h, ADMIN), X.RecordGet, { id: home.id }, 'reading the property');
    expect.equal(after.fields[cityKey], 'Lyon', "the linked Record's field changes");
  },

  'workflows.action.update.ac7': async ({ h, expect }) => {
    await field(h, expect, 'Extras');
    const a = await ada(h, expect, { fields: { extras: 250 } });
    const step: Step = { id: key('clear'), kind: 'update', changes: [{ field: 'extras', op: 'clear' }] };
    const w = await live(h, expect, 'Welcome series', manual([step]));
    await run(h, expect, w.id, a.id);
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).fields['extras'] ?? null, null, "Ada's Extras is empty");
  },

  'workflows.action.update.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await readyToText(h, expect, a);
    const text = sms('Hi {{record.firstName}}', main.id);
    const w = await live(h, expect, 'Welcome series', manual([setField('dnd.sms', true), text]));
    const mark = h.fakes.sms.sent.length;
    const e = await run(h, expect, w.id, a.id);
    skipped(expect, e, text.id, ['dnd'], 'an SMS after the step turned DND on for SMS');
    expect.equal(smsTo(h, mark, ident(h, '+12025550143')).length, 0, 'nothing is sent');
  },

  'workflows.action.update.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect, { city: 'Lyon' });
    const w = await live(h, expect, 'Welcome series', manual([setField('city', 'Paris')]));
    await run(h, expect, w.id, a.id);
    const entry = await byWorkflow(h, expect, a.id, w.id, null, 'the update step');
    expect.done(await undo(h, entry.id), 'the Admin undoes the entry');
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).city, 'Lyon', "Ada's City is Lyon again");
    expect.equal((await lastEntry(h, a.id)).undoOf, entry.id, 'the undo is logged as its own entry');
  },
} satisfies Bindings;
