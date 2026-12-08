// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, CO, HIDES_BUDGET, O, R, ada, call, company, deals, done, entries, field, forbidden, fresh, lastEntry, loggedBy, mentions, micros, pipeline, refused, rest, undoLast, unknownField, userId,
  withRole,
} from '../_support/crm.ts';
import { usd } from '../_support/money.ts';
import { P as PAY, product } from '../_support/payments.ts';

const VIP = { field: 'tags', op: 'is', value: 'vip' } as const;
let renamed = 0;

async function vipClients(h: Harness, expect: Expect, shareWith: readonly string[] = []) {
  const sam = rest(h, 'Sam');
  await field(h, expect, 'Budget');
  const old = (await done(expect, sam, R.SmartListList, { kind: 'contact' }, "listing Sam's smart lists")).smartLists.find((l) => l.name === 'VIP clients');
  if (old) await done(expect, sam, R.SmartListSave, { id: old.id, name: `VIP clients ${++renamed}`, filter: old.filter, columns: old.columns }, 'renaming an older list');
  const list = await done(expect, sam, R.SmartListSave, { name: 'VIP clients', kind: 'contact', filter: VIP, columns: ['email', 'budget'] }, "saving 'VIP clients'");
  if (!shareWith.length) return list;
  return done(expect, sam, R.SmartListShare, { id: list.id, userIds: shareWith.map((who) => userId(h, who)) }, 'sharing it');
}

async function listsOf(h: Harness, expect: Expect, who: string) {
  return (await done(expect, rest(h, who), R.SmartListList, { kind: 'contact' }, `listing ${who}'s smart lists`)).smartLists;
}

