// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM,
  BIRCH_ADMIN, C, CO, HIDES_BUDGET_CRM, ada, call, company, done, fabrikam, fieldOn, fresh, mentions, northwind, refused, rest, unknownField, userId, withRole,
} from '../_support/crm.ts';
import { byTag, ids, linkTo } from './helpers.ts';

const tagOf = (what: string) => fresh(what).replace(/\s+/g, '-').toLowerCase();

export const uses: BindingFile['uses'] = {
  'companies.list.ac1': ['companies.create'],
  'companies.list.ac2': ['companies.create', 'contacts.create', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add'],
  'companies.list.ac3': ['companies.create', 'companies.delete'],
  'companies.list.ac4': ['companies.create'],
  'companies.list.ac5': ['custom-fields.list', 'custom-fields.create'],
  'companies.list.ac7': ['companies.create'],
};

export default {
  'companies.list.ac1': async ({ h, expect }) => {
    const tag = tagOf('cities');
    const n = await northwind(h, expect, { city: 'Paris', tags: [tag] });
    await fabrikam(h, expect, { city: 'Lyon', tags: [tag] });
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const page = await done(
        expect,
        d,
        CO.CompanyList,
        { filter: { all: [byTag(tag), { field: 'city', op: 'is', value: 'Paris' }] }, sort: [{ field: 'name', direction: 'asc' }] },
        `filtering City is Paris over ${d.surface}`,
      );
      expect.equal(page.companies.map((c) => c.id), [n.id], 'only Northwind shows');
      expect.equal(page.count, 1, 'and the count says 1');
    }
  },
  'companies.list.ac2': async ({ h, expect }) => {
    const tag = tagOf('linked');
    const n = await northwind(h, expect, { tags: [tag] });
    await fabrikam(h, expect, { tags: [tag] });
    const a = await ada(h, expect, { tags: ['vip'] });
    await linkTo(h, expect, a.id, n.id, 'employee');
    const page = await done(
      expect,
      rest(h, 'Sam'),
      CO.CompanyList,
      { filter: { all: [byTag(tag), { field: 'linked.contact.tags', op: 'is', value: 'vip' }] } },
      "filtering by linked Contact tag is 'vip'",
    );
    expect.equal(page.companies.map((c) => c.id), [n.id], 'only Northwind shows');
  },
  'companies.list.ac3': async ({ h, expect }) => {
    const n = await company(h, expect, 'Northwind', {}, { exactDomain: true });
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const hits = (await done(expect, d, C.SearchQuery, { q: 'northwind.example' }, `searching over ${d.surface}`)).hits;
      expect.equal(hits[0]?.id, n.id, `Northwind is the first result: ${JSON.stringify(hits.slice(0, 3))}`);
    }
  },
  'companies.list.ac4': async ({ h, expect }) => {
    const f = await fabrikam(h, expect, { ownerId: userId(h, 'Kim') });
    await northwind(h, expect, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      const page = await done(expect, rest(h, 'Kim'), CO.CompanyList, { limit: 500 }, 'Kim opens the Companies list');
      expect.equal(page.companies.map((c) => c.id), [f.id], 'only Fabrikam shows');
      expect.equal(page.count, 1, 'and the count says 1');
    });
  },
  'companies.list.ac5': async ({ h, expect }) => {
    await fieldOn(h, expect, 'company', 'Budget');
    await withRole(h, 'Kim', HIDES_BUDGET_CRM, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), CO.CompanyList, { columns: ['budget'] }), 'columns', 'no Budget column is offered');
      unknownField(expect, await call(rest(h, 'Kim'), CO.CompanyList, { sort: [{ field: 'budget', direction: 'desc' }] }), 'sort', 'sorting by Budget through REST');
    });
  },
  'companies.list.ac6': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const outcome = await call(d, CO.CompanyList, { filter: { field: 'shoeSize', op: 'is', value: '9' } });
      const message = refused(expect, outcome, 'invalid_input', `filtering by a field that does not exist over ${d.surface}`, 'filter');
      mentions(expect, message, ['shoeSize'], 'the error names the field');
      expect.ok(!outcome.ok && outcome.status < 500, 'no server error');
    }
  },
  'companies.list.ac7': async ({ h, expect }) => {
    const tag = tagOf('both');
    const acme = await northwind(h, expect, { tags: [tag] });
    const birch = await company(h, expect, 'Fabrikam', { tags: [tag] }, { subAccount: 'Birch', who: BIRCH_ADMIN });
    const seen = await ids(h, expect, byTag(tag), { who: 'Admin of Harbor' });
    expect.equal(seen, [acme.id], `only Acme's Companies show, not ${birch.id}`);
  },
} satisfies Bindings;
