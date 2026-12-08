// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, CO, HIDES_BUDGET, O, OWNER, R, T, X, ada, approvalOf, call, checkLink, done, downloads, entries, field, fieldOn, forbidden, getContact, HTML,
  lastEntry, loggedBy, many, mentions, northwind, opportunity, pipeline, project, properties, property, refused, rest, task, undoLast, unknownField, userId, withRole,
} from '../_support/crm.ts';
import { P as PAY, product } from '../_support/payments.ts';
import type { Filter } from '../contracts/shared.ts';
import { AGENT_TURN_TOOLS, agentTries } from './principals.ts';
import { ident } from '../_support/steps.ts';

async function fields(h: Harness, expect: Expect) {
  return done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'contact' }, 'listing custom fields');
}

async function folder(h: Harness, expect: Expect, name: string) {
  return done(expect, rest(h, ADMIN), R.FolderCreate, { kind: 'contact', name }, `adding the folder ${name}`);
}

async function defaultFolder(h: Harness, expect: Expect) {
  const found = (await fields(h, expect)).folders.find((f) => f.isDefault);
  if (!found) throw new Error('Contacts have no default field folder');
  return found;
}

async function byKey(h: Harness, expect: Expect, key: string) {
  return (await fields(h, expect)).fields.find((f) => f.key === key);
}

async function matching(h: Harness, expect: Expect, filter: Filter, who = OWNER): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, who), C.ContactList, { filter, limit: 500, ...(cursor ? { cursor } : {}) }, 'listing Contacts');
    ids.push(...page.contacts.map((c) => c.id));
    if (!page.cursor) return ids;
    cursor = page.cursor;
  }
}

const FIELDS = ['custom-fields.list', 'custom-fields.create'];

