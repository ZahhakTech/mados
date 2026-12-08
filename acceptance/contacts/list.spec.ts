// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  C, HIDES_BUDGET, loadIn, OWNER, R, addedEarlier, allIds, call, cast, done, field, many, mentions, refused, rest, unknownField, userId, withRole,
} from '../_support/steps.ts';

const DAY = 86_400_000;
import { companyLabel, fabrikam, northwind, opportunity, pipeline, stage } from '../_support/crm.ts';
import type { Filter, Out } from '../contracts/shared.ts';

const SURNAMES = ['Lovelace', 'Ivanov', 'Novak', 'Smith', 'Okafor', 'Garcia', 'Provost', 'Chen', 'Dubois', 'Kovacs'];

async function seeded(h: Harness, expect: Expect, subAccount = 'Acme'): Promise<string[]> {
  const filter: Filter = { field: 'tags', op: 'is', value: 'seeded' };
  const existing = (await done(expect, rest(h, OWNER, subAccount), C.ContactList, { filter, limit: 1 }, 'counting seeded Contacts')).count;
  if (existing === 200) return [];
  return many(h, expect, 200, (i) => ({ lastName: `${SURNAMES[i % SURNAMES.length] ?? 'Smith'}${i}` }), subAccount, ['seeded']);
}

