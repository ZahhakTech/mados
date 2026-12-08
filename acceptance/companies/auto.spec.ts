// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, CO, MISSING, call, companyLabel, csv, done, forbidden, freshDomain, loggedBy, mapFor, mentions, northwind, refused, rest, undoLast, waitImport,
} from '../_support/crm.ts';
import { byDomain, count, ids, linked } from './helpers.ts';

async function withAuto<T>(h: Harness, expect: Expect, labelName: string, fn: (labelId: string) => Promise<T>): Promise<T> {
  const label = await companyLabel(h, expect, labelName);
  const admin = rest(h, ADMIN);
  const on = await done(expect, admin, CO.SettingsUpdate, { autoLink: true, linkLabelId: label.id }, 'turning the setting on');
  expect.equal([on.autoLink, on.linkLabelId], [true, label.id], 'the setting is on with the label');
  try {
    return await fn(label.id);
  } finally {
    await done(expect, admin, CO.SettingsUpdate, { autoLink: false }, 'turning the setting off again for later steps');
  }
}

async function staysOff(h: Harness, expect: Expect, what: string): Promise<void> {
  const domain = freshDomain('probe');
  const probe = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Probe', email: `probe@${domain}` }, 'a probe Contact');
  expect.equal(await count(h, expect, byDomain(domain)), 0, `${what}: no Company is made`);
  expect.equal((await linked(h, expect, probe.id)).length, 0, `${what}: nothing is linked`);
}

const LABEL = ['records.link-labels.list', 'records.link-labels.create'] as const;

export const uses: BindingFile['uses'] = {
  'companies.auto-create.ac1': [...LABEL, 'companies.create', 'companies.list', 'records.links.list'],
  'companies.auto-create.ac2': [...LABEL, 'companies.list', 'records.links.list'],
  'companies.auto-create.ac3': [...LABEL, 'companies.list', 'records.links.list'],
  'companies.auto-create.ac4': ['companies.list', 'records.links.list'],
  'companies.auto-create.ac5': ['companies.list', 'records.links.list'],
  'companies.auto-create.ac6': [...LABEL, 'contacts.import.start', 'contacts.import.get', 'contacts.list', 'companies.list', 'activity-log.undo'],
};

export default {
  'companies.auto-create.ac1': async ({ h, expect }) => {
    const domain = freshDomain('northwind');
    const n = await northwind(h, expect, { domain });
    await withAuto(h, expect, 'employee', async () => {
      const a = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: `ada@${domain}` }, `adding Ada with ada@${domain}`);
      const links = await linked(h, expect, a.id);
      expect.ok(links.some((l) => l.id === n.id && l.label === 'employee'), `Ada is linked to Northwind as employee: ${JSON.stringify(links)}`);
      expect.equal(await count(h, expect, byDomain(domain)), 1, 'no new Company is made');
    });
  },
  'companies.auto-create.ac2': async ({ h, expect }) => {
    const domain = freshDomain('contoso');
    await withAuto(h, expect, 'employee', async () => {
      const b = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Bob', email: `bob@${domain}` }, `adding Bob with bob@${domain}`);
      const made = await done(expect, rest(h, 'Sam'), CO.CompanyList, { filter: byDomain(domain), limit: 5 }, 'the Company made');
      const c = made.companies[0];
      expect.ok(made.count === 1 && c?.name === domain, `a Company named '${domain}' is made: ${JSON.stringify(made.companies)}`);
      expect.ok((await linked(h, expect, b.id)).some((l) => l.id === c?.id), 'and linked to Bob');
      expect.equal(c?.autoCreated, true, 'made by the setting');
      await loggedBy(h, expect, c?.id ?? '', 'Sam', 'the Activity log says the setting made it for the User');
    });
  },
  'companies.auto-create.ac3': async ({ h, expect }) => {
    await withAuto(h, expect, 'employee', async () => {
      const before = await count(h, expect, byDomain('gmail.com'));
      const cy = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Cy', email: `cy.${Date.now()}@gmail.com` }, 'adding Cy on a webmail domain');
      expect.equal(await count(h, expect, byDomain('gmail.com')), before, 'no Company is made');
      expect.equal(before, 0, 'and none ever matches a webmail domain');
      expect.equal((await linked(h, expect, cy.id)).length, 0, 'nothing is linked');
    });
  },
  'companies.auto-create.ac4': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, CO.SettingsUpdate, { autoLink: true }), `turning it on over ${d.surface}`);
    await staysOff(h, expect, 'the setting stays off');
  },
  'companies.auto-create.ac5': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, ADMIN), CO.SettingsUpdate, { autoLink: true, linkLabelId: MISSING }), 'invalid_input', 'turning it on with a missing label', 'linkLabelId');
    mentions(expect, message, [MISSING], 'the error names the label');
    await staysOff(h, expect, 'the setting stays off');
  },
  'companies.auto-create.ac6': async ({ h, expect }) => {
    const prefix = freshDomain('auto').replace(/\.example$/, '');
    const tag = `${prefix}-import`;
    const rows = Array.from({ length: 500 }, (_, i) => ({ firstName: `Imp${i}`, email: `p${i}@${prefix}-${i % 20}.example` }));
    await withAuto(h, expect, 'employee', async () => {
      const sam = rest(h, 'Sam');
      const job = await done(expect, sam, C.ImportStart, { fileName: `${prefix}.csv`, contentBase64: csv(rows), mapping: mapFor(rows), tags: [tag] }, 'importing 500 Contacts');
      const finished = await waitImport(expect, sam, job.id);
      expect.equal(finished.added, 500, '500 Contacts are added');
      const made = { field: 'domain', op: 'starts_with', value: `${prefix}-` } as const;
      const companies = await ids(h, expect, made);
      expect.equal(companies.length, 20, 'the import made 20 Companies');
      const first = (finished.results ?? []).find((r) => r.contactId)?.contactId ?? '';
      await undoLast(h, expect, sam, first, 'undoing the import');
      expect.equal((await done(expect, sam, C.ContactList, { filter: { field: 'tags', op: 'is', value: tag }, limit: 1 }, 'live Contacts')).count, 0, 'the 500 Contacts leave');
      expect.equal((await done(expect, sam, C.ContactList, { filter: { field: 'tags', op: 'is', value: tag }, trash: true, limit: 1 }, 'the trash')).count, 500, 'and go to the trash');
      expect.equal(await count(h, expect, made), 0, 'the 20 Companies leave');
      expect.equal(await count(h, expect, made, { trash: true }), 20, 'and go to the trash, in the same step');
    });
  },
} satisfies Bindings;