export const uses: BindingFile['uses'] = {
  'records.custom-field.values.ac6': [...AGENT_TURN_TOOLS, 'contacts.update', 'custom-fields.list', 'custom-fields.create'],
  'records.custom-field.define.ac1': ['custom-fields.list', 'custom-field-folders.create', 'contacts.get', 'contacts.list', 'contacts.create'],
  'records.custom-field.define.ac2': [...FIELDS, 'records.smart-lists.save', 'contacts.list', 'contacts.create'],
  'records.custom-field.define.ac3': ['custom-fields.list'],
  'records.custom-field.define.ac4': ['custom-fields.list'],
  'records.custom-field.define.ac5': [...FIELDS, 'contacts.create'],
  'records.custom-field.define.ac6': [...FIELDS, 'contacts.create'],
  'records.custom-field.folders.ac1': [...FIELDS],
  'records.custom-field.folders.ac3': ['custom-fields.list'],
  'records.custom-field.folders.ac4': [...FIELDS, 'contacts.list', 'contacts.create'],
  'records.custom-field.folders.ac5': [...FIELDS, 'activity-log.undo'],
  'records.custom-field.values.ac1': [...FIELDS, 'contacts.get', 'contacts.list', 'contacts.create', 'contacts.update'],
  'records.custom-field.values.ac2': [...FIELDS, 'contacts.get', 'contacts.create', 'contacts.update'],
  'records.custom-field.values.ac3': [...FIELDS, 'contacts.get', 'contacts.create', 'contacts.update'],
  'records.custom-field.values.ac4': [...FIELDS, 'contacts.get', 'contacts.create', 'contacts.update'],
  'records.custom-field.values.ac5': [...FIELDS, 'records.files.link', 'contacts.create'],
  'records.custom-field.calculated.ac1': [...FIELDS, 'contacts.get', 'contacts.update', 'contacts.create'],
  'records.custom-field.calculated.ac2': FIELDS,
  'records.custom-field.calculated.ac3': [...FIELDS, 'contacts.update', 'contacts.get', 'contacts.create'],
  'records.custom-field.calculated.ac4': [...FIELDS, 'contacts.get', 'contacts.list', 'contacts.create'],
  'records.custom-field.calculated.ac5': [...FIELDS, 'contacts.get', 'contacts.create'],
  'records.custom-field.calculated.ac6': [...FIELDS, 'contacts.list', 'contacts.create'],
  'records.custom-field.delete.ac1': [...FIELDS, 'records.smart-lists.save'],
  'records.custom-field.delete.ac2': FIELDS,
  'records.custom-field.delete.ac3': FIELDS,
  'records.custom-field.delete.ac4': FIELDS,
  'records.custom-field.delete.ac5': [...FIELDS, 'activity-log.undo', 'contacts.list', 'contacts.create'],
  'records.custom-field.delete.ac6': [...FIELDS, 'approvals.get', 'contacts.create'],
  'records.custom-field.conditional.ac1': FIELDS,
  'records.custom-field.conditional.ac2': [...FIELDS, 'contacts.create'],
  'records.custom-field.conditional.ac3': [...FIELDS, 'contacts.update', 'contacts.get', 'contacts.create'],
  'records.custom-field.conditional.ac4': FIELDS,
  'records.custom-field.conditional.ac5': FIELDS,
  'records.custom-field.conditional.ac6': [...FIELDS, 'contacts.get', 'contacts.create'],
  'records.custom-field.conditional.ac7': [...FIELDS, 'activity-log.undo'],
  'records.custom-field.define.ac7': [...FIELDS, 'companies.create', 'companies.get', 'contacts.get', 'contacts.create'],
  'records.custom-field.define.ac8': [...FIELDS, 'custom-objects.create', 'custom-objects.records.create', 'custom-objects.records.get', 'companies.create', 'companies.get', 'contacts.get', 'contacts.create'],
  'records.custom-field.define.ac9': [...FIELDS, 'pipelines.create', 'opportunities.create', 'opportunities.get', 'contacts.get', 'contacts.create'],
  'records.custom-field.define.ac10': [...FIELDS, 'tasks.create', 'tasks.get', 'projects.create', 'projects.get', 'contacts.get', 'contacts.create'],
  'records.custom-field.define.ac11': [...FIELDS, 'payments.products.create', 'payments.products.get', 'tasks.create', 'tasks.get', 'contacts.get', 'contacts.create'],
  'records.custom-field.values.ac7': [...FIELDS, 'tasks.create', 'tasks.get', 'tasks.update'],
};


