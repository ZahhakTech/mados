// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, C, CO, ONE_TO_ONE, R, ada, bob, call, cast, companyLabel, done, forbidden, label, loggedBy, mentions, northwind, refused, rest, undoLast } from '../_support/crm.ts';

async function linksOf(h: Harness, expect: Expect, recordId: string) {
  return (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId }, 'listing links')).links.map((l) => [l.other.id, l.label]);
}

async function labels(h: Harness, expect: Expect) {
  return (await done(expect, rest(h, ADMIN), R.LinkLabelList, {}, 'listing labels')).labels;
}

async function spouses(h: Harness, expect: Expect) {
  const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
  const [a, b] = [await ada(h, expect), await bob(h, expect)];
  const link = await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }, 'linking Ada and Bob as spouse');
  return { spouse, a, b, link };
}

const LISTS = ['records.link-labels.list', 'records.links.add', 'records.links.list', 'records.links.remove'];

export const uses: BindingFile['uses'] = {
  'records.link-label.manage.ac1': [...LISTS, 'contacts.create'],
  'records.link-label.manage.ac2': [...LISTS, 'contacts.create'],
  'records.link-label.manage.ac3': ['records.link-labels.list'],
  'records.link-label.manage.ac4': [...LISTS, 'activity-log.undo', 'contacts.create'],
  'records.link-label.manage.ac5': [...LISTS, 'contacts.create'],
  'records.link-label.manage.ac7': [...LISTS, 'activity-log.undo', 'contacts.create'],
  'records.link-label.manage.ac8': ['records.link-labels.list', 'records.link-labels.get'],
  'records.link-label.manage.ac6': [...LISTS, 'records.link-labels.create', 'companies.create', 'companies.settings.update', 'contacts.create'],
};