async function every(h: Harness, expect: Expect, who: string, subAccount = 'Acme') {
  const out: Out<typeof C.ContactList>['contacts'] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(expect, rest(h, who, subAccount), C.ContactList, { limit: 500, ...(cursor ? { cursor } : {}) }, 'listing every Contact');
    out.push(...page.contacts);
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

const DEALS = ['pipelines.create', 'opportunities.create'];
const LINKS = ['companies.create', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add'];

export const uses: BindingFile['uses'] = {
  'contacts.list.ac1': ['custom-fields.list', 'custom-fields.create'],
  'contacts.list.ac2': ['records.followers.add'],
  'contacts.list.ac3': ['custom-fields.list', 'custom-fields.create'],
  'contacts.filter.fields.ac1': ['contacts.create'],
  'contacts.filter.fields.ac2': ['custom-fields.list', 'custom-fields.create'],
  'contacts.filter.fields.ac3': ['custom-fields.list', 'custom-fields.create'],
  'contacts.filter.associated.ac1': ['contacts.create', ...DEALS],
  'contacts.filter.associated.ac2': ['contacts.create', ...LINKS],
  'contacts.filter.associated.ac3': ['contacts.create', ...DEALS],
  'contacts.filter.associated.ac4': [],
};


const freshTag = (name: string) => `${name}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;

export const pending: BindingFile['pending'] = {
  'contacts.list.ac5': loadIn('crm.test.ts'),
  'contacts.filter.fields.ac5': loadIn('crm.test.ts'),
  'contacts.filter.contains.ac2': loadIn('crm.test.ts'),
};

export default {
  'contacts.list.ac1': async ({ h, expect }) => {
    await seeded(h, expect);
    await field(h, expect, 'Budget');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const page = await done(expect, d, C.ContactList, { columns: ['budget'], sort: [{ field: 'lastName', direction: 'asc' }], limit: 500 }, `the list over ${d.surface}`);
      expect.equal([page.contacts.length, page.count], [200, 200], '200 Contacts show, and the count says 200');
      const names = page.contacts.map((c) => c.lastName ?? '');
      expect.equal(names, [...names].sort((a, b) => a.localeCompare(b)), 'sorted by last name');
      expect.ok(page.contacts.every((c) => 'budget' in c.fields), 'with a Budget column');
    }
  },
  'contacts.list.ac2': async ({ h, expect }) => {
    const kim = userId(h, 'Kim');
    const owned = await many(h, expect, 3, () => ({ ownerId: kim }));
    const followed = await many(h, expect, 2);
    for (const id of followed) await done(expect, rest(h, OWNER), R.FollowersAdd, { recordId: id, userIds: [kim] }, 'Kim follows one');
    await many(h, expect, 4);
    await withRole(h, 'Kim', 'assigned', async () => {
      const page = await done(expect, rest(h, 'Kim'), C.ContactList, { limit: 500 }, 'Kim opens the list');
      expect.equal(page.contacts.map((c) => c.id).sort(), [...owned, ...followed].sort(), 'exactly those 5 show');
      expect.equal(page.count, 5, 'and the count says 5');
    });
  },
  'contacts.list.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), C.ContactList, { sort: [{ field: 'budget', direction: 'desc' }] }), 'sort', 'sorting by Budget through REST');
      unknownField(expect, await call(rest(h, 'Kim'), C.ContactList, { columns: ['budget'] }), 'columns', 'no Budget column is offered');
    });
  },
  'contacts.list.ac4': async ({ h, expect }) => {
    await seeded(h, expect);
    const sam = rest(h, 'Sam');
    const first = await done(expect, sam, C.ContactList, { filter: { field: 'tags', op: 'is', value: 'seeded' }, limit: 1 }, 'a page of one list');
    expect.ok(first.cursor !== null, 'that list has a next page');
    const outcome = await call(sam, C.ContactList, { filter: { field: 'lastName', op: 'starts_with', value: 'N' }, limit: 1, cursor: first.cursor ?? '' });
    const message = refused(expect, outcome, 'invalid_input', 'the next page with a cursor from a different list', 'cursor');
    mentions(expect, message, ['cursor'], 'the error says the cursor is not valid for this list');
    expect.ok(!outcome.ok && outcome.status === 400, 'no server error');
  },
  'contacts.list.ac6': async ({ h, expect }) => {
    await seeded(h, expect, 'Acme');
    const birch = await seeded(h, expect, 'Birch');
    const birchIds = new Set(birch.length ? birch : await allIds(h, expect, { field: 'tags', op: 'is', value: 'seeded' }, { who: 'Birch Admin' }));
    const acme = await every(h, expect, 'Admin of Harbor', 'Acme');
    expect.ok(acme.length >= 200 && acme.every((c) => !birchIds.has(c.id)), "only Acme's Contacts show");
  },
  'contacts.filter.fields.ac1': async ({ h, expect }) => {
    const vip = freshTag('vip');
    const older = await many(h, expect, 7, () => ({}), 'Acme', [vip]);
    await addedEarlier(h, older, 8 * DAY);
    const recent = await many(h, expect, 5, () => ({}), 'Acme', [vip]);
    const filter: Filter = { all: [{ field: 'tags', op: 'is', value: vip }, { field: 'createdAt', op: 'in_last_days', value: 7 }] };
    const all = await done(expect, rest(h, 'Sam'), C.ContactList, { filter: { field: 'tags', op: 'is', value: vip }, limit: 500 }, "listing the 'vip' Contacts");
    expect.equal(all.count, older.length + recent.length, "12 Contacts are tagged 'vip'");
    const page = await done(expect, rest(h, 'Sam'), C.ContactList, { filter, limit: 500 }, "filtering tag is 'vip' AND added in the last 7 days");
    expect.equal(page.contacts.map((c) => c.id).sort(), [...recent].sort(), 'exactly the 5 added in the last 7 days show');
    expect.equal(page.count, 5, 'and the count agrees');
  },
  'contacts.filter.fields.ac2': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const spread = [['Paris', 20_000], ['Paris', 5_000], ['Lyon', 15_000], ['Lyon', 10_000], ['Nice', 50_000], ['Paris', 10_001]] as const;
    const made: { id: string; match: boolean }[] = [];
    for (const [city, budget] of spread) {
      made.push({ id: (await many(h, expect, 1, () => ({ city, fields: { budget } })))[0] ?? '', match: (city === 'Paris' || city === 'Lyon') && budget > 10_000 });
    }
    const filter: Filter = { all: [{ any: [{ field: 'city', op: 'is', value: 'Paris' }, { field: 'city', op: 'is', value: 'Lyon' }] }, { field: 'budget', op: 'more_than', value: 10_000 }] };
    const page = await done(expect, rest(h, 'Sam'), C.ContactList, { filter, limit: 500 }, 'filtering');
    const expected = made.filter((m) => m.match).map((m) => m.id).sort();
    expect.equal(page.contacts.map((c) => c.id).sort(), expected, 'exactly the matching Contacts show');
    expect.equal(page.count, expected.length, 'and the count agrees');
  },
  'contacts.filter.fields.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), C.ContactList, { filter: { field: 'budget', op: 'more_than', value: 1 } }), 'filter', 'filtering on Budget through REST');
    });
  },
  'contacts.filter.fields.ac4': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, C.ContactList, { filter: { field: 'city', op: 'more_than', value: 'Paris' } }), 'invalid_input', `'more than' on a text field over ${d.surface}`, 'filter');
      mentions(expect, message, ['city', 'is', 'contains'], 'the error names the field and lists the operators it allows');
    }
  },
  'contacts.filter.contains.ac1': async ({ h, expect }) => {
    await seeded(h, expect);
    await cast(h, expect, 'Ada Lovelace');
    const everyone = await every(h, expect, 'Sam');
    const expected = everyone.filter((c) => (c.lastName ?? '').toLowerCase().includes('ov')).map((c) => c.id).sort();
    expect.ok(expected.length > 0, 'some last names hold ov');
    const ids = (await allIds(h, expect, { field: 'lastName', op: 'contains', value: 'ov' }, { who: 'Sam' })).sort();
    expect.equal(ids, expected, "every Contact whose last name has 'ov' anywhere shows, and only those");
  },
  'contacts.filter.contains.ac3': async ({ h, expect }) => {
    await seeded(h, expect);
    const kim = userId(h, 'Kim');
    const mine = await many(h, expect, 2, () => ({ ownerId: kim }));
    await withRole(h, 'Kim', 'assigned', async () => {
      const page = await done(expect, rest(h, 'Kim'), C.ContactList, { filter: { field: 'email', op: 'contains', value: 'example' }, limit: 500 }, "filtering email contains 'example'");
      expect.ok(mine.every((id) => page.contacts.some((c) => c.id === id)), 'her Contacts match');
      expect.ok(page.contacts.every((c) => c.ownerId === kim || c.followerIds.includes(kim)), 'only Contacts she owns or follows match');
      expect.equal(page.count, page.contacts.length, 'and the count agrees');
    });
  },
  'contacts.filter.contains.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactList, { filter: { field: 'lastName', op: 'contains', value: '' } }), 'invalid_input', 'contains with an empty value', 'filter');
    mentions(expect, message, ['value'], 'the error says a value is needed');
  },
  'contacts.filter.contains.ac5': async ({ h, expect }) => {
    await cast(h, expect, 'Zygmunt');
    const page = await done(expect, rest(h, 'Sam'), C.ContactList, { filter: { field: 'firstName', op: 'contains', value: 'zygm' } }, "filtering first name contains 'zygm' in Acme");
    expect.equal([page.contacts.length, page.count], [0, 0], 'no Contacts match, and the count is 0');
  },
  'contacts.filter.associated.ac1': async ({ h, expect }) => {
    const tag = freshTag('assoc');
    const ids = await many(h, expect, 6, () => ({}), 'Acme', [tag]);
    const sales = await pipeline(h, expect);
    for (const [i, contactId] of ids.entries()) await opportunity(h, expect, sales, i < 4 ? 'Proposal' : 'New', { name: `Deal ${tag} ${i}`, contactId });
    const filter: Filter = { all: [{ field: 'tags', op: 'is', value: tag }, { field: 'linked.opportunity.stageId', op: 'is', value: stage(sales, 'Proposal') }] };
    const page = await done(expect, rest(h, 'Sam'), C.ContactList, { filter, limit: 500 }, 'filtering by linked Opportunity stage is Proposal');
    expect.equal(page.contacts.map((c) => c.id).sort(), ids.slice(0, 4).sort(), 'exactly those 4 show');
  },
  'contacts.filter.associated.ac2': async ({ h, expect }) => {
    const tag = freshTag('assoc');
    const [a] = await many(h, expect, 1, () => ({ firstName: 'Ada' }), 'Acme', [tag]);
    const [n, f] = [await northwind(h, expect), await fabrikam(h, expect)];
    const employee = await companyLabel(h, expect, 'employee');
    for (const c of [n, f]) await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a ?? '', toId: c.id, labelId: employee.id }, `linking Ada to ${c.name}`);
    const page = await done(expect, rest(h, 'Sam'), C.ContactList, { filter: { field: 'tags', op: 'is', value: tag }, columns: ['linked.company.name'] }, 'adding the linked Company name as a column');
    const shown = page.contacts.find((c) => c.id === a)?.fields['linked.company.name'];
    expect.equal(Array.isArray(shown) ? [...(shown as string[])].sort() : shown, ['Fabrikam', 'Northwind'], "Ada's row shows both Company names");
  },
  'contacts.filter.associated.ac3': async ({ h, expect }) => {
    const tag = freshTag('assoc');
    const [b] = await many(h, expect, 1, () => ({ firstName: 'Bob', ownerId: userId(h, 'Kim') }), 'Acme', [tag]);
    const sales = await pipeline(h, expect);
    await opportunity(h, expect, sales, 'Proposal', { name: `Bob deal ${tag}`, contactId: b ?? '', ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', 'assigned', async () => {
      const filter: Filter = { all: [{ field: 'tags', op: 'is', value: tag }, { field: 'linked.opportunity.stageId', op: 'is', value: stage(sales, 'Proposal') }] };
      const kim = rest(h, 'Kim');
      const mine = await done(expect, kim, C.ContactList, { filter: { field: 'tags', op: 'is', value: tag } }, 'Kim sees the Bob she owns');
      expect.ok(mine.contacts.some((c) => c.id === b), 'she owns Bob');
      const page = await done(expect, kim, C.ContactList, { filter }, 'Kim filters by linked Opportunity stage is Proposal');
      expect.ok(!page.contacts.some((c) => c.id === b), 'Bob does not match, since she cannot see his Opportunity');
      expect.equal(page.count, page.contacts.length, 'and the count agrees');
    });
  },
  'contacts.filter.associated.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactList, { filter: { field: 'linked.no-such-label.tags', op: 'is', value: 'vip' } }), 'invalid_input', 'filtering by a link label that does not exist', 'filter');
    mentions(expect, message, ['no-such-label'], 'the error names the label');
  },
} satisfies Bindings;