export default {
  'records.custom-field.define.ac1': async ({ h, expect }) => {
    const billing = await folder(h, expect, 'Billing');
    const budget = await done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name: 'Budget', type: 'money', folderId: billing.id }, 'adding Budget');
    expect.equal([budget.key, budget.folderId], ['budget', billing.id], 'Budget is keyed budget, in Billing');
    const a = await ada(h, expect);
    expect.ok('budget' in (await getContact(expect, rest(h, 'Sam'), a.id)).fields, "Budget shows on a Contact's page");
    await done(expect, rest(h, 'Sam'), C.ContactList, { filter: { field: 'budget', op: 'empty' } }, 'Budget can be used in filters');
  },
  'records.custom-field.define.ac2': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    await ada(h, expect, { fields: { budget: 20_000 } });
    const sam = rest(h, 'Sam');
    const list = await done(expect, sam, R.SmartListSave, { name: 'Big budgets', filter: { field: 'budget', op: 'more_than', value: 10_000 } }, "saving 'Big budgets'");
    const before = (await done(expect, sam, C.ContactList, { smartListId: list.id }, 'opening it')).contacts.map((c) => c.id).sort();
    const renamed = await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: budget.id, name: 'Annual budget' }, 'renaming Budget');
    try {
      expect.equal(renamed.key, 'budget', "the field's merge key is unchanged");
      const after = (await done(expect, sam, C.ContactList, { smartListId: list.id }, 'opening it again')).contacts.map((c) => c.id).sort();
      expect.equal(after, before, "'Big budgets' still returns the same Contacts");
    } finally {
      await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: budget.id, name: 'Budget' }, 'naming it Budget again for later steps');
    }
  },
  'records.custom-field.define.ac7': async ({ h, expect }) => {
    const industry = await fieldOn(h, expect, 'company', 'Industry', { type: 'text' });
    const n = await northwind(h, expect);
    expect.ok(industry.key in (await done(expect, rest(h, 'Sam'), CO.CompanyGet, { id: n.id }, "opening Northwind's page")).fields, "Northwind's page shows 'Industry'");
    const a = await ada(h, expect);
    expect.ok(!(industry.key in (await getContact(expect, rest(h, 'Sam'), a.id)).fields), "no Contact's page does");
  },
  'records.custom-field.define.ac8': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const bedrooms = await fieldOn(h, expect, o.kind, 'Bedrooms', { type: 'number' });
    const rue = await property(h, expect, o, '12 Rue Royale');
    expect.ok(bedrooms.key in (await done(expect, rest(h, 'Sam'), X.RecordGet, { id: rue.id }, "opening '12 Rue Royale'")).fields, "'12 Rue Royale' shows 'Bedrooms'");
    const [a, n] = [await ada(h, expect), await northwind(h, expect)];
    expect.ok(!(bedrooms.key in (await getContact(expect, rest(h, 'Sam'), a.id)).fields), 'no Contact does');
    expect.ok(!(bedrooms.key in (await done(expect, rest(h, 'Sam'), CO.CompanyGet, { id: n.id }, 'opening a Company')).fields), 'nor any Company');
  },
  'records.custom-field.define.ac9': async ({ h, expect }) => {
    const length = await fieldOn(h, expect, 'opportunity', 'Contract length', { type: 'number' });
    const a = await ada(h, expect);
    const deal = await opportunity(h, expect, await pipeline(h, expect), 'New', { name: 'Ada website', contactId: a.id });
    expect.ok(length.key in (await done(expect, rest(h, 'Sam'), O.OpportunityGet, { id: deal.id }, "opening 'Ada website'")).fields, "'Ada website' shows 'Contract length'");
    expect.ok(!(length.key in (await getContact(expect, rest(h, 'Sam'), a.id)).fields), "and Ada's page does not");
  },
  'records.custom-field.define.ac10': async ({ h, expect }) => {
    const hours = await fieldOn(h, expect, 'task', 'Hours', { type: 'number' });
    const callBack = await task(h, expect, 'Call back');
    expect.ok(hours.key in (await done(expect, rest(h, 'Sam'), T.TaskGet, { id: callBack.id }, "opening 'Call back'")).fields, "the Task 'Call back' shows 'Hours'");
    const [a, site] = [await ada(h, expect), await project(h, expect, 'Website rebuild')];
    expect.ok(!(hours.key in (await getContact(expect, rest(h, 'Sam'), a.id)).fields), 'no Contact does');
    expect.ok(!(hours.key in (await done(expect, rest(h, 'Sam'), T.ProjectGet, { id: site.id }, 'opening a Project')).fields), 'nor any Project');
  },
  'records.custom-field.define.ac11': async ({ h, expect }) => {
    const kit = await product(h, expect, { name: 'Starter kit' });
    const material = await done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'product', name: 'Material', type: 'text' }, "adding the text field 'Material' to products");
    expect.ok(material.key in (await done(expect, rest(h, 'Sam'), PAY.ProductGet, { id: kit.id }, "opening 'Starter kit'")).fields, "'Starter kit' shows 'Material'");
    const [a, callBack] = [await ada(h, expect), await task(h, expect, 'Call back')];
    expect.ok(!(material.key in (await getContact(expect, rest(h, 'Sam'), a.id)).fields), 'no Contact does');
    expect.ok(!(material.key in (await done(expect, rest(h, 'Sam'), T.TaskGet, { id: callBack.id }, "opening 'Call back'")).fields), 'nor any Task');
  },
  'records.custom-field.define.ac3': async ({ h, expect }) => {
    const count = (await fields(h, expect)).fields.length;
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.CustomFieldCreate, { kind: 'contact', name: 'Shoe size', type: 'number' }), `over ${d.surface}`);
    expect.equal((await fields(h, expect)).fields.length, count, 'nothing is written');
  },
  'records.custom-field.define.ac4': async ({ h, expect }) => {
    const count = (await fields(h, expect)).fields.length;
    refused(expect, await call(rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name: 'Plan', type: 'single-choice' }), 'invalid_input', 'a choice field with no options', 'options');
    expect.equal((await fields(h, expect)).fields.length, count, 'nothing is written');
  },
  'records.custom-field.define.ac5': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    await many(h, expect, 40, (i) => ({ fields: { budget: 100 + i } }));
    refused(expect, await call(rest(h, ADMIN), R.CustomFieldUpdate, { id: budget.id, type: 'text' }), 'invalid_input', 'changing the type', 'type');
    expect.equal((await byKey(h, expect, 'budget'))?.type, 'money', 'the type stays money');
  },
  'records.custom-field.define.ac6': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: budget.id, required: true }, 'marking Budget required');
    try {
      const drivers = [rest(h, 'Sam'), h.as('Sam', { subAccount: 'Acme' }).driver('cli'), h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')];
      for (const d of drivers) {
        refused(expect, await call(d, C.ContactCreate, { firstName: 'Cy', email: ident(h, 'cy@example.com') }), 'invalid_input', `adding a Contact without Budget over ${d.surface}`, 'fields.budget');
      }
    } finally {
      await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: budget.id, required: false }, 'Budget optional again for later steps');
    }
  },
  'records.custom-field.folders.ac1': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const home = await defaultFolder(h, expect);
    expect.equal(budget.folderId, home.id, 'Budget starts in the default folder');
    const admin = rest(h, ADMIN);
    const billing = await done(expect, admin, R.FolderCreate, { kind: 'contact', name: 'Billing' }, 'creating Billing');
    await done(expect, admin, R.CustomFieldUpdate, { id: budget.id, folderId: billing.id }, 'moving Budget into it');
    expect.equal((await byKey(h, expect, 'budget'))?.folderId, billing.id, 'Budget shows under Billing');
  },
  'records.custom-field.folders.ac2': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.FolderCreate, { kind: 'contact', name: 'Social' }), `over ${d.surface}`);
  },
  'records.custom-field.folders.ac3': async ({ h, expect }) => {
    const home = await defaultFolder(h, expect);
    const message = refused(expect, await call(rest(h, ADMIN), R.FolderDelete, { id: home.id }), 'invalid_input', 'deleting the default folder', 'id');
    mentions(expect, message, ['default'], 'it says the default folder cannot be deleted');
  },
  'records.custom-field.folders.ac4': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const billing = await folder(h, expect, 'Billing');
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.CustomFieldUpdate, { id: budget.id, folderId: billing.id }, 'Budget in Billing');
    const ids = await many(h, expect, 40, (i) => ({ fields: { budget: 1000 + i } }));
    const deleted = await done(expect, admin, R.FolderDelete, { id: billing.id }, 'deleting Billing');
    expect.ok(deleted.movedFieldIds.includes(budget.id), 'Budget moves out');
    expect.equal((await byKey(h, expect, 'budget'))?.folderId, (await defaultFolder(h, expect)).id, 'Budget is in the default folder');
    const valued = await matching(h, expect, { field: 'budget', op: 'not_empty' });
    expect.ok(ids.every((id) => valued.includes(id)), 'all 40 values are kept');
  },
  'records.custom-field.folders.ac5': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const billing = await folder(h, expect, 'Billing');
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.CustomFieldUpdate, { id: budget.id, folderId: billing.id }, 'Budget in Billing');
    await done(expect, admin, R.FolderDelete, { id: billing.id }, 'deleting Billing');
    await undoLast(h, expect, admin, billing.id, 'undoing the delete');
    const list = await fields(h, expect);
    expect.ok(list.folders.some((f) => f.id === billing.id), 'Billing is back');
    expect.equal(list.fields.find((f) => f.id === budget.id)?.folderId, billing.id, 'holding Budget again');
  },
  'records.custom-field.values.ac1': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await field(h, expect, 'Preferred day');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      await done(expect, d, C.ContactUpdate, { id: a.id, fields: { budget: 12_000, 'preferred-day': 'Tuesday' } }, `setting both over ${d.surface}`);
      const stored = (await getContact(expect, d, a.id)).fields;
      expect.equal([stored['budget'], stored['preferred-day']], [12_000, 'Tuesday'], 'both are stored');
      expect.ok((await matching(h, expect, { field: 'budget', op: 'more_than', value: 10_000 }, 'Sam')).includes(a.id), 'a filter Budget more than 10,000 includes Ada');
    }
  },
  'records.custom-field.values.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { budget: 'abc' } }), 'invalid_input', "setting Budget to 'abc'", 'fields.budget');
    mentions(expect, message, ['Budget', 'money'], 'the error names Budget and its type');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).fields['budget'] ?? null, null, 'nothing is written');
  },
  'records.custom-field.values.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Preferred day');
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { 'preferred-day': 'Funday' } }), 'invalid_input', "setting 'Funday'", 'fields.preferred-day');
    mentions(expect, message, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], 'the error lists the allowed options');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).fields['preferred-day'] ?? null, null, 'nothing is written');
  },
  'records.custom-field.values.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), C.ContactUpdate, { id: a.id, fields: { budget: 5 } }), 'fields.budget', "setting Ada's Budget through REST");
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).fields['budget'] ?? null, null, 'Budget is unchanged');
  },
  'records.custom-field.values.ac5': async ({ h, expect }) => {
    const contract = await field(h, expect, 'Contract');
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const file = await done(expect, sam, R.FileUpload, { recordId: a.id, fieldId: contract.id, name: 'contract.html', contentType: 'text/html', contentBase64: HTML }, 'uploading an HTML file into Contract');
    expect.equal(file.fieldId, contract.id, 'the file sits in the Contract field, with the Record');
    const link = await done(expect, sam, R.FileLink, { fileId: file.id }, 'opening it');
    downloads(expect, await checkLink(h, expect, link, 'the Contract file'), 'the HTML file');
  },
  'records.custom-field.calculated.ac1': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const a = await ada(h, expect, { fields: { budget: 1000, extras: 500 } });
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).fields['total'], 1500, 'Total is Budget plus Extras');
    const saved = await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { budget: 2000 } }, "changing Ada's Budget");
    expect.equal(saved.fields['total'], 2500, 'Total shows the new sum as soon as the change is saved');
  },
  'records.custom-field.calculated.ac2': async ({ h, expect }) => {
    const total = await field(h, expect, 'Total');
    const extras = await field(h, expect, 'Extras');
    const budget = await field(h, expect, 'Budget');
    const message = refused(
      expect,
      await call(rest(h, ADMIN), R.CustomFieldUpdate, { id: extras.id, type: 'calculated', formula: { op: 'sum', fieldIds: [total.id, budget.id] } }),
      'invalid_input',
      'redefining Extras on Total',
    );
    mentions(expect, message, ['Total', 'Extras'], 'the error names the loop');
    expect.equal((await byKey(h, expect, 'extras'))?.type, 'money', 'Extras is unchanged');
  },
  'records.custom-field.calculated.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { total: 5 } }), 'invalid_input', "setting Ada's Total through REST", 'fields.total');
    mentions(expect, message, ['read-only'], 'it says Total is read-only');
  },
  'records.custom-field.calculated.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const a = await ada(h, expect, { fields: { budget: 1000, extras: 1 } });
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const kim = rest(h, 'Kim');
      expect.ok(!('total' in (await getContact(expect, kim, a.id)).fields), 'Total is hidden on her page');
      unknownField(expect, await call(kim, C.ContactList, { columns: ['total'] }), 'columns', 'Total is not a column she may list');
      const rows = await done(expect, kim, C.ContactList, { limit: 50 }, 'listing Contacts');
      expect.ok(rows.contacts.every((c) => !('total' in c.fields) && !('budget' in c.fields)), 'Total is hidden in the list');
    });
  },
  'records.custom-field.calculated.ac5': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const a = await ada(h, expect, { fields: { budget: 100 } });
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).fields['total'] ?? null, null, 'Total is empty, not a number');
  },
  'records.custom-field.calculated.ac6': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const pairs = [[20_000, 5_000], [10_000, 5_000], [25_000, 5_000], [20_000, 1], [3_000, 0], [50_000, 0]] as const;
    const made: { id: string; total: number }[] = [];
    for (const [budget, extras] of pairs) made.push({ id: (await ada(h, expect, { fields: { budget, extras } })).id, total: budget + extras });
    const sorted = await done(expect, rest(h, 'Sam'), C.ContactList, { filter: { field: 'total', op: 'more_than', value: 20_000 }, sort: [{ field: 'total', direction: 'asc' }], columns: ['total'], limit: 500 }, 'filtering and sorting by Total');
    const expected = made.filter((m) => m.total > 20_000).sort((x, y) => x.total - y.total).map((m) => m.id);
    expect.equal(sorted.contacts.map((c) => c.id), expected, 'exactly the matching Contacts show, in order of Total');
  },
  'records.custom-field.delete.ac1': async ({ h, expect }) => {
    const old = await field(h, expect, 'Old source');
    const list = await done(expect, rest(h, 'Sam'), R.SmartListSave, { name: 'Old leads', filter: { field: 'old-source', op: 'not_empty' } }, 'a smart list on Old source');
    const usage = await done(expect, rest(h, ADMIN), R.CustomFieldUsage, { ids: [old.id] }, 'asking to delete it');
    expect.equal(usage.fields[0]?.values, 0, 'the preview shows 0 values');
    expect.ok(usage.fields[0]?.usedBy.some((u) => u.id === list.id), 'and the smart list');
    await done(expect, rest(h, ADMIN), R.CustomFieldDelete, { ids: [old.id] }, 'confirming');
    expect.equal(await byKey(h, expect, 'old-source'), undefined, 'the field is gone');
  },
  'records.custom-field.delete.ac2': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) ids.push((await done(expect, admin, R.CustomFieldCreate, { kind: 'contact', name: `Spare ${i}`, type: 'text' }, `adding Spare ${i}`)).id);
    expect.equal((await done(expect, admin, R.CustomFieldDelete, { ids }, 'deleting all 12')).deleted.sort(), [...ids].sort(), 'all 12 are gone');
    const remaining = (await fields(h, expect)).fields.map((f) => f.id);
    expect.ok(ids.every((id) => !remaining.includes(id)), 'none is listed');
    const last = (await entries(h, ids)).at(-1);
    expect.ok(last && ids.every((id) => last.lines.some((l) => l.recordId === id)), 'in one Activity log entry');
  },
  'records.custom-field.delete.ac3': async ({ h, expect }) => {
    const old = await field(h, expect, 'Old source');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.CustomFieldDelete, { ids: [old.id] }), `over ${d.surface}`);
  },
  'records.custom-field.delete.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Total');
    const budget = await field(h, expect, 'Budget');
    const message = refused(expect, await call(rest(h, ADMIN), R.CustomFieldDelete, { ids: [budget.id] }), 'invalid_input', 'deleting Budget', 'ids');
    mentions(expect, message, ['Total'], 'the error names Total');
  },
  'records.custom-field.delete.ac5': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const total = await byKey(h, expect, 'total');
    if (total) await done(expect, admin, R.CustomFieldDelete, { ids: [total.id] }, 'no calculated field uses Budget');
    const budget = await field(h, expect, 'Budget');
    const ids = await many(h, expect, 40, (i) => ({ fields: { budget: 500 + i } }));
    await done(expect, admin, R.CustomFieldDelete, { ids: [budget.id] }, 'deleting Budget');
    await undoLast(h, expect, admin, budget.id, 'undoing');
    expect.equal((await byKey(h, expect, 'budget'))?.id, budget.id, 'Budget is back');
    const valued = await matching(h, expect, { field: 'budget', op: 'not_empty' });
    expect.ok(ids.every((id) => valued.includes(id)), 'with all 40 values');
  },
  'records.custom-field.delete.ac6': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    await many(h, expect, 500, (i) => ({ fields: { budget: 10 + i } }));
    const assistant = h.assistant(ADMIN, { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.CustomFieldDelete, { ids: [budget.id] }), 'the assistant deletes Budget');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the delete waits for a person');
    expect.equal((await byKey(h, expect, 'budget'))?.id, budget.id, 'Budget stays meanwhile');
  },
  'records.custom-field.conditional.ac1': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: name.id, condition: { fieldId: pets.id, op: 'is', value: true } }, "making 'Pet name' depend on 'Has pets'");
    expect.equal((await byKey(h, expect, 'pet-name'))?.condition, { fieldId: pets.id, op: 'is', value: true }, "'Pet name' shows only when 'Has pets' is ticked");
    await loggedBy(h, expect, name.id, ADMIN, 'the change');
  },
  'records.custom-field.conditional.ac2': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.CustomFieldUpdate, { id: name.id, required: true, condition: { fieldId: pets.id, op: 'is', value: true } }, "'Pet name' required and conditional");
    try {
      await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Cy', email: ident(h, 'cy@example.com') }, 'adding a Contact without pets');
    } finally {
      await done(expect, admin, R.CustomFieldUpdate, { id: name.id, required: false }, "'Pet name' optional again");
    }
  },
  'records.custom-field.conditional.ac3': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    const admin = rest(h, ADMIN);
    const current = await byKey(h, expect, 'pet-name');
    if (current?.condition?.fieldId !== pets.id) await done(expect, admin, R.CustomFieldUpdate, { id: name.id, condition: { fieldId: pets.id, op: 'is', value: true } }, 'the condition');
    const a = await ada(h, expect, { fields: { 'has-pets': true, 'pet-name': 'Rex' } });
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, fields: { 'has-pets': false } }, "unticking 'Has pets'");
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).fields['pet-name'], 'Rex', "'Pet name' keeps 'Rex', which the tools still return");
  },
  'records.custom-field.conditional.ac4': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    const before = (await byKey(h, expect, 'pet-name'))?.condition ?? null;
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      forbidden(expect, await call(d, R.CustomFieldUpdate, { id: name.id, condition: { fieldId: pets.id, op: 'is', value: false } }), `over ${d.surface}`);
    }
    expect.equal((await byKey(h, expect, 'pet-name'))?.condition ?? null, before, 'nothing changes');
  },
  'records.custom-field.conditional.ac5': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    const admin = rest(h, ADMIN);
    if ((await byKey(h, expect, 'pet-name'))?.condition?.fieldId !== pets.id) {
      await done(expect, admin, R.CustomFieldUpdate, { id: name.id, condition: { fieldId: pets.id, op: 'is', value: true } }, 'the condition');
    }
    const message = refused(expect, await call(admin, R.CustomFieldUpdate, { id: pets.id, condition: { fieldId: name.id, op: 'not_empty' } }), 'invalid_input', 'the circle', 'condition');
    mentions(expect, message, ['Has pets', 'Pet name'], 'the error names the circle between the two fields');
    expect.equal((await byKey(h, expect, 'has-pets'))?.condition ?? null, null, 'nothing changes');
  },
  'records.custom-field.conditional.ac6': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const code = await field(h, expect, 'Discount code');
    await done(expect, rest(h, ADMIN), R.CustomFieldUpdate, { id: code.id, condition: { fieldId: budget.id, op: 'more_than', value: 1000 } }, "'Discount code' shows only when Budget is over 1,000");
    const a = await ada(h, expect, { ownerId: userId(h, 'Kim'), fields: { budget: 5000, 'discount-code': 'SPRING' } });
    await withRole(h, 'Kim', 'assigned', async () => {
      const seen = (await getContact(expect, rest(h, 'Kim'), a.id)).fields;
      expect.ok(!('discount-code' in seen) && !('budget' in seen), "'Discount code' is hidden from Kim, and so is Budget");
    });
  },
  'records.custom-field.conditional.ac7': async ({ h, expect }) => {
    const pets = await field(h, expect, 'Has pets');
    const name = await field(h, expect, 'Pet name');
    const admin = rest(h, ADMIN);
    const condition = { fieldId: pets.id, op: 'is', value: true } as const;
    if ((await byKey(h, expect, 'pet-name'))?.condition?.fieldId !== pets.id) await done(expect, admin, R.CustomFieldUpdate, { id: name.id, condition }, 'the condition');
    await done(expect, admin, R.CustomFieldUpdate, { id: name.id, condition: null }, 'removing the condition');
    await undoLast(h, expect, admin, name.id, 'undoing');
    expect.equal((await byKey(h, expect, 'pet-name'))?.condition, condition, "'Pet name' again shows only when 'Has pets' is ticked");
    expect.ok((await lastEntry(h, name.id)).undoOf !== null, 'the undo is logged');
  },
  'records.custom-field.values.ac7': async ({ h, expect }) => {
    const hours = await fieldOn(h, expect, 'task', 'Hours', { type: 'number' });
    const callBack = await task(h, expect, 'Call back');
    expect.equal(callBack.fields[hours.key] ?? null, null, "'Call back' has no Hours set");
    await done(expect, rest(h, 'Sam'), T.TaskUpdate, { id: callBack.id, fields: { [hours.key]: 3 } }, "setting 'Hours' to 3 on 'Call back'");
    expect.equal((await done(expect, rest(h, 'Sam'), T.TaskGet, { id: callBack.id }, "opening 'Call back'")).fields[hours.key], 3, "'Call back' shows 3 hours");
    const line = (await lastEntry(h, callBack.id)).lines.find((l) => l.recordId === callBack.id);
    const valueIn = (state: unknown) => (state as { fields?: Record<string, unknown> } | null)?.fields?.[hours.id] ?? null;
    expect.equal([valueIn(line?.before), valueIn(line?.after)], [null, 3], `the change is in its history: ${JSON.stringify(line)}`);
  },
  'records.custom-field.values.ac6': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const day = await field(h, expect, 'Preferred day');
    const a = await ada(h, expect);
    const { outcome } = await agentTries(h, expect, { tools: ['conversations.send', 'contacts.update'], settableFields: [day.key] }, a, 'My budget is 5000 a year.', 'contacts.update', { id: a.id, fields: { [budget.key]: 5000 } }, "it tries to set Ada's Budget");
    expect.equal(outcome, 'refused', 'setting Budget, which its author did not pick, is refused');
    const value = (await getContact(expect, rest(h, ADMIN), a.id)).fields[budget.key];
    expect.ok(value === undefined || value === null, `Budget stays empty, got ${JSON.stringify(value)}`);
  },
} satisfies Bindings;
