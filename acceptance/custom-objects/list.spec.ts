// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  C, OWNER, R, X, ada, bob, call, done, key, mentions, properties, property, refused, rest, staff, unknownField, userId, withRole,
} from '../_support/crm.ts';
import { allRecords, assignedOn, hidesBudget, link, sellerLabel } from './helpers.ts';

const MAKE = ['custom-objects.create', 'custom-objects.records.create'];
const LINKS = ['contacts.create', 'records.link-labels.create', 'records.links.add'];

export const uses: BindingFile['uses'] = {
  'custom-objects.list.ac1': MAKE,
  'custom-objects.list.ac2': MAKE,
  'custom-objects.list.ac3': [...MAKE, 'records.followers.add'],
  'custom-objects.list.ac4': ['custom-objects.create'],
  'custom-objects.list.ac5': ['custom-objects.create'],
  'custom-objects.list.ac6': MAKE,
  'custom-objects.filter.associated.ac1': [...MAKE, ...LINKS],
  'custom-objects.filter.associated.ac2': [...MAKE, ...LINKS],
  'custom-objects.filter.associated.ac3': [...MAKE, ...LINKS],
  'custom-objects.filter.associated.ac4': ['custom-objects.create'],
};

export default {
  'custom-objects.list.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const [city, price] = [key(o, 'City'), key(o, 'Price')];
    const nice: string[] = [];
    for (let i = 0; i < 30; i++) {
      const inNice = i % 4 === 0 && nice.length < 8;
      const r = await property(h, expect, o, `${i + 1} Rue ${o.key}`, { [city]: inNice ? 'Nice' : 'Paris', [price]: 100_000 + ((i * 7919) % 30) * 10_000 });
      if (inNice) nice.push(r.id);
    }
    expect.equal(nice.length, 8, '8 of the 30 are in Nice');
    for (const d of staff(h, 'Sam')) {
      const page = await done(
        expect,
        d,
        X.RecordList,
        { objectId: o.id, filter: { field: city, op: 'is', value: 'Nice' }, sort: [{ field: price, direction: 'asc' }], limit: 500 },
        `filtering City is Nice over ${d.surface}`,
      );
      expect.equal([page.records.map((r) => r.id).sort(), page.count], [[...nice].sort(), 8], 'exactly 8 show, and the count says 8');
      const prices = page.records.map((r) => Number(r.fields[price]));
      expect.equal(prices, [...prices].sort((a, b) => a - b), 'sorted by price');
    }
  },
  'custom-objects.list.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    await property(h, expect, o, '3 Quai Vert');
    const r = await property(h, expect, o, '12 Rue Royale');
    for (const d of staff(h, 'Sam')) {
      const hits = (await done(expect, d, C.SearchQuery, { q: 'Royale', kinds: [o.kind] }, `searching Royale over ${d.surface}`)).hits;
      expect.equal(hits[0]?.id, r.id, '12 Rue Royale is the first result');
    }
  },
  'custom-objects.list.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const kim = userId(h, 'Kim');
    const mine: string[] = [];
    for (let i = 0; i < 3; i++) mine.push((await property(h, expect, o, `${i + 1} Rue Kim`, {}, { ownerId: kim })).id);
    const followed = await property(h, expect, o, '9 Rue Suivie', {}, { ownerId: userId(h, 'Sam') });
    await done(expect, rest(h, OWNER), R.FollowersAdd, { recordId: followed.id, userIds: [kim] }, 'Kim follows one');
    for (let i = 0; i < 3; i++) await property(h, expect, o, `${i + 1} Rue Autre`, {}, { ownerId: userId(h, 'Sam') });
    await withRole(h, 'Kim', assignedOn(o), async () => {
      const page = await done(expect, rest(h, 'Kim'), X.RecordList, { objectId: o.id, limit: 500 }, "Kim opens the 'Properties' list");
      expect.equal(page.records.map((r) => r.id).sort(), [...mine, followed.id].sort(), 'exactly those 4 show');
      expect.equal(page.count, 4, 'and the count says 4');
    });
  },
  'custom-objects.list.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const budget = key(o, 'Budget');
    await withRole(h, 'Kim', hidesBudget(o), async () => {
      const kim = rest(h, 'Kim');
      unknownField(expect, await call(kim, X.RecordList, { objectId: o.id, columns: [budget] }), 'columns', 'no Budget column is offered');
      unknownField(expect, await call(kim, X.RecordList, { objectId: o.id, sort: [{ field: budget, direction: 'desc' }] }), 'sort', 'sorting by Budget through REST');
    });
  },
  'custom-objects.list.ac5': async ({ h, expect }) => {
    const o = await properties(h, expect);
    for (const d of staff(h, 'Sam')) {
      const outcome = await call(d, X.RecordList, { objectId: o.id, filter: { field: 'no-such-field', op: 'is', value: 'x' } });
      const message = refused(expect, outcome, 'invalid_input', `filtering by a field that does not exist over ${d.surface}`, 'filter');
      mentions(expect, message, ['no-such-field'], 'the error names the field');
      expect.ok(!outcome.ok && outcome.status === 400, 'no server error');
    }
  },
  'custom-objects.list.ac6': async ({ h, expect }) => {
    const acme = await properties(h, expect);
    const birch = await properties(h, expect, { plural: 'Properties', subAccount: 'Birch' });
    const acmeIds = [(await property(h, expect, acme, '12 Rue Royale')).id];
    const birchIds = [(await property(h, expect, birch, '12 Rue Royale', {}, {}, OWNER, 'Birch')).id];
    const seen = await allRecords(h, expect, acme, { who: 'Admin of Harbor' });
    expect.ok(acmeIds.every((id) => seen.includes(id)) && !seen.some((id) => birchIds.includes(id)), "only Acme's Records show");
    expect.refused(await call(rest(h, 'Admin of Harbor', 'Acme'), X.RecordList, { objectId: birch.id }), 'not_found', "Birch's object is not found from Acme");
  },
  'custom-objects.filter.associated.ac1': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const vip: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await property(h, expect, o, `${i + 1} Rue VIP`);
      await link(h, expect, (await ada(h, expect, { tags: ['vip'] })).id, r.id, seller);
      vip.push(r.id);
    }
    for (let i = 0; i < 2; i++) await link(h, expect, (await bob(h, expect)).id, (await property(h, expect, o, `${i + 1} Rue Autre`)).id, seller);
    await property(h, expect, o, '1 Rue Seule');
    for (const d of staff(h, 'Sam')) {
      const page = await done(expect, d, X.RecordList, { objectId: o.id, filter: { field: 'linked.contact.tags', op: 'is', value: 'vip' }, limit: 500 }, `filtering over ${d.surface}`);
      expect.equal([page.records.map((r) => r.id).sort(), page.count], [[...vip].sort(), 3], 'exactly those 3 show');
    }
  },
  'custom-objects.filter.associated.ac2': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const r = await property(h, expect, o, '12 Rue Royale');
    await link(h, expect, (await ada(h, expect)).id, r.id, seller);
    await link(h, expect, (await bob(h, expect)).id, r.id, seller);
    for (const d of staff(h, 'Sam')) {
      const page = await done(expect, d, X.RecordList, { objectId: o.id, columns: ['linked.contact.name'], limit: 500 }, `adding the column over ${d.surface}`);
      const row = page.records.find((x) => x.id === r.id);
      const names = row?.fields['linked.contact.name'];
      expect.ok(Array.isArray(names) && names.includes('Ada Lovelace') && names.includes('Bob'), `its row shows both names: ${JSON.stringify(names)}`);
    }
  },
  'custom-objects.filter.associated.ac3': async ({ h, expect }) => {
    const o = await properties(h, expect);
    const seller = await sellerLabel(h, expect, o);
    const r = await property(h, expect, o, '12 Rue Royale', {}, { ownerId: userId(h, 'Kim') });
    await link(h, expect, (await ada(h, expect, { tags: ['vip'], ownerId: userId(h, 'Sam') })).id, r.id, seller);
    await withRole(h, 'Kim', assignedOn(o), async () => {
      const kim = rest(h, 'Kim');
      const all = await done(expect, kim, X.RecordList, { objectId: o.id, limit: 500 }, 'Kim sees her property');
      expect.ok(all.records.some((x) => x.id === r.id), 'she owns 12 Rue Royale');
      const page = await done(expect, kim, X.RecordList, { objectId: o.id, filter: { field: 'linked.contact.tags', op: 'is', value: 'vip' }, limit: 500 }, "filtering linked Contact tag is 'vip'");
      expect.ok(!page.records.some((x) => x.id === r.id), "12 Rue Royale does not match, since she cannot see its Contact");
      expect.equal(page.count, page.records.length, 'and the count agrees');
    });
  },
  'custom-objects.filter.associated.ac4': async ({ h, expect }) => {
    const o = await properties(h, expect);
    for (const d of staff(h, 'Sam')) {
      const message = refused(
        expect,
        await call(d, X.RecordList, { objectId: o.id, filter: { field: 'linked.no-such-label.tags', op: 'is', value: 'vip' } }),
        'invalid_input',
        `filtering by a link label that does not exist over ${d.surface}`,
        'filter',
      );
      mentions(expect, message, ['no-such-label'], 'the error names the label');
    }
  },
} satisfies Bindings;