export default {
  'records.link-label.manage.ac1': async ({ h, expect }) => {
    expect.ok(!(await labels(h, expect)).some((l) => l.name === 'mentor'), 'Acme has no label for mentors');
    const mentor = await done(expect, rest(h, ADMIN), R.LinkLabelCreate, { name: 'mentor', otherName: 'mentee', fromKind: 'contact', toKind: 'contact', fromMany: true, toMany: true }, "adding 'mentor'");
    await loggedBy(h, expect, mentor.id, ADMIN, 'adding the label');
    expect.ok((await done(expect, rest(h, 'Sam'), R.LinkLabelList, {}, 'the labels Sam is offered')).labels.some((l) => l.id === mentor.id), "linking offers 'mentor'");
    const [a, b] = [await ada(h, expect), await bob(h, expect)];
    await done(expect, rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: b.id, labelId: mentor.id }, 'linking Ada to Bob as mentor');
    expect.equal(await linksOf(h, expect, a.id), [[b.id, 'mentee']], "Ada's page shows Bob as her mentee");
    expect.equal(await linksOf(h, expect, b.id), [[a.id, 'mentor']], "Bob's page shows Ada as his mentor");
  },
  'records.link-label.manage.ac2': async ({ h, expect }) => {
    const { spouse, a, b, link } = await spouses(h, expect);
    const admin = rest(h, ADMIN);
    try {
      await done(expect, admin, R.LinkLabelUpdate, { id: spouse.id, name: 'partner', otherName: 'partner' }, "renaming spouse to 'partner'");
      expect.equal([await linksOf(h, expect, a.id), await linksOf(h, expect, b.id)], [[[b.id, 'partner']], [[a.id, 'partner']]], 'Ada and Bob are shown as partner');
      const same = (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId: a.id }, 'reading the link')).links[0];
      expect.equal([same?.id, same?.labelId], [link.id, spouse.id], 'the link itself is unchanged');
    } finally {
      await done(expect, admin, R.LinkLabelUpdate, { id: spouse.id, name: 'spouse', otherName: 'spouse' }, 'naming it spouse again for later steps');
      await done(expect, rest(h, 'Sam'), R.LinkRemove, { id: link.id }, 'removing the link for later steps');
    }
  },
  'records.link-label.manage.ac3': async ({ h, expect }) => {
    const count = (await labels(h, expect)).length;
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      forbidden(expect, await call(d, R.LinkLabelCreate, { name: 'buddy', fromKind: 'contact', toKind: 'contact' }), `over ${d.surface}`);
    }
    expect.equal((await labels(h, expect)).length, count, 'nothing is written');
  },
  'records.link-label.manage.ac4': async ({ h, expect }) => {
    const { spouse, link } = await spouses(h, expect);
    try {
      await done(expect, rest(h, ADMIN), R.LinkLabelDelete, { id: spouse.id }, 'deleting spouse');
      expect.ok(!(await labels(h, expect)).some((l) => l.id === spouse.id), 'the label is deleted');
      const kept = (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId: link.fromId }, 'reading the link')).links.find((l) => l.id === link.id);
      expect.equal([kept?.labelId, kept?.label], [null, null], 'Ada and Bob stay linked, with no label');
      await undoLast(h, expect, rest(h, ADMIN), spouse.id, 'undoing the delete');
      const back = (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId: link.fromId }, 'reading the link again')).links.find((l) => l.id === link.id);
      expect.equal(back?.labelId, spouse.id, 'undo brings the label back on the link');
    } finally {
      await done(expect, rest(h, 'Sam'), R.LinkRemove, { id: link.id }, 'removing the link for later steps');
    }
  },
  'records.link-label.manage.ac5': async ({ h, expect }) => {
    const { spouse, a } = await spouses(h, expect);
    const cy = await cast(h, expect, 'Cy');
    const message = refused(expect, await call(rest(h, 'Sam'), R.LinkAdd, { fromId: a.id, toId: cy.id, labelId: spouse.id }), 'invalid_input', 'linking Ada to Cy as spouse', 'labelId');
    mentions(expect, message, ['Ada', 'spouse'], 'it says Ada already has a spouse link');
    expect.equal((await linksOf(h, expect, cy.id)), [], 'nothing is written');
  },
  'records.link-label.manage.ac7': async ({ h, expect }) => {
    const { spouse, a, b } = await spouses(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.LinkLabelUpdate, { id: spouse.id, name: 'partner', otherName: 'partner' }, "renaming spouse to 'partner'");
    await undoLast(h, expect, admin, spouse.id, 'undoing');
    expect.equal([await linksOf(h, expect, a.id), await linksOf(h, expect, b.id)], [[[b.id, 'spouse']], [[a.id, 'spouse']]], 'the label is called spouse again on every link');
  },
  'records.link-label.manage.ac8': async ({ h, expect }) => {
    const mentor = await label(h, expect, 'mentor', { fromKind: 'contact', toKind: 'contact', otherName: 'mentee' });
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), R.LinkLabelGet, { id: mentor.id }), 'not_found', 'the Admin of Birch fetches it by id');
  },
  'records.link-label.manage.ac6': async ({ h, expect }) => {
    const employee = await companyLabel(h, expect, 'employee');
    const n = await northwind(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, R.LinkLabelUpdate, { id: employee.id, automatic: true }, 'making employee the label for automatic links');
    await done(expect, admin, CO.SettingsUpdate, { autoLink: true, linkLabelId: null }, 'linking Contacts to Companies automatically');
    try {
      const added = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Grace', lastName: 'Hopper', email: `grace@${n.domain ?? ''}` }, "adding a Contact at Northwind's domain");
      const links = (await done(expect, rest(h, 'Sam'), R.LinkList, { recordId: added.id }, "reading the new Contact's links")).links;
      expect.ok(links.some((l) => l.other.id === n.id && l.labelId === employee.id), `the new Contact is linked to Northwind as employee: ${JSON.stringify(links)}`);
    } finally {
      await done(expect, admin, CO.SettingsUpdate, { autoLink: false }, 'turning the setting off again for later steps');
      if (!employee.automatic) await done(expect, admin, R.LinkLabelUpdate, { id: employee.id, automatic: false }, 'giving the label back its old setting');
    }
  },
} satisfies Bindings;