export const uses: BindingFile['uses'] = {
  'records.smart-list.save.ac1': ['records.smart-lists.list', 'contacts.list', 'custom-fields.list', 'custom-fields.create', 'contacts.create'],
  'records.smart-list.save.ac2': ['records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.save.ac3': ['records.smart-lists.list', 'records.smart-lists.get', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.save.ac4': ['records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.save.ac5': ['contacts.list', 'custom-fields.list', 'custom-fields.create', 'custom-fields.delete', 'activity-log.undo', 'contacts.create'],
  'records.smart-list.save.ac6': [],
  'records.smart-list.save.ac7': ['records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.share.ac1': ['records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.share.ac2': ['records.smart-lists.list', 'contacts.list', 'custom-fields.list', 'custom-fields.create', 'contacts.create'],
  'records.smart-list.share.ac3': ['records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.share.ac4': ['records.smart-lists.list', 'records.smart-lists.get', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.share.ac5': ['records.smart-lists.list', 'activity-log.undo', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.save.ac8': ['records.smart-lists.list', 'companies.create', 'companies.list'],
  'records.smart-list.save.ac9': ['records.smart-lists.list', 'pipelines.create', 'opportunities.create', 'opportunities.list', 'contacts.create'],
  'records.smart-list.save.ac10': ['records.smart-lists.list', 'payments.products.create', 'payments.products.list'],
  'records.smart-list.delete.ac1': ['records.smart-lists.save', 'records.smart-lists.share', 'records.smart-lists.list', 'records.smart-lists.get', 'contacts.get', 'custom-fields.list', 'custom-fields.create', 'contacts.create'],
  'records.smart-list.delete.ac2': ['records.smart-lists.save', 'records.smart-lists.share', 'records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.delete.ac3': ['records.smart-lists.save', 'records.smart-lists.list', 'custom-fields.list', 'custom-fields.create'],
  'records.smart-list.delete.ac4': ['records.smart-lists.save', 'records.smart-lists.share', 'records.smart-lists.list', 'records.smart-lists.get', 'activity-log.undo', 'custom-fields.list', 'custom-fields.create'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'records.smart-list.save.ac1': async ({ h, expect }) => {
    const list = await vipClients(h, expect);
    expect.ok((await listsOf(h, expect, 'Sam')).some((l) => l.id === list.id), "'VIP clients' is among Sam's smart lists");
    const later = await ada(h, expect, { tags: ['vip'] });
    const opened = await done(expect, rest(h, 'Sam'), C.ContactList, { smartListId: list.id }, "opening 'VIP clients'");
    expect.ok(opened.contacts.some((c) => c.id === later.id), 'it includes a Contact tagged vip since it was saved');
  },
  'records.smart-list.save.ac2': async ({ h, expect }) => {
    const list = await vipClients(h, expect);
    const changed = await done(expect, rest(h, 'Sam'), R.SmartListSave, { id: list.id, name: 'Top clients', filter: VIP, columns: ['email', 'budget', 'city'] }, 'renaming it');
    expect.equal([changed.name, changed.columns], ['Top clients', ['email', 'budget', 'city']], 'the change is saved');
    await loggedBy(h, expect, list.id, 'Sam', 'the change is logged');
  },
  'records.smart-list.save.ac3': async ({ h, expect }) => {
    const list = await vipClients(h, expect);
    expect.refused(await call(rest(h, 'Kim'), R.SmartListGet, { id: list.id }), 'not_found', 'Kim opens it by id');
  },
  'records.smart-list.save.ac4': async ({ h, expect }) => {
    await vipClients(h, expect);
    const before = (await listsOf(h, expect, 'Sam')).length;
    const message = refused(expect, await call(rest(h, 'Sam'), R.SmartListSave, { name: 'VIP clients', filter: VIP }), 'invalid_input', 'saving a second VIP clients', 'name');
    mentions(expect, message, ['VIP clients'], 'the error names the clash');
    expect.equal((await listsOf(h, expect, 'Sam')).length, before, 'nothing is saved');
  },
  'records.smart-list.save.ac5': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    await ada(h, expect, { fields: { budget: 20_000 } });
    const sam = rest(h, 'Sam');
    const list = await done(expect, sam, R.SmartListSave, { name: 'Big budgets', filter: { field: 'budget', op: 'more_than', value: 10_000 } }, "saving 'Big budgets'");
    await done(expect, rest(h, ADMIN), R.CustomFieldDelete, { ids: [budget.id] }, 'an Admin deletes Budget');
    try {
      const opened = await done(expect, sam, C.ContactList, { smartListId: list.id }, "opening 'Big budgets'");
      expect.equal(opened.contacts.length, 0, 'no Contacts show');
      expect.ok(opened.broken.some((b) => b.field === 'budget'), 'the list names the Budget condition as broken');
    } finally {
      await done(expect, rest(h, ADMIN), R.ActivityUndo, { entryId: (await lastEntry(h, budget.id)).id }, 'bringing Budget back for later steps');
    }
  },
  'records.smart-list.save.ac6': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const filter = { all: [{ field: 'createdAt', op: 'in_last_days', value: 31 }, { field: 'ownerId', op: 'empty' }] } as const;
    const list = await done(expect, assistant.driver('mcp'), R.SmartListSave, { name: 'New without owner', filter }, 'the assistant saves a smart list');
    expect.equal(list.ownerId, userId(h, 'Sam'), 'it belongs to Sam');
    const last = await lastEntry(h, list.id);
    expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, 'Sam')], 'the Activity log names the assistant');
  },
  'records.smart-list.save.ac7': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const outcome = await call(rest(h, 'Kim'), R.SmartListSave, { name: 'Budgets', filter: { field: 'budget', op: 'more_than', value: 1 } });
      unknownField(expect, outcome, 'filter', 'filtering on Budget through REST');
      expect.ok(!(await listsOf(h, expect, 'Kim')).some((l) => l.name === 'Budgets'), 'nothing is saved');
    });
  },
  'records.smart-list.share.ac1': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    expect.ok((await listsOf(h, expect, 'Kim')).some((l) => l.id === list.id), 'Kim sees it among her smart lists');
  },
  'records.smart-list.share.ac2': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    const kims = await ada(h, expect, { tags: ['vip'], ownerId: userId(h, 'Kim') });
    const others = await ada(h, expect, { tags: ['vip'], ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const opened = await done(expect, rest(h, 'Kim'), C.ContactList, { smartListId: list.id }, 'Kim opens it');
      const ids = opened.contacts.map((c) => c.id);
      expect.ok(ids.includes(kims.id) && !ids.includes(others.id), 'the matching Contact Kim owns shows, and one she does not own does not');
      for (const c of opened.contacts) expect.ok(c.ownerId === userId(h, 'Kim') || c.followerIds.includes(userId(h, 'Kim')), 'only Contacts Kim owns or follows show');
    });
  },
  'records.smart-list.share.ac3': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    const kim = rest(h, 'Kim');
    forbidden(expect, await call(kim, R.SmartListSave, { id: list.id, name: 'VIP clients', filter: { field: 'tags', op: 'is', value: 'gold' } }), 'Kim changes its filters');
    const copy = await done(expect, kim, R.SmartListSave, { name: 'VIP clients', filter: { field: 'tags', op: 'is', value: 'gold' } }, 'Kim saves a copy');
    expect.equal([copy.ownerId, copy.sharedWith], [userId(h, 'Kim'), { userIds: [], subAccount: false }], "the copy is Kim's own private list");
  },
  'records.smart-list.share.ac4': async ({ h, expect }) => {
    const list = await vipClients(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), R.SmartListShare, { id: list.id, userIds: [userId(h, 'Lee')] }), 'invalid_input', 'sharing with Lee', 'userIds');
    mentions(expect, message, ['Lee'], 'the error names Lee');
    expect.equal((await done(expect, rest(h, 'Sam'), R.SmartListGet, { id: list.id }, 'reading it')).sharedWith, { userIds: [], subAccount: false }, 'nothing changes');
  },
  'records.smart-list.share.ac5': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    await undoLast(h, expect, rest(h, 'Sam'), list.id, 'undoing the share');
    expect.ok(!(await listsOf(h, expect, 'Kim')).some((l) => l.id === list.id), 'Kim no longer sees it');
  },
  'records.smart-list.delete.ac1': async ({ h, expect }) => {
    const member = await ada(h, expect, { tags: ['vip'] });
    const list = await vipClients(h, expect, ['Kim']);
    const changes = (await entries(h, member.id)).length;
    await done(expect, rest(h, 'Sam'), R.SmartListDelete, { id: list.id }, 'Sam deletes it');
    for (const who of ['Sam', 'Kim']) expect.refused(await call(rest(h, who), R.SmartListGet, { id: list.id }), 'not_found', `the list is gone for ${who}`);
    expect.equal((await done(expect, rest(h, 'Sam'), C.ContactGet, { id: member.id }, 'reading a member')).deletedAt, null, 'no Contact is deleted');
    expect.equal((await entries(h, member.id)).length, changes, 'no Contact changes');
  },
  'records.smart-list.delete.ac2': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    forbidden(expect, await call(rest(h, 'Kim'), R.SmartListDelete, { id: list.id }), 'Kim deletes it');
  },
  'records.smart-list.delete.ac3': async ({ h, expect }) => {
    const list = await vipClients(h, expect);
    await done(expect, rest(h, 'Sam'), R.SmartListDelete, { id: list.id }, 'deleting it');
    expect.refused(await call(rest(h, 'Sam'), R.SmartListDelete, { id: list.id }), 'not_found', 'deleting it again');
  },
  'records.smart-list.delete.ac4': async ({ h, expect }) => {
    const list = await vipClients(h, expect, ['Kim']);
    const sam = rest(h, 'Sam');
    await done(expect, sam, R.SmartListDelete, { id: list.id }, 'deleting it');
    await undoLast(h, expect, sam, list.id, 'undoing the delete');
    const back = await done(expect, sam, R.SmartListGet, { id: list.id }, 'reading it');
    expect.equal(back.sharedWith.userIds, [userId(h, 'Kim')], 'the list is back, still shared with Kim');
    expect.ok((await listsOf(h, expect, 'Kim')).some((l) => l.id === list.id), 'Kim sees it again');
  },
  'records.smart-list.save.ac8': async ({ h, expect }) => {
    const paris = fresh('Paris');
    const north = await company(h, expect, 'Northwind', { city: paris });
    const fab = await company(h, expect, 'Fabrikam', { city: fresh('Lyon') });
    const sam = rest(h, 'Sam');
    const name = fresh('Paris companies');
    const list = await done(expect, sam, R.SmartListSave, { name, kind: 'company', filter: { field: 'city', op: 'is', value: paris } }, `saving '${name}'`);
    const opened = await done(expect, sam, CO.CompanyList, { smartListId: list.id, limit: 500 }, 'opening it');
    expect.equal(opened.companies.map((c) => c.id), [north.id], 'it returns Northwind only');
    expect.ok(!opened.companies.some((c) => c.id === fab.id), 'not Fabrikam');
    const listed = (await done(expect, sam, R.SmartListList, { kind: 'company' }, "listing Sam's Company smart lists")).smartLists;
    expect.ok(listed.some((l) => l.id === list.id), 'it is listed under Companies');
    expect.ok(!(await done(expect, sam, R.SmartListList, { kind: 'contact' }, "listing Sam's Contact smart lists")).smartLists.some((l) => l.id === list.id), 'and not under Contacts');
  },
  'records.smart-list.save.ac9': async ({ h, expect }) => {
    const sales = await pipeline(h, expect, 'Sales');
    const first = sales.stages[0]?.name ?? '';
    const [small, big] = await deals(h, expect, sales, first, 2, (i) => ({ units: i === 0 ? 500 : 5000 }));
    const sam = rest(h, 'Sam');
    const name = fresh('Big open deals');
    const filter = { all: [{ field: 'pipelineId', op: 'is', value: sales.id }, { field: 'status', op: 'is', value: 'open' }, { field: 'value', op: 'more_than', value: micros(1000) }] } as const;
    const list = await done(expect, sam, R.SmartListSave, { name, kind: 'opportunity', filter }, `saving the board filter '${name}'`);
    const shown = await done(expect, sam, O.OpportunityList, { pipelineId: sales.id, smartListId: list.id, limit: 500 }, 'opening it on the board');
    expect.equal(shown.opportunities.map((o) => o.id), [big?.id], 'the saved filter shows only the one worth 5,000');
    expect.ok(!shown.opportunities.some((o) => o.id === small?.id), 'not the one worth 500');
  },
  'records.smart-list.save.ac10': async ({ h, expect }) => {
    const tag = fresh('kit');
    const starter = await product(h, expect, { name: `Starter kit ${tag}`, oneTime: usd(30), monthly: null });
    const pro = await product(h, expect, { name: `Pro kit ${tag}`, oneTime: usd(90), monthly: null });
    const sam = rest(h, 'Sam');
    const name = fresh('Gifts under 50');
    const list = await done(expect, sam, R.SmartListSave, { name, kind: 'product', filter: { field: 'price', op: 'less_than', value: micros(50) } }, `saving the smart list '${name}' of products under 50`);
    const shown = await done(expect, sam, PAY.ProductList, { smartListId: list.id, limit: 200 }, 'opening it');
    expect.ok(shown.products.some((p) => p.id === starter.id), "it returns 'Starter kit'");
    expect.ok(!shown.products.some((p) => p.id === pro.id), "and not 'Pro kit'");
    expect.ok(shown.products.every((p) => p.prices.some((x) => x.active && x.amount.amountMicros < micros(50))), 'only products under 50');
    const lists = await done(expect, sam, R.SmartListList, { kind: 'product' }, "the catalogue's smart lists");
    expect.ok(lists.smartLists.some((l) => l.id === list.id), "it is listed with the catalogue's smart lists");
  },
} satisfies Bindings;
